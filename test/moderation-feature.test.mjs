// moderation-feature.test.mjs — 自動審核:內容類規則走閘門(關鍵字、他服邀請、縮網址;純 peek),
// 速率類規則走端點(重複洗版、短時間大量;只看線上訊息)。四種處置(移除並記錄、移除並警告、
// 僅通知、移除並禁言)、管理員豁免、模組停用不審、管理通知頻道的通報與事件記錄。
// 注意:速率狀態是模組層的(每個行程一份)── 每個案例用不同的成員 id,互不汙染

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle, topicEntries } from './_app.mjs';
import { fakeMember, fakeMessage, fakePlatform } from './_fakes.mjs';
import { contentHit, inviteHit, keywordHit, parseWords, rateHit, shortenerHit } from '../src/features/moderation/detect.mjs';

after(cleanupApps);

const ON = '啟用中';
const DRAFT = '草稿';

async function start(options = {}) {
    const platform = fakePlatform({ channelGuilds: { c1: '800', 102: '800' }, ...options });
    const app = await bootApp(platform, {}, { realFeatures: ['moderation'] });
    const spec = app.services.console.get('moderation');
    const env = { guildId: '800', actorId: 'console' };
    const save = async record => (await spec.records.save(env, record)).record;
    const enable = async record => (await spec.records.transition(env, record.id, ON)).record;
    const notify = () => app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, notifyChannel: '102' }));
    // 送一則訊息進管線,回傳那則訊息(id 用);等管線與動作靜止
    const send = async props => {
        const message = fakeMessage({ channelId: 'c1', ...props });
        await app.discord.onMessageCreate(message);
        await settle(app.kernel);
        return message;
    };
    const archived = () => topicEntries(app.kernel, 'c1').filter(entry => entry.activity == null).map(entry => entry.content);
    const notices = () => platform.published.filter(call => call.channelId === '102').map(call => call.payload);
    const events = () => app.services.events.query('800', { module: 'moderation' }).events.map(event => [event.kind, event.title]);
    return { app, platform, spec, env, save, enable, notify, send, archived, notices, events };
}

// ── 純偵測(detect.mjs,不經過內核)──────────────────────────
test('偵測:關鍵字不分大小寫、一行一個、規則依先後;他服邀請認得三種寫法;縮網址不誤傷一般網域', () => {
    assert.deepEqual(parseWords('  廣告 \n\nSPAM\n廣告\n'), ['廣告', 'SPAM']);
    assert.equal(keywordHit('這是 SpAm 內容', ['spam']), 'spam');
    assert.equal(keywordHit('正常聊天', ['廣告']), null);
    assert.equal(inviteHit('來 https://discord.gg/abc 加進來'), 'discord.gg/abc');
    assert.equal(inviteHit('https://discord.com/invite/xyz'), 'discord.com/invite/xyz');
    assert.equal(inviteHit('https://discordapp.com/invite/old'), 'discordapp.com/invite/old');
    assert.equal(inviteHit('https://discord.com 的一般連結'), null);
    assert.equal(shortenerHit('看 https://bit.ly/abc 這個'), 'bit.ly/');
    assert.equal(shortenerHit('https://t.co/xyz'), 't.co/');
    assert.equal(shortenerHit('https://mybit.ly/abc'), null, '主機名是別的網域:不算');
    assert.equal(shortenerHit('https://example.com/bit.ly'), null, '路徑裡出現縮址主機名:不算');

    const rules = [
        { kind: 'invite', seconds: 10, count: 3, minutes: 10 },
        { kind: 'keyword', words: ['廣告'], seconds: 10, count: 3, minutes: 10 }
    ];
    assert.deepEqual([contentHit(rules, 'discord.gg/x').rule.kind, contentHit(rules, '有廣告').rule.kind],
        ['invite', 'keyword'], '先設定的規則先比對');
    assert.equal(contentHit(rules, '都沒命中'), null);
});

test('偵測:重複洗版看同內容連續幾次,換內容就重新數;短時間大量看時間窗內的第幾則;舊的時間戳會過期', () => {
    // 重複洗版:同內容第 3 次(10 秒窗)
    const repeatOnly = [{ kind: 'repeat', seconds: 10, count: 3, minutes: 10 }];
    let state = null;
    const tick = (content, now) => {
        const out = rateHit(repeatOnly, state, content, now);
        state = out.state;
        return out.hit;
    };
    assert.equal(tick('有人嗎', 1000), null);
    assert.equal(tick('有人嗎', 2000), null);
    assert.equal(tick('有人嗎', 3000)?.hit, '3 次重複', '同內容第三次:命中重複洗版');
    assert.equal(tick('有人嗎', 4000)?.hit, '4 次重複', '持續貼同內容:每一次都命中');
    assert.equal(tick('換個話題', 5000), null, '換內容:計數歸零');
    assert.equal(tick('有人嗎', 6000), null, '歸零後的第一次:還沒到門檻');
    assert.equal(tick('有人嗎', 7000), null, '第二次:還沒到門檻');
    assert.equal(tick('有人嗎', 8000)?.hit, '3 次重複', '歸零後的第三次:照樣命中');
    assert.equal(tick('有人嗎', 20_000), null, '10 秒窗過了:重新數');
    assert.equal(tick('有人嗎', 21_000), null);
    assert.equal(tick('有人嗎', 22_000)?.hit, '3 次重複', '新窗裡的同內容第三次照樣命中');

    // 短時間大量:60 秒窗內的第 4 則(不看內容)
    const floodOnly = [{ kind: 'flood', seconds: 60, count: 4, minutes: 10 }];
    state = null;
    const burst = (content, now) => {
        const out = rateHit(floodOnly, state, content, now);
        state = out.state;
        return out.hit;
    };
    assert.equal(burst('一', 1000), null);
    assert.equal(burst('二', 2000), null);
    assert.equal(burst('三', 3000), null);
    assert.equal(burst('四', 4000)?.hit, '4 則 / 60 秒', '窗內第 4 則:命中');
    assert.equal(burst('五', 5000)?.hit, '5 則 / 60 秒', '持續灌水:接連命中');
    assert.equal(burst('六', 120_000), null, '時間窗過了:重新數');
    assert.equal(burst('七', 121_000), null);
    assert.equal(burst('八', 122_000), null);
    assert.equal(burst('九', 123_000)?.hit, '4 則 / 60 秒', '新窗的第 4 則照樣命中');
});

// ── 規則的驗證與形狀 ─────────────────────────────────────────
test('規則驗證:關鍵字規則至少一個關鍵字;名稱不重複;選項與數字有範圍;統計依類型計數', async () => {
    const { spec, save, enable, env } = await start();
    await assert.rejects(save({ name: '抓關鍵字', kind: 'keyword', action: 'delete', words: '   ' }), /至少要有一個關鍵字/);
    await assert.rejects(save({ name: '抓關鍵字', kind: 'keyword', action: 'delete', words: 'x'.repeat(51) }), /單一關鍵字最多 50 字/);
    await assert.rejects(save({ name: '抓關鍵字', kind: 'keyword', action: 'delete', words: Array.from({ length: 101 }, (_, index) => `詞${index}`).join('\n') }), /關鍵字最多 100 個/);
    await assert.rejects(save({ name: '', kind: 'invite', action: 'delete' }), /名稱必須是 1–32 字/);
    const invite = await save({ name: '他服邀請', kind: 'invite', action: 'delete' });
    assert.deepEqual([invite.words, invite.seconds, invite.count, invite.minutes], [[], 10, 3, 10], '非必要欄位給預設');
    await assert.rejects(save({ name: '他服邀請', kind: 'invite', action: 'delete' }), /已經有「他服邀請」/);
    await assert.rejects(save({ name: 'x', kind: '陌生', action: 'delete' }), /要抓的內容不合法/);
    await assert.rejects(save({ name: 'x', kind: 'invite', action: '亂來' }), /處置不合法/);
    await assert.rejects(save({ name: 'x', kind: 'repeat', action: 'delete', seconds: 0 }), /時間窗\(秒\)必須是 1–3600/);
    await assert.rejects(save({ name: 'x', kind: 'repeat', action: 'delete', seconds: 5, count: 1 }), /門檻必須是 2–100/);
    await assert.rejects(save({ name: 'x', kind: 'invite', action: 'timeout', minutes: 0 }), /禁言分鐘必須是 1–10080/);
    await assert.rejects(save({ name: 'x', kind: 'invite', action: 'timeout', minutes: 10081 }), /禁言分鐘必須是 1–10080/);
    const rule = await enable(invite);
    assert.deepEqual(await spec.stats(env), [
        { label: '啟用中 / 全部', value: '1 / 1' }, { label: '內容類(關鍵字・連結・縮址)', value: 1 },
        { label: '速率類(洗版・大量)', value: 0 }, { label: '追蹤中的成員', value: 0 }
    ]);
});

// ── 閘門:內容類規則 ─────────────────────────────────────────
test('關鍵字 + 移除並記錄:訊息被認領(移除、不歸檔)、通報管理通知頻道、記一筆事件', async () => {
    const { platform, save, enable, notify, send, archived, notices, events } = await start({ channelGuilds: { c1: '800', 102: '800' } });
    await notify();
    await enable(await save({ name: '抓廣告', kind: 'keyword', action: 'delete', words: '廣告\nspam' }));
    const message = await send({ content: '快來看廣告', authorId: '4001' });
    assert.deepEqual(platform.removed, [{ channelId: 'c1', messageId: message.id }], '移除的就是這則');
    assert.equal(archived().includes('快來看廣告'), false, '被認領的訊息不歸檔');
    assert.match(notices()[0].content, /<@4001>.*在 <#c1> 觸發「抓廣告」.*快來看廣告/);
    assert.deepEqual(notices()[0].mentions, ['users']);
    assert.deepEqual(events(), [['moderation.hit', '審核:抓廣告'], ['record.status', '審核規則:抓廣告 → 啟用中'], ['record.created', '審核規則:抓廣告']], '新 → 舊:處置事件、發布時的事件');
    // 沒命中的訊息照常歸檔
    await send({ content: '正常聊天', authorId: '4001' });
    assert.deepEqual(archived(), ['正常聊天']);
});

test('四種處置:警告多一則公開訊息;僅通知不移除;禁言呼叫 timeout 並帶分鐘數', async () => {
    const { platform, save, enable, notify, send, notices } = await start();
    await notify();
    await enable(await save({ name: '抓邀請', kind: 'invite', action: 'warn' }));
    const invited = await send({ content: 'discord.gg/abc', authorId: '4002' });
    assert.deepEqual([platform.removed.length, platform.timeouts.length], [1, 0]);
    assert.deepEqual(platform.published.filter(call => call.channelId === 'c1').map(call => call.payload.content),
        ['<@4002> 這則訊息違反了「抓邀請」,已被移除。請留意伺服器規則。'], '警告是發在原頻道的公開訊息');

    await enable(await save({ name: '抓縮址', kind: 'shortener', action: 'notify' }));
    await send({ content: '看 https://bit.ly/x', authorId: '4003' });
    assert.equal(platform.removed.length, 1, '僅通知:不移除');
    assert.match(notices().at(-1).content, /觸發「抓縮址」\(僅通知\(不移除\)\)/);

    await enable(await save({ name: '洗版禁言', kind: 'repeat', action: 'timeout', seconds: 30, count: 2, minutes: 30 }));
    await send({ content: '買嗎', authorId: '4004' });
    await send({ content: '買嗎', authorId: '4004' });
    assert.deepEqual(platform.timeouts, [{ guildId: '800', userId: '4004', minutes: 30, reason: 'moderation:洗版禁言' }], '同內容第二次:禁言 30 分鐘');
    assert.equal(platform.removed.length, 2);
});

test('管理員豁免(管理模式的規則);模組被關掉就完全不審', async () => {
    const { app, platform, save, enable, send, archived } = await start();
    await enable(await save({ name: '抓廣告', kind: 'keyword', action: 'delete', words: '廣告' }));
    const admin = await send({ content: '廣告也可以說', authorId: '4005', permissions: ['ADMINISTRATOR'] });
    assert.deepEqual([platform.removed, archived().includes('廣告也可以說')], [[], true], '管理員的訊息照常歸檔、不移除');
    await send({ content: '一般人的廣告', authorId: '4006' });
    assert.equal(platform.removed.length, 1);
    // 模組關掉:連速率類也不做(端點一進來就回)
    await app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, modules: { moderation: false } }));
    await send({ content: 'discord.gg/xyz', authorId: '4007' });
    await send({ content: '再一句', authorId: '4007' });
    await send({ content: '再一句', authorId: '4007' });
    assert.equal(platform.removed.length, 1, '模組停用之後沒有新的處置');
    assert.equal(archived().includes('discord.gg/xyz'), true);
});

test('閘門只看一般訊息:活動事件即使內容撞上關鍵字也不認領(成員加入照常歸檔)', async () => {
    const { app, platform, save, enable } = await start({ channelGuilds: { c1: '800', 102: '800', sys: '800' } });
    await enable(await save({ name: '抓join', kind: 'keyword', action: 'delete', words: 'join' }));
    await app.discord.onMember('join', fakeMember({ id: '4009' }));
    await settle(app.kernel);
    const inSys = topicEntries(app.kernel, 'sys').map(entry => entry.content);
    assert.deepEqual([platform.removed.length, inSys.some(content => String(content).startsWith('join 4009'))],
        [0, true], '活動事件由閘門略過:不移除、照常進話題');
});

// ── 端點:速率類規則 ─────────────────────────────────────────
test('重複洗版(端點):第三則同內容被移除;前兩則照常歸檔;違規的訊息話題裡留著當證據', async () => {
    const { platform, save, enable, notify, send, archived, notices } = await start();
    await notify();
    await enable(await save({ name: '洗版', kind: 'repeat', action: 'delete', seconds: 60, count: 3 }));
    const first = await send({ content: '有人嗎', authorId: '4101' });
    const second = await send({ content: '有人嗎', authorId: '4101' });
    assert.equal(platform.removed.length, 0, '還沒到門檻');
    const third = await send({ content: '有人嗎', authorId: '4101' });
    assert.deepEqual(platform.removed, [{ channelId: 'c1', messageId: third.id }], '第三次同內容:移除第三則');
    assert.deepEqual(archived(), ['有人嗎', '有人嗎', '有人嗎'], '速率違規的訊息已經歸檔:話題裡留證據');
    assert.equal(notices().length, 1);
    // 換內容重新數;另一個成員不受影響
    await send({ content: '換個話題', authorId: '4101' });
    assert.equal(platform.removed.length, 1, '換了內容:重複計數歸零');
    await send({ content: '有人嗎', authorId: '4101' });
    assert.equal(platform.removed.length, 1, '歸零後的第一次不觸發');
    await send({ content: '沒事', authorId: '4102' });
    await send({ content: '沒事', authorId: '4102' });
    assert.equal(platform.removed.length, 1);
    await send({ content: '沒事', authorId: '4102' });
    assert.equal(platform.removed.length, 2, '成員各自的計數互不干擾');
    assert.ok(first && second);
});

test('短時間大量(端點):時間窗內的第 N 則被移除;持續灌水會接連命中;管理員豁免', async () => {
    const { app, platform, save, enable, send } = await start();
    await enable(await save({ name: '灌水', kind: 'flood', action: 'delete', seconds: 60, count: 4 }));
    const sent = [];
    for (let index = 1; index <= 4; index++) sent.push(await send({ content: `訊息${index}`, authorId: '4103' }));
    assert.deepEqual(platform.removed, [{ channelId: 'c1', messageId: sent[3].id }], '第 4 則命中');
    await send({ content: '還在灌', authorId: '4103' });
    assert.equal(platform.removed.length, 2, '時間窗還沒過:持續灌水接連命中');
    // 端點看到的訊息沒有 author 物件:豁免靠擁有者(預設擁有者 id '1')與管理身分組的授予
    await app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, adminRoles: { ...draft.adminRoles, moderation: ['202'] } }));
    for (let index = 1; index <= 5; index++) await send({ content: `擁有者灌水${index}`, authorId: '1' });
    for (let index = 1; index <= 5; index++) await send({ content: `志工灌水${index}`, authorId: '4104', roles: ['管理'], roleIds: ['202'] });
    assert.equal(platform.removed.length, 2, '擁有者與被授予管理權限的身分組都豁免');
});

test('速率與內容各管各的:內容違規的訊息被閘門認領,不進速率計數', async () => {
    const { platform, save, enable, send } = await start();
    await enable(await save({ name: '抓廣告', kind: 'keyword', action: 'delete', words: '廣告' }));
    await enable(await save({ name: '灌水', kind: 'flood', action: 'delete', seconds: 60, count: 3 }));
    await send({ content: '廣告', authorId: '4105' });
    await send({ content: '廣告', authorId: '4105' });
    assert.deepEqual([platform.removed.length, platform.timeouts.length], [2, 0], '兩則都由閘門移除');
    await send({ content: '正常1', authorId: '4105' });
    await send({ content: '正常2', authorId: '4105' });
    assert.equal(platform.removed.length, 2, '乾淨的訊息從零開始算,沒有被違規訊息灌到門檻');
    await send({ content: '正常3', authorId: '4105' });
    assert.equal(platform.removed.length, 3, '第三則乾淨訊息命中大量規則');
});

test('停用的規則不生效;規則從停用回到啟用照常', async () => {
    const { platform, spec, save, enable, send, env } = await start();
    const rule = await enable(await save({ name: '抓廣告', kind: 'keyword', action: 'delete', words: '廣告' }));
    await send({ content: '有廣告', authorId: '4106' });
    assert.equal(platform.removed.length, 1);
    await spec.records.transition(env, rule.id, '已停用');
    await send({ content: '又有廣告', authorId: '4107' });
    assert.equal(platform.removed.length, 1, '停用之後不抓');
    await spec.records.transition(env, rule.id, '啟用中');
    await send({ content: '還是有廣告', authorId: '4108' });
    assert.equal(platform.removed.length, 2, '重新啟用照常抓');
});
