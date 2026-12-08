// levels-feature.test.mjs — 等級與獎勵:訊息進帳(冷卻)、/rank 與 /top、升級通知、達等級發獎勵身分組
// (已發過不重複)、主控台的清除動作與統計、模組停用不計算。純函式(XP 曲線)直接驅動。

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeInteraction, fakeMessage, fakePlatform } from './_fakes.mjs';
import { leaderboard, levelOf, progressOf, xpForLevel } from '../src/features/levels.mjs';

after(cleanupApps);

const ON = '啟用中';

async function start(settings = {}) {
    const platform = fakePlatform({ channelGuilds: { c1: '800', 102: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['levels'] });
    const spec = app.services.console.get('levels');
    const env = { guildId: '800', actorId: 'console' };
    if (Object.keys(settings).length > 0) await spec.settings.set(env, settings);
    const say = async (authorId, content = '訊息') => {
        await app.discord.onMessageCreate(fakeMessage({ content, authorId, channelId: 'c1' }));
        await settle(app.kernel);
    };
    const doc = memberId => app.services.store.read('guilds/800/levels/members', String(memberId));
    const save = async record => (await spec.records.save(env, record)).record;
    const enable = async record => (await spec.records.transition(env, record.id, ON)).record;
    const command = async (name, userId, args = {}) => {
        await app.discord.onInteraction(fakeInteraction({ name, args, userId, channelId: 'c1' }));
        await settle(app.kernel);
        return platform.interactions.slice().filter(call => call.method !== 'deferInteraction').at(-1);
    };
    return { app, platform, spec, env, say, doc, save, enable, command };
}

test('純函式:升到第 L 級的累計需求是 50·L·(L+1);等級與升級進度互推', () => {
    assert.deepEqual([xpForLevel(0), xpForLevel(1), xpForLevel(2), xpForLevel(3)], [0, 100, 300, 600]);
    assert.deepEqual([levelOf(0), levelOf(99), levelOf(100), levelOf(299), levelOf(300), levelOf(600), levelOf(601)], [0, 0, 1, 1, 2, 3, 3]);
    assert.deepEqual(progressOf(150), { level: 1, floor: 100, next: 300, remaining: 150, percent: 25 });
    assert.deepEqual(progressOf(0), { level: 0, floor: 0, next: 100, remaining: 100, percent: 0 });
    assert.deepEqual(progressOf(300), { level: 2, floor: 300, next: 600, remaining: 300, percent: 0 });
});

test('記錄驗證:名稱與等級門檻不重複、身分組必填;統計的初始值', async () => {
    const { spec, save, env } = await start();
    await save({ name: '常客', level: 5, role: '202' });
    await assert.rejects(save({ name: '常客', level: 10, role: '203' }), /已經有「常客」/);
    await assert.rejects(save({ name: '老客', level: 5, role: '203' }), /第 5 級已經有獎勵了/);
    await assert.rejects(save({ name: '老客', level: 0, role: '203' }), /等級門檻必須是 1–500/);
    await assert.rejects(save({ name: '老客', level: 501, role: '203' }), /等級門檻必須是 1–500/);
    await assert.rejects(save({ name: '老客', level: 10, role: '' }), /獎勵身分組必須是 id/);
    assert.deepEqual(await spec.stats(env), [{ label: '追蹤的成員', value: 0 }, { label: '第一名', value: '—' }, { label: '啟用中的獎勵', value: 0 }]);
});

test('訊息進帳:每則 +15,冷卻 60 秒內只有第一則算;冷卻歸零後每則都算;排行照經驗值排', async () => {
    const { app, spec, say, doc, env } = await start();
    await say('6001'); await say('6001'); await say('6001');
    assert.equal(doc('6001').xp, 15, '冷卻 60 秒:只有第一則進帳');
    await say('6002');
    await spec.settings.set(env, { cooldownSeconds: 0 });
    await say('6001'); await say('6001'); await say('6001');
    assert.equal(doc('6001').xp, 60, '15 + 3 × 15');
    assert.deepEqual(leaderboard(app.services.store, '800').map(row => [row.memberId, row.xp]), [['6001', 60], ['6002', 15]]);
    assert.deepEqual(await spec.stats(env), [{ label: '追蹤的成員', value: 2 }, { label: '第一名', value: '<@6001>(第 0 級)' }, { label: '啟用中的獎勵', value: 0 }]);
});

test('/rank 看自己與看別人;/top 是公開的排行(前 10 名)', async () => {
    const { app, platform, spec, say, command, env } = await start({ cooldownSeconds: 0 });
    await say('6001'); await say('6001'); await say('6002');        // 30 與 15
    const self = await command('rank', '6001');
    assert.deepEqual([self.method, self.ephemeral], ['reply', true], '/rank 只有本人看得到');
    assert.equal(self.content, '**<@6001> 的等級**\n第 0 級 · 30 XP(升到第 1 級還差 70 XP)\n伺服器排名:第 1 名 / 共 2 人');
    const other = await command('rank', '6001', { member: '9999' });
    assert.equal(other.content, '**<@9999> 的等級**\n第 0 級 · 0 XP(升到第 1 級還差 100 XP)', '沒有資料的成員:從零開始、沒有名次');
    const top = await command('top', '6003');
    assert.deepEqual([top.method, top.ephemeral], ['reply', false], '/top 是公開的');
    assert.equal(top.content, '**等級排行(前 2 名)**\n#1 <@6001> — 第 0 級(30 XP)\n#2 <@6002> — 第 0 級(15 XP)');
    // 清掉資料之後:/top 說還沒有人有資料
    await spec.actions.reset.run(env, { member: '6001' });
    await spec.actions.reset.run(env, { member: '6002' });
    assert.equal((await command('top', '6003')).content, '還沒有人有等級資料。');
});

test('升級:通知到設定的頻道({成員} {等級} 換好)、達門檻發獎勵身分組且不重複發;每一步都記事件', async () => {
    const { app, platform, spec, save, enable, say, doc, command, env } = await start({
        xpPerMessage: 100, cooldownSeconds: 0, levelUpChannel: '102', levelUpText: '{成員} 升到了第 {等級} 級!'
    });
    const rule = await enable(await save({ name: '常客', level: 1, role: '202' }));
    await say('6004');
    assert.equal(doc('6004').xp, 100);
    assert.deepEqual(platform.published.map(call => [call.channelId, call.payload.content, call.payload.mentions]),
        [['102', '<@6004> 升到了第 1 級!', ['users']]], '升級通知發到設定的頻道');
    assert.deepEqual(platform.roleChanges, [{ guildId: '800', userId: '6004', add: ['202'], remove: [], reason: 'levels:常客(第 1 級)' }]);
    assert.deepEqual(doc('6004').rewarded, [rule.id], '發過的獎勵記在成員身上');
    assert.deepEqual(app.services.events.query('800', { module: 'levels' }).events.map(event => event.kind),
        ['levels.up', 'levels.reward', 'record.status', 'record.created', 'settings.updated'], '新 → 舊');
    // 第二則:升到第 1 級(300 才到第 2 級)→ 不再通知、獎勵不重複發
    await say('6004');
    assert.equal(doc('6004').xp, 200);
    assert.deepEqual([platform.published.length, platform.roleChanges.length], [1, 1]);
    // 另一位成員只看得到自己的事
    await say('6005', '一次就到');
    assert.equal(platform.published.length, 2);
    assert.equal(platform.roleChanges.length, 2);
    const board = leaderboard(app.services.store, '800').map(row => row.memberId);
    const top = await command('top', '6005');
    assert.match(top.content, /#1 <@6004> — 第 1 級\(200 XP\)/);
    assert.match(top.content, /#2 <@6005> — 第 1 級\(100 XP\)/);
    assert.deepEqual(board, ['6004', '6005']);
});

test('主控台的清除動作:整筆移除;成員本來就沒有資料時說清楚;模組停用就不計算', async () => {
    const { app, spec, say, doc, env } = await start({ cooldownSeconds: 0 });
    await say('6006'); await say('6006');
    assert.equal(doc('6006').xp, 30);
    assert.equal((await spec.actions.reset.run(env, { member: '6006' })).message, '已清除。');
    assert.equal(doc('6006'), null);
    assert.equal((await spec.actions.reset.run(env, { member: '6006' })).message, '這位成員本來就沒有等級資料。');
    await app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, modules: { levels: false } }));
    await say('6007');
    assert.equal(doc('6007'), null, '模組停用:不追蹤');
    // 設定的驗證
    await assert.rejects(spec.settings.set(env, { xpPerMessage: 0 }), /每則訊息的經驗值必須是 1–100/);
    await assert.rejects(spec.settings.set(env, { cooldownSeconds: -1 }), /冷卻秒數必須是 0–3600/);
    await assert.rejects(spec.settings.set(env, { levelUpChannel: 'abc' }), /升級通知頻道不合法/);
    await assert.rejects(spec.settings.set(env, { levelUpText: 'x'.repeat(201) }), /升級通知最多 200 字/);
});
