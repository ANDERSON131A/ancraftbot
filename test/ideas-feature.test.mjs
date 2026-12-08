// ideas-feature.test.mjs — 建議箱與投票:投稿(表單)、審核(開放投票/婉拒/撿回)、投票按鈕
// (一人一票、可以改、即時更新票數)、天數到自動關閉(收按鈕結算)、規劃/完成/婉拒的結論編輯、
// 重開機重排還在進行中的投票。投票天數的計時器以「重開機」路徑驗證(與 schedule 同一招)。

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeInteraction, fakePlatform } from './_fakes.mjs';
import { buildVoteText, voteButtons } from '../src/features/ideas.mjs';

after(cleanupApps);

const PENDING = '待審核', VOTING = '投票中', PLANNING = '規劃中', DONE = '已完成', REJECTED = '已婉拒';
const DAY = 24 * 60 * 60 * 1000;
// publish 的訊息 id(雪花形狀;第一則是 8000000000000001)
const MESSAGE = '8000000000000001';

async function start(initial = {}) {
    const platform = fakePlatform({ channelGuilds: { 103: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['ideas'] });
    const spec = app.services.console.get('ideas');
    const env = { guildId: '800', actorId: 'console' };
    if (Object.keys(initial).length > 0) await spec.settings.set(env, initial);
    const settings = async values => {
        await spec.settings.set(env, values);
        await settle(app.kernel);
    };
    const save = async record => (await spec.records.save(env, record)).record;
    const move = async (id, to) => {
        const { record } = await spec.records.transition(env, id, to);
        await stable();
        return record;
    };
    const stable = async () => {
        const count = () => platform.published.length + platform.edited.length + platform.interactions.length;
        for (let quiet = 0; quiet < 3;) {
            const before = count();
            await settle(app.kernel);
            quiet = count() === before ? quiet + 1 : 0;
        }
    };
    const all = async () => (await spec.records.list(env, { limit: 100 })).records;
    const submit = async (userId, title, detail) => {
        await app.discord.onInteraction(fakeInteraction({ kind: 'modal', name: 'idea', customId: 'ideas:new', userId, channelId: 'c1', fields: [
            { customId: 'title', value: title }, { customId: 'detail', value: detail }
        ] }));
        await settle(app.kernel);
        return platform.interactions.slice().filter(call => call.method !== 'deferInteraction').at(-1);
    };
    const vote = async (record, userId, choice, memberRoles = []) => {
        await app.discord.onInteraction(fakeInteraction({
            kind: 'button', customId: `ideas:vote:${record.id}:${choice}`, messageId: record.messageId ?? MESSAGE,
            userId, roles: memberRoles, channelId: '103'
        }));
        await settle(app.kernel);
        return platform.interactions.slice().filter(call => call.method !== 'deferUpdate').at(-1);
    };
    return { app, platform, spec, env, settings, save, move, all, stable, submit, vote };
}

test('投稿:/idea submit 跳表單;表單驗證;投稿之後是待審核,回覆只有本人看得到', async () => {
    const { platform, spec, submit, all, env } = await start();
    const reply = await submit('7001', '  新地圖  ', '想要一張伺服器專屬的地圖');
    assert.deepEqual([reply.method, reply.ephemeral], ['reply', true]);
    assert.equal(reply.content, '已收到提案「新地圖」,等管理員審核。');
    const [record] = await all();
    assert.deepEqual([record.title, record.detail, record.requesterId, record.status, record.anonymous, record.votes],
        ['新地圖', '想要一張伺服器專屬的地圖', '7001', PENDING, false, {}]);
    await assert.rejects(spec.records.save(env, { title: '', detail: 'x' }), /標題必須是 1–100 字/);
    await assert.rejects(spec.records.save(env, { title: 'x'.repeat(101), detail: 'x' }), /標題必須是 1–100 字/);
    await assert.rejects(spec.records.save(env, { title: 'x', detail: '' }), /內容必須是 1–1000 字/);
    await assert.rejects(spec.records.save(env, { title: 'x', detail: 'x', requesterId: 'abc' }), /投稿人必須是 id/);
    assert.deepEqual(await spec.stats(env), [{ label: '待審核 / 投票中', value: '1 / 0' }, { label: '規劃中 / 已完成', value: '0 / 0' }, { label: '進行中的投票', value: 0 }, { label: '總票數(全部提案)', value: 0 }]);
});

test('純函式:投票訊息的文字與按鈕;匿名與結論', () => {
    const record = { id: 'i1', title: '新地圖', detail: '想要一張地圖', requesterId: '7001', anonymous: false, votes: { a: 'yes', b: 'yes', c: 'no' }, closed: false };
    assert.equal(buildVoteText(record), '**提案:新地圖**\n想要一張地圖\n提案人:<@7001>\n👍 2 · 👎 1\n按下面的按鈕投票:一人一票,可以改。');
    assert.equal(buildVoteText({ ...record, anonymous: true }, { labels: { anonymous: '(匿名)' } }).includes('提案人:(匿名)'), true);
    assert.equal(buildVoteText(record, { result: '已採納並完成 ✅' }).includes('**已採納並完成 ✅**'), true, '有結論:不再顯示投票說明');
    assert.deepEqual(voteButtons(record), [{ buttons: [
        { label: '贊成 👍', customId: 'ideas:vote:i1:yes', style: 'success' },
        { label: '反對 👎', customId: 'ideas:vote:i1:no', style: 'danger' }
    ] }]);
});

test('審核:開放投票要設定提案頻道;投票訊息貼出去、訊息 id 記回記錄;婉拒與撿回', async () => {
    const { app, platform, spec, save, move, settings, all, env, stable } = await start();
    const record = await save({ title: '新地圖', detail: '想要一張伺服器專屬的地圖', requesterId: '7001' });
    await assert.rejects(move(record.id, VOTING), /還沒設定提案頻道/);
    await settings({ channel: '103', days: 2 });
    const voting = await move(record.id, VOTING);
    assert.equal(voting.status, VOTING);
    assert.deepEqual(platform.published, [{
        channelId: '103',
        payload: { content: '**提案:新地圖**\n想要一張伺服器專屬的地圖\n提案人:<@7001>\n👍 0 · 👎 0\n按下面的按鈕投票:一人一票,可以改。', embed: null, components: voteButtons({ id: record.id }), mentions: [] }
    }]);
    const saved = (await all()).find(item => item.id === record.id);
    assert.deepEqual([saved.messageId, saved.closed], [MESSAGE, false], 'publish 的回報帶訊息 id');
    assert.ok(saved.endsAt > Date.now() + DAY && saved.endsAt <= Date.now() + 2 * DAY + 1000, '天數 2:截止時間記在記錄上');
    assert.ok(app.services.schedule.list().some(job => job.key === 'ideas:close:' + record.id), '關閉投票的計時器排上了');

    // 婉拒:結論編輯到同一則訊息(收按鈕);撿回來重新審核
    await move(record.id, REJECTED);
    await stable();
    assert.equal(platform.edited.at(-1).messageId, MESSAGE);
    assert.match(platform.edited.at(-1).payload.content, /已婉拒 ❌/);
    assert.equal(platform.edited.at(-1).payload.components.length, 0, '結論的訊息沒有按鈕');
    const back = await move(record.id, PENDING);
    assert.equal(back.status, PENDING);
});

test('投票:按鈕記票、可以改票、票數即時更新到訊息上;重複按同一顆不算改票;結束後不能再投', async () => {
    const { app, platform, spec, save, move, settings, vote, env, stable } = await start({ channel: '103', days: 2 });
    const record = await save({ title: '新地圖', detail: '想要一張地圖', requesterId: '7001' });
    const voting = await move(record.id, VOTING);

    let reply = await vote(voting, '7002', 'yes');
    assert.equal(reply.content, '已記下你的投票:贊成。');
    let doc = (await spec.records.list(env, { limit: 10 })).records.find(item => item.id === record.id);
    assert.deepEqual(doc.votes, { 7002: 'yes' });
    await stable();
    assert.match(platform.edited.at(-1).payload.content, /👍 1 · 👎 0/);
    assert.equal(platform.edited.at(-1).payload.components.length, 1, '投票中:按鈕還在');
    assert.deepEqual(app.services.events.query('800', { module: 'ideas' }).events[0].detail, '贊成');

    reply = await vote(voting, '7002', 'no');
    assert.equal(reply.content, '已改票:反對。');
    reply = await vote(voting, '7003', 'yes');
    assert.equal(reply.content, '已記下你的投票:贊成。');
    reply = await vote(voting, '7003', 'yes', []);
    assert.equal(reply.content, '已改票:贊成。', '重複按同一顆:票不變、回覆一樣');
    doc = (await spec.records.list(env, { limit: 10 })).records.find(item => item.id === record.id);
    assert.deepEqual(doc.votes, { 7002: 'no', 7003: 'yes' });
    await stable();
    assert.match(platform.edited.at(-1).payload.content, /👍 1 · 👎 1/);

    // 手動關閉之後不能再投
    await spec.records.save(env, { id: record.id, closed: true });
    reply = await vote(voting, '7004', 'yes');
    assert.equal(reply.content, '這個提案的投票已經結束了。');
});

test('天數到自動關閉(重開機重排):收按鈕、記一筆結束事件;進入規劃與完成也會編輯結論', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-ideas-'));
    const first = await bootApp(fakePlatform({ channelGuilds: { 103: '800' } }), {}, { realFeatures: ['ideas'], dataDir });
    const spec = first.services.console.get('ideas');
    const env = { guildId: '800', actorId: 'console' };
    await spec.settings.set(env, { channel: '103', days: 1 });
    const record = (await spec.records.save(env, { title: '夜間模式', detail: '晚上不要那麼亮', requesterId: '7001' })).record;
    await spec.records.transition(env, record.id, VOTING);
    // 把截止時間移到過去,重開機之後重排會立刻關閉
    await first.services.store.update('guilds/800/ideas', record.id, draft => ({ ...draft, endsAt: Date.now() - 1000, messageId: MESSAGE }));
    await first.stop('測試');

    const platform = fakePlatform({ channelGuilds: { 103: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['ideas'], dataDir });
    await settle(app.kernel);
    await new Promise(resolve => setTimeout(resolve, 50));
    await settle(app.kernel);
    const doc = app.services.store.read('guilds/800/ideas', record.id);
    assert.equal(doc.closed, true, '到點自動關閉');
    assert.ok(platform.edited.some(call => call.messageId === MESSAGE && /投票已結束。/.test(call.payload.content)), '投票訊息收按鈕、寫結算');
    assert.ok(app.services.events.query('800', { module: 'ideas' }).events.some(event => event.kind === 'ideas.closed'));

    // 規劃與完成:結論編輯
    const spec2 = app.services.console.get('ideas');
    const env2 = { guildId: '800', actorId: 'console' };
    await spec2.records.transition(env2, record.id, PLANNING);
    await new Promise(resolve => setTimeout(resolve, 30));
    await settle(app.kernel);
    assert.match(platform.edited.at(-1).payload.content, /已進入規劃 🛠️/);
    await spec2.records.transition(env2, record.id, DONE);
    await new Promise(resolve => setTimeout(resolve, 30));
    await settle(app.kernel);
    assert.match(platform.edited.at(-1).payload.content, /已採納並完成 ✅/);
    const after = app.services.store.read('guilds/800/ideas', record.id);
    assert.equal(after.status, DONE);
});
