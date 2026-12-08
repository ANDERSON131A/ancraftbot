// schedule-feature.test.mjs — 排程公告:時間計算(時區、每天、每週)、排程與取消、立即發布、
// 啟動時重排(過點 24 小時內補發、超過就略過並記事件)、統計。
// 到點發布的計時器路徑透過「重開機」驗證:同一份資料目錄先排程、把 nextAt 移進過去、再開一個實例

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakePlatform } from './_fakes.mjs';
import { nextAt, tzOffset, wallTime } from '../src/features/schedule/next.mjs';

after(cleanupApps);

const DRAFT = '草稿', SCHEDULED = '已排程', POSTED = '已發布', CANCELLED = '已取消';
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

async function start(env = {}) {
    const platform = fakePlatform({ channelGuilds: { 102: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['schedule'], env });
    const spec = app.services.console.get('schedule');
    const consoleEnv = { guildId: '800', actorId: 'console' };
    const save = async record => (await spec.records.save(consoleEnv, record)).record;
    // 主控台的路徑(轉移、動作)請求的發布是發後即忘:等平台的寫入計數穩定再斷言
    const stable = async () => {
        for (let quiet = 0; quiet < 10;) {
            const before = platform.published.length;
            await settle(app.kernel);
            await new Promise(resolve => setTimeout(resolve, 25));
            quiet = platform.published.length === before ? quiet + 1 : 0;
        }
    };
    const move = async (id, to) => {
        const { record } = await spec.records.transition(consoleEnv, id, to);
        await stable();
        return record;
    };
    const all = async () => (await spec.records.list(consoleEnv, { limit: 100 })).records;
    return { app, platform, spec, env: consoleEnv, save, move, all, stable };
}

test('時間計算:牆面時間在某時區的瞬間;單次、每天、每週的下一個發布時刻;星期以該時區為準', () => {
    // 時區的位移:台北 UTC+8,紐約冬夏 -5/-4
    assert.equal(tzOffset(Date.UTC(2026, 5, 15, 4, 0), 'Asia/Taipei'), 8 * 60 * MINUTE);
    assert.equal(tzOffset(Date.UTC(2026, 0, 15, 12, 0), 'America/New_York'), -5 * 60 * MINUTE);
    assert.equal(tzOffset(Date.UTC(2026, 6, 15, 12, 0), 'America/New_York'), -4 * 60 * MINUTE, '日光節約時間');
    assert.equal(wallTime(2026, 6, 15, 20, 30, 'UTC'), Date.UTC(2026, 5, 15, 20, 30));
    assert.equal(wallTime(2026, 6, 15, 20, 30, 'Asia/Taipei'), Date.UTC(2026, 5, 15, 12, 30), '台北 20:30 = UTC 12:30');

    const when = '2026-06-15T20:30';      // 週一
    assert.equal(nextAt({ when, repeat: 'once', timezone: 'UTC' }, Date.UTC(2026, 5, 15, 10, 0)), Date.UTC(2026, 5, 15, 20, 30));
    assert.equal(nextAt({ when, repeat: 'once', timezone: 'UTC' }, Date.UTC(2026, 5, 15, 20, 30)), null, '時間到了:過去');
    assert.equal(nextAt({ when, repeat: 'daily', timezone: 'UTC' }, Date.UTC(2026, 5, 15, 20, 31)), Date.UTC(2026, 5, 16, 20, 30), '每天:隔天同一個幾點幾分');
    assert.equal(nextAt({ when, repeat: 'daily', timezone: 'UTC' }, Date.UTC(2026, 5, 15, 20, 29)), Date.UTC(2026, 5, 15, 20, 30), '還沒到:就是今天');
    assert.equal(nextAt({ when, repeat: 'weekly', weekday: '1', timezone: 'UTC' }, Date.UTC(2026, 5, 15, 20, 31)), Date.UTC(2026, 5, 22, 20, 30), '每週一:下週一');
    assert.equal(nextAt({ when, repeat: 'weekly', weekday: '2', timezone: 'UTC' }, Date.UTC(2026, 5, 15, 20, 31)), Date.UTC(2026, 5, 16, 20, 30), '每週二:明天就是');
    // 時區裡的星期:台北 2026-06-21T23:00 是週日(UTC 是 15:00 週日)
    assert.equal(new Date(wallTime(2026, 6, 21, 23, 0, 'Asia/Taipei') + tzOffset(wallTime(2026, 6, 21, 23, 0, 'Asia/Taipei'), 'Asia/Taipei')).getUTCDay(), 0);
    assert.equal(nextAt({ when: 'x', timezone: 'UTC' }, 0), null, '格式不對:null');
    assert.equal(nextAt({ when: '2026-13-40T99:00', timezone: 'UTC' }, 0), null, '不存在的時間:null');
});

test('記錄驗證與排程:要有頻道、內容、時間;單次的時間過去了就不排;取消與恢復草稿;立即發布', async () => {
    const { app, platform, spec, save, move, all, env, stable } = await start();
    await app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, timezone: 'UTC' }));
    const future = new Date(Date.now() + 60 * MINUTE);
    const when = `${future.toISOString().slice(0, 13)}:${future.toISOString().slice(14, 16)}`;      // 未來的一個整分鐘
    await assert.rejects(move((await save({ name: '沒頻道', text: 'x', when, repeat: 'once' })).id, SCHEDULED), /排程之前要先指定發布頻道/);
    const record = await save({ name: '每週快訊', channel: '102', text: '本週重點…', when, repeat: 'weekly', weekday: String(future.getUTCDay()) });
    await assert.rejects(save({ name: '每週快訊', channel: '102', text: 'x', when, repeat: 'once' }), /已經有「每週快訊」/);
    await assert.rejects(save({ name: 'x', channel: '102', text: '', repeat: 'once' }), /公告內容不能空白/);
    await assert.rejects(save({ name: 'x', channel: '102', text: 'x'.repeat(2001), repeat: 'once' }), /公告內容最多 2000 字/);
    await assert.rejects(save({ name: 'x', channel: '102', text: 'x', when: '2026-06-15 20:30', repeat: 'once' }), /發布時間不合法/);
    await assert.rejects(save({ name: 'x', channel: '102', text: 'x', when: '2026-02-30T12:00', repeat: 'once' }), /要是真的存在的時間/);
    await assert.rejects(save({ name: 'x', channel: '102', text: 'x', repeat: 'weekly', weekday: '7' }), /要指定星期/);
    await save({ name: '太晚', channel: '102', text: 'x', when: '2020-01-01T00:00', repeat: 'once' });      // 過去的時間可以存草稿
    const past = (await all()).find(item => item.name === '太晚');
    await assert.rejects(move(past.id, SCHEDULED), /排定的時間已經過去了/);

    // 排程:計時器排上、nextAt 記在記錄上;取消;恢復草稿;再排程
    const scheduled = await move(record.id, SCHEDULED);
    assert.equal(scheduled.status, SCHEDULED);
    assert.ok(Number.isFinite(scheduled.nextAt) && scheduled.nextAt > Date.now() - MINUTE, '下一次的瞬間記在記錄上');
    assert.ok(app.services.schedule.list().some(job => job.key === 'schedule:post:' + record.id), '計時器排上了');
    await move(record.id, CANCELLED);
    assert.equal(app.services.schedule.list().some(job => job.key === 'schedule:post:' + record.id), false, '取消:計時器收掉');
    await move(record.id, DRAFT);
    await assert.rejects(move(record.id, CANCELLED), /無法從「草稿」變更為「已取消」/);
    const again = await move(record.id, SCHEDULED);
    assert.equal(again.status, SCHEDULED);

    // 立即發布:發到頻道、轉成已發布、計時器收掉
    const posted = await move(record.id, POSTED);
    assert.equal(platform.published.length, 0, '轉移本身不發布(立即發布走主控台的動作)');
    assert.equal(posted.status, POSTED);
    const action = await spec.actions.post.run(env, { name: '每週快訊' });
    await stable();
    assert.match(action.message, /已把「每週快訊」發到 <#102>/);
    assert.deepEqual(platform.published.map(call => [call.channelId, call.payload.content]), [['102', '本週重點…']]);
    await assert.rejects(spec.actions.post.run(env, { name: '不存在' }), /沒有「不存在」這則公告/);
    assert.deepEqual(await spec.stats(env), [{ label: '已排程 / 全部', value: '0 / 3' }, { label: '重複的公告', value: 0 }, { label: '下一則', value: '—' }]);
});

test('啟動重排:過點 24 小時內的單次公告補發;超過就略過並記事件;重複的公告照下一次排', async () => {
    // 先開一個實例把資料準備好:時區 UTC、三則公告(已排程),再把 nextAt 改成過去
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-schedule-'));
    const first = await bootApp(fakePlatform({ channelGuilds: { 102: '800' } }), {}, { realFeatures: ['schedule'], dataDir });
    const spec = first.services.console.get('schedule');
    const env = { guildId: '800', actorId: 'console' };
    await first.services.store.update('guilds/800', 'settings', draft => ({ ...draft, timezone: 'UTC', notifyChannel: '102' }));
    const late = (await spec.records.save(env, { name: '遲到的公告', channel: '102', text: '補發', when: '2030-01-01T00:00', repeat: 'once' })).record;
    const stale = (await spec.records.save(env, { name: '太舊的公告', channel: '102', text: '略過', when: '2030-01-01T00:00', repeat: 'once' })).record;
    const daily = (await spec.records.save(env, { name: '每日常訊', channel: '102', text: '每日常訊', when: '2030-01-01T08:00', repeat: 'daily' })).record;
    for (const record of [late, stale, daily]) await spec.records.transition(env, record.id, SCHEDULED);
    // 把 nextAt 移到過去:遲到的在 1 分鐘前(24 小時內 → 補發);太舊的在 25 小時前(略過);每日常訊的下一次在未來
    await first.services.store.update('guilds/800/schedule', late.id, draft => ({ ...draft, nextAt: Date.now() - MINUTE }));
    await first.services.store.update('guilds/800/schedule', stale.id, draft => ({ ...draft, nextAt: Date.now() - 25 * 60 * MINUTE }));
    await first.stop('測試');

    const platform = fakePlatform({ channelGuilds: { 102: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['schedule'], dataDir });
    for (let round = 0; round < 40; round++) {
        await settle(app.kernel);
        await new Promise(resolve => setTimeout(resolve, 25));
        if (platform.published.length >= 1 && app.services.schedule.list().some(job => job.key.startsWith('schedule:post:'))) break;
    }
    await settle(app.kernel);
    const spec2 = app.services.console.get('schedule');
    const records = await spec2.records.list(env, { limit: 100 });
    const byName = Object.fromEntries(records.records.map(record => [record.name, record]));
    assert.deepEqual(platform.published.map(call => [call.channelId, call.payload.content]), [['102', '補發']], '過點不久的單次公告補發');
    assert.equal(byName['遲到的公告'].status, POSTED);
    assert.equal(byName['太舊的公告'].status, CANCELLED, '離線超過 24 小時:略過');
    assert.equal(byName['每日常訊'].status, SCHEDULED, '重複的公告照常排著');
    assert.ok(app.services.schedule.list().some(job => job.key === 'schedule:post:' + byName['每日常訊'].id), '每日常訊的計時器排上了');
    const kinds = app.services.events.query('800', { module: 'schedule' }).events.map(event => event.kind);
    assert.equal(kinds.filter(kind => kind === 'schedule.skip').length, 1, '略過的記一筆事件');
    assert.match(app.services.events.query('800', { module: 'schedule' }).events.find(event => event.kind === 'schedule.skip').title, /離線超過 24 小時/);
});

test('到點發布(計時器):重複的公告發完會排下一次', async () => {
    // when 設成下一個整分鐘會等太久:直接以「啟動重排」的補發路徑驗證同一個工作
    // (daily 的公告在啟動時 nextAt 過點 → 立即發布並重新排下一次)
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-schedule-'));
    const first = await bootApp(fakePlatform({ channelGuilds: { 102: '800' } }), {}, { realFeatures: ['schedule'], dataDir });
    const spec = first.services.console.get('schedule');
    const env = { guildId: '800', actorId: 'console' };
    await first.services.store.update('guilds/800', 'settings', draft => ({ ...draft, timezone: 'UTC' }));
    const daily = (await spec.records.save(env, { name: '每日晨報', channel: '102', text: '早安', when: '2030-01-01T08:00', repeat: 'daily' })).record;
    await spec.records.transition(env, daily.id, SCHEDULED);
    await first.services.store.update('guilds/800/schedule', daily.id, draft => ({ ...draft, nextAt: Date.now() - 2 * MINUTE }));
    await first.stop('測試');

    const platform = fakePlatform({ channelGuilds: { 102: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['schedule'], dataDir });
    await settle(app.kernel);
    await new Promise(resolve => setTimeout(resolve, 50));
    await settle(app.kernel);
    assert.deepEqual(platform.published.map(call => call.payload.content), ['早安'], '過點的重複公告補發一次');
    const doc = app.services.store.read(`guilds/800/schedule`, daily.id);
    assert.ok(doc.nextAt > Date.now(), '發完之後排了下一次(明天)');
    for (let round = 0; round < 20 && !app.services.schedule.list().some(job => job.key === 'schedule:post:' + daily.id); round++) {
        await settle(app.kernel);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(app.services.schedule.list().some(job => job.key === 'schedule:post:' + daily.id), '下一次的計時器排上了');
    assert.equal(app.services.store.read('guilds/800/schedule', daily.id).status, SCHEDULED, '重複的公告停在已排程');
});
