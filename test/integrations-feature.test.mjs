// integrations-feature.test.mjs — 通知整合:純函式(三種來源的解析、挑新、範本)、
// 啟用時先「對錶」(記下當下最新、不通知歷史)、輪詢到新項目就發範本通知、失敗累計 3 次自動停用,
// 重新發布會重置失敗計數;網路一律走假的 fetch(零網路守衛之下,整個換掉 globalThis.fetch)。

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakePlatform } from './_fakes.mjs';
import { parseGitHubReleases, parseTwitchStreams, parseYouTubeRss, pickNew, renderTemplate } from '../src/features/integrations/feeds.mjs';

after(cleanupApps);

const ON = '啟用中', OFF = '已停用';
const POLL = '0.05';        // 輪詢間隔覆蓋成 50 毫秒:測試裡等得到
const XML = `<?xml version="1.0"?><feed>
<entry><yt:videoId>v2</yt:videoId><title>新的影片 &amp; 說明</title><link href="https://www.youtube.com/watch?v=v2"/><published>2026-06-02T00:00:00Z</published></entry>
<entry><yt:videoId>v1</yt:videoId><title>舊的影片</title><link href="https://www.youtube.com/watch?v=v1"/><published>2026-06-01T00:00:00Z</published></entry>
</feed>`;

const ok = body => ({ ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) });

async function start({ releases = [], streams = [], xml = XML, twitchCreds = false, failWith = null } = {}) {
    const calls = [];
    let currentXml = xml;
    let currentReleases = releases;
    let currentStreams = streams;
    const fakeFetch = async (url, init = {}) => {
        calls.push([String(url), init.method ?? 'GET']);
        if (failWith != null && calls.length >= failWith.after) throw new Error('網路壞了(測試)');
        if (String(url).includes('youtube.com/feeds')) return ok(currentXml);
        if (String(url).includes('api.github.com')) return ok(JSON.stringify(currentReleases));
        if (String(url).includes('id.twitch.tv')) {
            if (!twitchCreds) return { ok: false, status: 401, text: async () => '', json: async () => ({}) };
            return ok(JSON.stringify({ access_token: 'token' }));
        }
        if (String(url).includes('api.twitch.tv')) return ok(JSON.stringify({ data: currentStreams }));
        return ok('{}');
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fakeFetch;
    const platform = fakePlatform({ channelGuilds: { 106: '800' } });
    const app = await bootApp(platform, {}, { realFeatures: ['integrations'], env: { INTEGRATIONS_POLL_SECONDS: POLL, TWITCH_CLIENT_ID: 'cid', TWITCH_CLIENT_SECRET: 'sec' } });
    const spec = app.services.console.get('integrations');
    const env = { guildId: '800', actorId: 'console' };
    await app.services.store.update('guilds/800', 'settings', draft => ({ ...draft, notifyChannel: '106' }));
    const save = async record => (await spec.records.save(env, record)).record;
    const move = async (id, to) => {
        const { record } = await spec.records.transition(env, id, to);
        await settle(app.kernel);
        return record;
    };
    const all = async () => (await spec.records.list(env, { limit: 100 })).records;
    const doc = id => app.services.store.read('guilds/800/integrations', id);
    const notices = () => platform.published.filter(call => call.channelId === '106').map(call => call.payload.content);
    const posts = () => platform.published.filter(call => call.channelId !== '106').map(call => [call.channelId, call.payload.content]);
    // 先停掉自己的 app(輪詢的計時器不再打 fetch),再還原真的 fetch(離線守衛)
    const restore = async () => {
        try { await app.stop('測試'); } catch { /* 重複關機可忽略 */ }
        globalThis.fetch = originalFetch;
    };
    const setXml = next => { currentXml = next; };
    const setReleases = next => { currentReleases = next; };
    const setStreams = next => { currentStreams = next; };
    return { app, platform, spec, env, save, move, all, doc, notices, posts, calls, restore, setXml, setReleases, setStreams, fakeFetch };
}

test('純函式:三種來源的解析(實體、CDATA)、挑沒看過的、範本渲染', () => {
    const items = parseYouTubeRss(XML);
    assert.deepEqual(items.map(item => [item.id, item.title]), [['v2', '新的影片 & 說明'], ['v1', '舊的影片']], '實體要解開、來源的順序就是最新在前');
    assert.equal(items[0].link, 'https://www.youtube.com/watch?v=v2');

    const releases = parseGitHubReleases([{ id: 3, tag_name: 'v2.0', name: '大版本', html_url: 'https://github.com/a/b/releases/v2.0', published_at: '2026-06-02T00:00:00Z' }, { id: 2, tag_name: 'v1.9', name: null, html_url: 'https://github.com/a/b/releases/v1.9', published_at: null }]);
    assert.deepEqual(releases.map(item => [item.id, item.title]), [['3', '大版本'], ['2', 'v1.9']], '沒有名稱就用 tag');

    const streams = parseTwitchStreams({ data: [{ id: '99', title: '週五夜播', user_login: 'someone', started_at: '2026-06-02T12:00:00Z' }] });
    assert.deepEqual(streams[0].link, 'https://www.twitch.tv/someone');

    assert.deepEqual(pickNew(items, null).map(item => item.id), ['v2', 'v1'], '第一次:全部都算新(但上限 5 筆)');
    assert.deepEqual(pickNew(items, 'v2').map(item => item.id), [], '都看過了:空');
    assert.deepEqual(pickNew([...items].reverse(), 'v1').map(item => item.id), [], '順序以來源為準(最新在前)');
    assert.deepEqual(pickNew([{ id: 'x1' }, { id: 'x2' }, { id: 'x3' }, { id: 'x4' }, { id: 'x5' }, { id: 'x6' }], null).length, 5, '單次最多 5 筆');

    assert.equal(renderTemplate('{來源} 有新動態:{標題}\n{連結}', { 來源: 'YouTube', 標題: '新片', 連結: 'https://x' }), 'YouTube 有新動態:新片\nhttps://x');
    assert.equal(renderTemplate('不認識的 {佔位} 保留', {}), '不認識的 {佔位} 保留');
});

test('驗證:名稱不重複;三種來源的目標格式;啟用要指定頻道;範本有預設值', async () => {
    const ctx = await start();
    try {
        const { spec, save, env } = ctx;
        await save({ name: '頻道', kind: 'youtube', target: 'UC1234567890abcd', channel: '106' });
        await assert.rejects(save({ name: '頻道', kind: 'youtube', target: 'UC1234567890abcd', channel: '106' }), /已經有「頻道」/);
        await assert.rejects(save({ name: 'a', kind: 'youtube', target: '不是id', channel: '106' }), /頻道網址或 UC 開頭/);
        await assert.rejects(save({ name: 'b', kind: 'github', target: '只有名字', channel: '106' }), /owner\/repo/);
        await assert.rejects(save({ name: 'c', kind: 'twitch', target: 'ab', channel: '106' }), /帳號名或頻道網址/);
        await assert.rejects(save({ name: 'd', kind: '陌生', target: 'x', channel: '106' }), /來源種類不合法/);
        await assert.rejects(save({ name: 'e', kind: 'youtube', target: 'UC1234567890abcd', channel: 'abc' }), /通知頻道必須是 id/);
        await assert.rejects(save({ name: 'f', kind: 'youtube', target: 'UC1234567890abcd', channel: '106', template: 'x'.repeat(501) }), /通知範本最多 500 字/);
        const { record: draft } = await spec.records.save(env, { name: 'g', kind: 'github', target: 'me/my-repo' });
        assert.equal(draft.template, '{來源} 有新動態:{標題}\n{連結}', '沒給範本:用預設');
        await assert.rejects(ctx.move(draft.id, ON), /發布之前要先指定通知頻道/);
        assert.deepEqual(await spec.stats(env), [{ label: '啟用中 / 全部', value: '0 / 2' }, { label: 'YouTube / GitHub / Twitch', value: '0 / 0 / 0' }, { label: '在失敗計數中的來源', value: 0 }]);
    } finally { await ctx.restore(); }
});

test('啟用先對錶(記下最新、不通知歷史);之後輪詢到新項目才發範本通知;失敗計數成功後歸零', async () => {
    const ctx = await start();
    try {
        const { app, platform, spec, env, save, move, all, doc, posts, calls } = ctx;
        const source = await save({ name: 'YT 頻道', kind: 'youtube', target: 'UC1234567890abcd', channel: '105' });
        await move(source.id, ON);
        await settle(app.kernel);
        await new Promise(resolve => setTimeout(resolve, 120));
        await settle(app.kernel);
        const baseline = doc(source.id);
        assert.equal(baseline.lastId, 'v2', '對錶:記下當下最新');
        assert.equal(posts().length, 0, '歷史不通知');
        assert.ok(app.services.schedule.list().some(job => job.key === 'integrations:poll:' + source.id), '輪詢的計時器排上了');
        assert.ok(calls.some(([url]) => url.includes('youtube.com/feeds')), '真的去抓了(假的 fetch)');

        // 來源出現新影片:下一次輪詢發通知(範本渲染)
        ctx.setXml(XML.replace('<feed>', '<feed><entry><yt:videoId>v3</yt:videoId><title>最快上手</title><link href="https://www.youtube.com/watch?v=v3"/><published>2026-06-03T00:00:00Z</published></entry>'));
        for (const deadline = Date.now() + 5000; posts().length === 0 && Date.now() < deadline;) {
            await settle(app.kernel);
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert.deepEqual(posts(), [['105', 'YouTube 有新動態:最快上手\nhttps://www.youtube.com/watch?v=v3']]);
        assert.equal(doc(source.id).lastId, 'v3');
        assert.equal(doc(source.id).failures, 0);

        // 假的 fetch 壞掉一次:失敗計 1;恢復之後計數歸零
        ctx.setReleases([]);      // 先確認另一個來源不受影響(這個案例只有 YouTube)
        const broken = async () => { throw new Error('暫時斷線'); };
        globalThis.fetch = broken;
        for (const deadline = Date.now() + 5000; (doc(source.id).failures ?? 0) < 1 && Date.now() < deadline;) {
            await settle(app.kernel);
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert.ok((doc(source.id).failures ?? 0) >= 1, '失敗計數上升');
        for (const deadline = Date.now() + 5000; !app.services.events.query('800', { module: 'integrations' }).events.some(event => event.kind === 'integration.error') && Date.now() < deadline;) {
            await settle(app.kernel);
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert.ok(app.services.events.query('800', { module: 'integrations' }).events.some(event => event.kind === 'integration.error'), '失敗記一筆事件');
        // 輪詢很快(50 毫秒):壞掉的時間窗裡可能直接撞上「連續失敗 3 次」的自動停用 —— 兩條路都成立
        if (doc(source.id).status === OFF) await move(source.id, ON);      // 重新發布:失敗歸零、重新對錶
        globalThis.fetch = ctx.fakeFetch;      // 恢復:假的 fetch
        for (const deadline = Date.now() + 5000; (doc(source.id).failures ?? 0) !== 0 && Date.now() < deadline;) {
            await settle(app.kernel);
            await new Promise(resolve => setTimeout(resolve, 30));
        }
        assert.equal(doc(source.id).failures, 0, '成功之後失敗計數歸零');
        assert.equal(doc(source.id).status, ON);
        void env; void all;
    } finally { await ctx.restore(); }
});

test('連續失敗 3 次:自動停用、通報管理頻道、輪詢停止;重新發布會重置並重新對錶', async () => {
    const ctx = await start({ failWith: { after: 1 }, twitchCreds: false });
    try {
        const { app, platform, spec, save, move, all, doc, notices, calls } = ctx;
        const source = await save({ name: '台直播', kind: 'twitch', target: 'someone', channel: '105' });
        const enabled = await move(source.id, ON);
        for (const deadline = Date.now() + 8000; doc(enabled.id)?.status !== OFF && Date.now() < deadline;) {
            await settle(app.kernel);
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.equal(doc(enabled.id).status, OFF, '連續失敗:自動停用');
        for (const deadline = Date.now() + 5000; !notices().some(text => text.includes('已自動停用')) && Date.now() < deadline;) {
            await settle(app.kernel);
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.match(notices().at(-1), /通知來源「台直播」連續失敗,已自動停用/);
        assert.ok(app.services.events.query('800', { module: 'integrations' }).events.some(event => event.kind === 'integration.paused'));
        const stopped = calls.length;
        await new Promise(resolve => setTimeout(resolve, 250));
        await settle(app.kernel);
        assert.equal(calls.length, stopped, '停用之後不再輪詢');

        // 重新發布:失敗計數歸零、重新對錶(沒有憑證會再失敗,但那是另一輪的事)
        const republished = await move(enabled.id, ON);
        assert.equal(republished.failures, 0);
        assert.ok(app.services.schedule.list().some(job => job.key === 'integrations:poll:' + enabled.id), '輪詢重新排上');
    } finally { await ctx.restore(); }
});

test('GitHub 的版本發布與 Twitch 的開台通知(憑證走 .env 的設定)', async () => {
    const ctx = await start({
        releases: [{ id: 7, tag_name: 'v1.2', name: '修正版', html_url: 'https://github.com/me/my-repo/releases/v1.2', published_at: '2026-06-02T00:00:00Z' }],
        streams: [{ id: '77', title: '週五夜播', user_login: 'someone', started_at: '2026-06-02T12:00:00Z' }],
        twitchCreds: true
    });
    try {
        const { app, platform, spec, save, move, posts, calls } = ctx;
        const gh = await save({ name: 'repo 發布', kind: 'github', target: 'me/my-repo', channel: '105', template: '{來源}:{標題} → {連結}' });
        await move(gh.id, ON);
        await settle(app.kernel);
        await new Promise(resolve => setTimeout(resolve, 100));
        await settle(app.kernel);
        ctx.setReleases([{ id: 8, tag_name: 'v1.3', name: '再修正', html_url: 'https://github.com/me/my-repo/releases/v1.3', published_at: '2026-06-03T00:00:00Z' }]);
        const tw = await save({ name: '台直播', kind: 'twitch', target: 'twitch.tv/someone', channel: '105' });
        await move(tw.id, ON);
        await settle(app.kernel);
        await new Promise(resolve => setTimeout(resolve, 100));
        await settle(app.kernel);
        ctx.setStreams([{ id: '88', title: '週五夜播', user_login: 'someone', started_at: '2026-06-03T12:00:00Z' }]);
        for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
            await settle(app.kernel);
            await new Promise(resolve => setTimeout(resolve, 30));
            if (posts().some(([, content]) => content.includes('再修正')) && posts().some(([, content]) => content.includes('週五夜播'))) break;
        }
        assert.ok(posts().some(([channel, content]) => channel === '105' && content === 'GitHub:再修正 → https://github.com/me/my-repo/releases/v1.3'), 'GitHub 的發布通知');
        assert.ok(posts().some(([channel, content]) => channel === '105' && content === 'Twitch 有新動態:週五夜播\nhttps://www.twitch.tv/someone'), 'Twitch 的開台通知');
        assert.ok(calls.some(([url, method]) => url.includes('id.twitch.tv') && method === 'POST'), 'Twitch 先取 app token');
        assert.ok(calls.some(([url]) => url.includes('api.twitch.tv/helix/streams')), '再查開台狀態');
        void platform;
    } finally { await ctx.restore(); }
});
