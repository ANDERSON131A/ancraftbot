// analytics-feature.test.mjs — 社群分析:每日計數(訊息、頻道、時段、成員、進出)、data 資料鉤子、
// 週報(排程到點發布、與上期比較;重開機重排驗證)、驗證與統計。時區固定 UTC 方便斷言。

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeMember, fakeMessage, fakePlatform } from './_fakes.mjs';
import { buildReport, dayKey, deltaLine, hourOf, sumDocs } from '../src/features/analytics.mjs';

after(cleanupApps);

const ON = '啟用中';
const DAY = 24 * 60 * 60 * 1000;

async function start() {
    const platform = fakePlatform({ channelGuilds: { c1: '800', c2: '800', 105: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['analytics'] });
    const spec = app.services.console.get('analytics');
    const env = { guildId: '800', actorId: 'console' };
    await app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, timezone: 'UTC' }));
    const say = async (authorId, content, channelId = 'c1') => {
        await app.discord.onMessageCreate(fakeMessage({ content, authorId, channelId }));
        await settle(app.kernel);
    };
    const doc = key => app.services.store.read('guilds/800/analytics/days', key);
    const save = async record => (await spec.records.save(env, record)).record;
    const move = async (id, to) => {
        const { record } = await spec.records.transition(env, id, to);
        await settle(app.kernel);
        return record;
    };
    return { app, platform, spec, env, say, doc, save, move };
}

test('純函式:時區的日期與小時;一段日期的合計(成員聯集、最活躍時段、最熱頻道);與上期比較的一行', () => {
    const now = Date.UTC(2026, 5, 15, 20, 30);        // UTC 20:30 = 台北 6/16 04:30
    assert.equal(dayKey(now, 'UTC'), '2026-06-15');
    assert.equal(dayKey(now, 'Asia/Taipei'), '2026-06-16', '台北已經是隔天');
    assert.equal(hourOf(now, 'UTC'), 20);
    assert.equal(hourOf(now, 'Asia/Taipei'), 4);

    const docs = [
        { date: '2026-06-14', messages: 100, joins: 3, leaves: 1, members: ['a', 'b'], hours: (() => { const h = Array(24).fill(0); h[20] = 60; h[9] = 40; return h; })(), channels: { c1: 70, c2: 30 } },
        { date: '2026-06-15', messages: 50, joins: 2, leaves: 2, members: ['b', 'c'], hours: (() => { const h = Array(24).fill(0); h[9] = 50; return h; })(), channels: { c1: 20, c3: 30 } },
        { date: '2026-06-20', messages: 999, joins: 9, leaves: 0, members: ['z'], hours: Array(24).fill(0), channels: {} }
    ];
    const summed = sumDocs(docs, ['2026-06-14', '2026-06-15']);
    assert.deepEqual(
        { messages: summed.messages, joins: summed.joins, leaves: summed.leaves, active: summed.activeMembers, peak: summed.peakHour, top: summed.topChannel },
        { messages: 150, joins: 5, leaves: 3, active: 3, peak: 9, top: ['c1', 90] }, '成員取聯集;時段取總和最大;頻道合計');

    assert.equal(deltaLine('訊息量', 1100, 1000), '訊息量 1100(上期 1000,+10%)');
    assert.equal(deltaLine('訊息量', 500, 1000), '訊息量 500(上期 1000,−50%)');
    assert.equal(deltaLine('訊息量', 1000, 1000), '訊息量 1000(上期 1000,±0%)');
    assert.equal(deltaLine('訊息量', 100, 0), '訊息量 100(上期 —)', '上期沒有資料:說清楚');
    assert.match(buildReport({ docs: docs.slice(0, 2), now: Date.UTC(2026, 5, 16, 12), timezone: 'UTC', header: '**本週社群報表:測試**' }),
        /本週社群報表:測試\*\*\n訊息量 150\(上期 —\)/, '沒有上期資料也寫得出來');
});

test('計數:訊息進今天的文件(頻道、時段、成員去重)、成員進出;模組停用就不算', async () => {
    const { app, spec, say, doc, env } = await start();
    const key = dayKey(Date.now(), 'UTC');
    await say('8001', '早'); await say('8001', '午'); await say('8002', '晚安', 'c2');
    const today = doc(key);
    assert.deepEqual(
        { messages: today.messages, channels: today.channels, members: today.members, hour: today.hours[hourOf(Date.now(), 'UTC')] },
        { messages: 3, channels: { c1: 2, c2: 1 }, members: ['8001', '8002'], hour: 3 });
    // 成員進出
    await app.discord.onActivity('guildMemberAdd', fakeMember({ id: '8003' }));
    await settle(app.kernel);
    await app.discord.onActivity('guildMemberRemove', fakeMember({ id: '8004' }));
    await settle(app.kernel);
    assert.deepEqual([doc(key).joins, doc(key).leaves], [1, 1]);
    assert.deepEqual(await spec.stats(env), [
        { label: '今天的訊息', value: 3 }, { label: '今天的活躍成員', value: 2 }, { label: '今天進 / 出', value: '1 / 1' }, { label: '啟用中的週報', value: 0 }
    ]);
    // data 資料鉤子:舊 → 新,含今天的彙總
    const { days, timezone } = await spec.data(env);
    assert.equal(timezone, 'UTC');
    assert.deepEqual(days.at(-1), { date: key, messages: 3, joins: 1, leaves: 1, active: 2 });
    // 模組停用:完全不算
    await app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, modules: { analytics: false } }));
    await say('8001', '這句不算');
    assert.equal(doc(key).messages, 3, '停用之後不計數');
});

test('週報:驗證(名稱不重複、要指定星期與頻道);發布之後計時器排上;重開機補發,內容與上期比較', async () => {
    // 先開一個實例把資料準備好:過去 14 天的每日計數
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-analytics-'));
    const first = await bootApp(fakePlatform({ channelGuilds: { 105: '800' } }), {}, { realFeatures: ['analytics'], dataDir });
    const spec = first.services.console.get('analytics');
    const env = { guildId: '800', actorId: 'console' };
    await first.services.store.update('guilds/800', 'settings', draft => ({ ...draft, timezone: 'UTC' }));
    const record = (await spec.records.save(env, { name: '每週快報', channel: '105', weekday: '1', hour: 9 })).record;
    await assert.rejects(spec.records.save(env, { name: '每週快報', channel: '105', weekday: '1' }), /已經有「每週快報」/);
    await assert.rejects(spec.records.save(env, { name: 'x', channel: '105', weekday: '9' }), /要指定星期/);
    const { record: noChannel } = await spec.records.save(env, { name: '沒頻道的報表', weekday: '1' });
    await assert.rejects(spec.records.transition(env, noChannel.id, ON), /發布之前要先指定發布頻道/);
    // 補上頻道,發布 → 計時器排上
    await spec.records.save(env, { id: record.id, channel: '105' });
    const { record: enabled } = await spec.records.transition(env, record.id, ON);
    assert.ok(enabled.nextAt > Date.now(), '下一次的時刻記在記錄上');
    assert.ok(first.services.schedule.list().some(job => job.key === 'analytics:report:' + record.id), '計時器排上了');

    // 14 天的資料:本週 700 則/12 位;上週 500 則/10 位
    const put = async (daysAgo, messages, members) => {
        const key = dayKey(Date.now() - daysAgo * DAY, 'UTC');
        await first.services.store.update('guilds/800/analytics/days', key, () => ({
            date: key, messages, joins: 2, leaves: 1, members: Array.from({ length: members }, (_, index) => `m${index}`),
            hours: (() => { const h = Array(24).fill(0); h[8] = messages; return h; })(), channels: { c1: messages }
        }), { lazy: true });
    };
    for (let index = 1; index <= 7; index++) await put(index, 100, 12);
    for (let index = 8; index <= 14; index++) await put(index, 50, 5);
    await first.services.store.update('guilds/800/analytics', enabled.id, draft => ({ ...draft, nextAt: Date.now() - 1000 }));
    await first.stop('測試');

    const platform = fakePlatform({ channelGuilds: { 105: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['analytics'], dataDir });
    await settle(app.kernel);
    await new Promise(resolve => setTimeout(resolve, 50));
    await settle(app.kernel);
    const report = platform.published.find(call => call.channelId === '105');
    assert.ok(report, '補發的週報發到指定頻道');
    assert.match(report.payload.content, /\*\*本週社群報表:每週快報\*\*/);
    assert.match(report.payload.content, /訊息量 700\(上期 350,\+100%\)/, '本週 7×100 vs 上期 7×50');
    assert.match(report.payload.content, /新成員 14\(上期 14,±0%\)/);
    assert.match(report.payload.content, /活躍成員 12\(上期 5,\+140%\)/, '成員是聯集(每天同樣 12 位 → 12)');
    assert.match(report.payload.content, /最活躍的時段:8 點/);
    for (let round = 0; round < 20 && !app.services.schedule.list().some(job => job.key === 'analytics:report:' + enabled.id); round++) {
        await settle(app.kernel);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(app.services.schedule.list().some(job => job.key === 'analytics:report:' + enabled.id), '下一次的計時器排上了');
    const doc = app.services.store.read('guilds/800/analytics', enabled.id);
    assert.ok(doc.nextAt > Date.now(), '發完排下一次');
    assert.ok(app.services.events.query('800', { module: 'analytics' }).events.some(event => event.kind === 'analytics.report'));
    // 停用:計時器收掉
    await app.services.console.get('analytics').records.transition({ guildId: '800', actorId: 'console' }, enabled.id, '已停用');
    assert.equal(app.services.schedule.list().some(job => job.key === 'analytics:report:' + enabled.id), false);
});
