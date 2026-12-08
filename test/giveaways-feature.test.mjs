// giveaways-feature.test.mjs — 抽獎活動:開始(貼出參加按鈕、記訊息 id)、參加(資格以按下的身分組判定、
// 一人一份)、截止自動抽出與公布(重開機重排驗證)、提前結束照樣抽、取消與恢復草稿、驗證與統計。
// 抽獎的隨機性用注入的亂數重現(純函式 pickWinners)

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeInteraction, fakePlatform } from './_fakes.mjs';
import { buildGiveawayText, pickWinners } from '../src/features/giveaways.mjs';

after(cleanupApps);

const DRAFT = '草稿', RUNNING = '進行中', DONE = '已結束', CANCELLED = '已取消';
const MESSAGE = '8000000000000001';      // publish 回報的第一則訊息 id

async function start() {
    const platform = fakePlatform({ channelGuilds: { 104: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['giveaways'] });
    const spec = app.services.console.get('giveaways');
    const env = { guildId: '800', actorId: 'console' };
    const stable = async () => {
        const count = () => platform.published.length + platform.edited.length + platform.interactions.length;
        for (let quiet = 0; quiet < 3;) {
            const before = count();
            await settle(app.kernel);
            quiet = count() === before ? quiet + 1 : 0;
        }
    };
    const save = async record => (await spec.records.save(env, record)).record;
    const move = async (id, to, version = null) => {
        const { record } = await spec.records.transition(env, id, to, { version });
        await stable();
        return record;
    };
    const all = async () => (await spec.records.list(env, { limit: 100 })).records;
    const join = async (record, userId, memberRoles = []) => {
        await app.discord.onInteraction(fakeInteraction({
            kind: 'button', customId: `giveaways:join:${record.id}`, messageId: record.messageId ?? MESSAGE,
            userId, roles: memberRoles, channelId: '104'
        }));
        await settle(app.kernel);
        return platform.interactions.slice().filter(call => call.method !== 'deferUpdate').at(-1);
    };
    return { app, platform, spec, env, save, move, all, stable, join };
}

test('純函式:抽出(洗牌重現)、訊息文字的三種狀態', () => {
    // 洗牌重現:亂數固定 0(每次都換到第 0 個 → 名單倒轉)
    const fixed = () => 0;
    assert.deepEqual(pickWinners({ a: 1, b: 2, c: 3, d: 4 }, 2, fixed), ['b', 'c'], '洗牌的結果可以用注入的亂數重現');
    assert.deepEqual(pickWinners({ a: 1, b: 2 }, 5, fixed), ['b', 'a'], '份數比人多:全部都中');
    assert.deepEqual(pickWinners({}, 3, fixed), [], '沒有人參加:空');
    const running = { status: RUNNING, name: '週年慶', prize: '限定頭貼', winners: 2, roles: [], entries: { a: 1, b: 2, c: 3 } };
    assert.equal(buildGiveawayText(running),
        '**抽獎活動:限定頭貼**\n獎勵份數:2\n資格:所有成員\n按下面的按鈕參加!\n目前 3 人參加');
    assert.equal(buildGiveawayText({ ...running, roles: ['202'] }).includes('資格:<@&202>'), true);
    assert.equal(buildGiveawayText({ ...running, status: DONE, winnerIds: ['a', 'b'] }),
        '**抽獎活動:限定頭貼**\n得獎的 2 位:<@a> <@b>');
    assert.equal(buildGiveawayText({ ...running, status: DONE, winnerIds: [] }),
        '**抽獎活動:限定頭貼**\n沒有人參加,這次就辦不成啦。');
    assert.equal(buildGiveawayText({ ...running, status: CANCELLED }), '**抽獎活動:限定頭貼**\n這個抽獎已取消。');
});

test('驗證與開始:開始要有頻道;貼出參加按鈕;訊息 id 記回記錄;截止時間記在記錄上', async () => {
    const { app, platform, spec, save, move, all, env } = await start();
    const record = await save({ name: '週年慶', prize: '限定頭貼', winners: 2, minutes: 5, roles: ['202'] });
    await assert.rejects(save({ name: '週年慶', prize: 'x', winners: 1, minutes: 5 }), /已經有「週年慶」/);
    await assert.rejects(save({ name: 'x', prize: '', winners: 1, minutes: 5 }), /獎品必須是 1–100 字/);
    await assert.rejects(save({ name: 'x', prize: '獎', winners: 0, minutes: 5 }), /得獎份數必須是 1–10/);
    await assert.rejects(save({ name: 'x', prize: '獎', winners: 1, minutes: 0 }), /持續分鐘必須是 1–43200/);
    await assert.rejects(save({ name: 'x', prize: '獎', winners: 1, minutes: 5, roles: ['abc'] }), /資格身分組必須是 id/);
    await assert.rejects(move(record.id, RUNNING), /開始之前要先指定舉辦頻道/);
    await spec.records.save(env, { id: record.id, channel: '104' });
    const running = await move(record.id, RUNNING);
    assert.deepEqual(platform.published, [{
        channelId: '104',
        payload: { content: '**抽獎活動:限定頭貼**\n獎勵份數:2\n資格:<@&202>\n按下面的按鈕參加!\n目前 0 人參加', embed: null, components: [{ buttons: [{ label: '參加 🎉', customId: `giveaways:join:${record.id}`, style: 'primary' }] }], mentions: [] }
    }]);
    const doc = (await all()).find(item => item.id === record.id);
    assert.deepEqual([doc.status, doc.messageId], [RUNNING, MESSAGE]);
    assert.ok(doc.endsAt > Date.now() + 4 * 60 * 1000 && doc.endsAt <= Date.now() + 5 * 60 * 1000, '持續 5 分鐘:截止時間記在記錄上');
    assert.ok(app.services.schedule.list().some(job => job.key === 'giveaways:draw:' + record.id), '截止的計時器排上了');
    void running;
});

test('參加:記進名單、人數更新到訊息;資格以按下當時的身分組判定;重複參加說已參加;結束後不能參加', async () => {
    const { app, platform, spec, save, move, join, all, env, stable } = await start();
    const open = await save({ name: '人人有獎', prize: '小禮物', winners: 1, minutes: 5, channel: '104' });
    const limited = await save({ name: '限定場', prize: '大獎', winners: 1, minutes: 5, roles: ['202'], channel: '104' });
    await move(open.id, RUNNING);
    await move(limited.id, RUNNING);

    let reply = await join(open, '7101');
    assert.equal(reply.content, '參加成功!抽獎結果出來之後會在頻道公布。');
    let doc = (await all()).find(item => item.id === open.id);
    assert.ok(doc.entries['7101'] > 0, '名單記在記錄上');
    reply = await join(open, '7101');
    assert.equal(reply.content, '你已經參加了。');

    reply = await join(limited, '7102', ['role-某身分組', '203']);
    assert.equal(reply.content, '這場抽獎限定身分組:<@&202>。', '沒有資格身分組:拒絕');
    reply = await join(limited, '7103', ['202']);
    assert.equal(reply.content, '參加成功!抽獎結果出來之後會在頻道公布。', '有資格身分組(按下當時):參加');
    assert.deepEqual(app.services.events.query('800', { module: 'giveaways' }).events[0].detail, '1 人參加');

    await stable();
    const announced = platform.edited.filter(call => call.channelId === '104');
    assert.match(announced.at(-1).payload.content, /目前 1 人參加/, '人數更新到訊息上');

    await move(limited.id, DONE);
    reply = await join(limited, '7104', ['203']);
    assert.equal(reply.content, '這場抽獎已經結束了。');
    assert.equal(await Promise.resolve(spec.stats(env)).then(stats => stats[0].value), '1 / 2', '進行中剩一場');
});

test('截止(重開機重排):自動抽出並公布在原訊息;提前結束照樣抽;取消不抽、恢復草稿清乾淨', async () => {
    // 重開機路徑:endsAt 移到過去 → 啟動時抽出
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-giveaways-'));
    const first = await bootApp(fakePlatform({ channelGuilds: { 104: '800' } }), {}, { realFeatures: ['giveaways'], dataDir });
    const spec = first.services.console.get('giveaways');
    const env = { guildId: '800', actorId: 'console' };
    const record = (await spec.records.save(env, { name: '開幕抽獎', prize: '神秘禮包', winners: 2, minutes: 5, channel: '104' })).record;
    await spec.records.transition(env, record.id, RUNNING);
    await spec.records.save(env, { id: record.id, messageId: MESSAGE, entries: { 7201: 1, 7202: 2, 7203: 3 } });
    await first.services.store.update('guilds/800/giveaways', record.id, draft => ({ ...draft, endsAt: Date.now() - 1000 }));
    await first.stop('測試');

    const platform = fakePlatform({ channelGuilds: { 104: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['giveaways'], dataDir });
    await settle(app.kernel);
    await new Promise(resolve => setTimeout(resolve, 50));
    await settle(app.kernel);
    const doc = app.services.store.read('guilds/800/giveaways', record.id);
    assert.deepEqual([doc.status, doc.winnerIds.length], [DONE, 2], '到點抽出兩位');
    assert.ok(doc.winnerIds.every(id => ['7201', '7202', '7203'].includes(String(id))), '得獎者來自參加名單(3 人抽 2)');
    const announced = platform.edited.find(call => call.messageId === MESSAGE);
    assert.ok(announced, '公布的訊息編輯在同一則上');
    assert.match(announced.payload.content, /得獎的 2 位:<@72\d\d> <@72\d\d>/, '公布兩位得獎者(隨機)');
    assert.ok(app.services.events.query('800', { module: 'giveaways' }).events.some(event => event.kind === 'giveaway.done'));

    // 提前結束:主控台的轉移照樣抽;取消不抽;恢復草稿清掉名單
    const spec2 = app.services.console.get('giveaways');
    const env2 = { guildId: '800', actorId: 'console' };
    const second = (await spec2.records.save(env2, { name: '加碼場', prize: '加碼獎', winners: 1, minutes: 30, channel: '104' })).record;
    await spec2.records.transition(env2, second.id, RUNNING);
    await spec2.records.save(env2, { id: second.id, messageId: '8000000000000002', entries: { 7301: 1, 7302: 2 } });
    await new Promise(resolve => setTimeout(resolve, 30));
    const { record: early } = await spec2.records.transition(env2, second.id, DONE);
    await new Promise(resolve => setTimeout(resolve, 30));
    await settle(app.kernel);
    assert.equal(early.status, DONE, '提前結束:狀態已轉移');
    assert.equal(early.winnerIds?.length, 1, '提前結束照樣抽');
    assert.ok(['7301', '7302'].includes(early.winnerIds[0]));
    assert.equal(app.services.schedule.list().some(job => job.key === 'giveaways:draw:' + second.id), false, '截止的計時器收掉');

    const third = (await spec2.records.save(env2, { name: '流產場', prize: '取消獎', winners: 1, minutes: 30, channel: '104' })).record;
    await spec2.records.transition(env2, third.id, RUNNING);
    await spec2.records.save(env2, { id: third.id, messageId: '8000000000000003', entries: { 7401: 1 } });
    await spec2.records.transition(env2, third.id, CANCELLED);
    await new Promise(resolve => setTimeout(resolve, 30));
    await settle(app.kernel);
    const cancelled = app.services.store.read('guilds/800/giveaways', third.id);
    assert.deepEqual([cancelled.status, cancelled.winnerIds], [CANCELLED, []], '取消:不抽出');
    assert.match(platform.edited.find(call => call.messageId === '8000000000000003').payload.content, /這個抽獎已取消/);
    const { record: reused } = await spec2.records.transition(env2, third.id, DRAFT);
    assert.deepEqual([reused.entries, reused.messageId, reused.winnerIds], [{}, null, []], '恢復草稿:清乾淨');
    void app;
});
