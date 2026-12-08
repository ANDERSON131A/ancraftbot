// console.test.mjs — 主控台後端:登入與工作階段、同源與 CSRF、各路由、CSV 匯出、靜態檔案、node 橋接
// 直接以 Request 呼叫 handler(純函式);開埠只用迴圈位址的臨時埠,不發任何請求(零網路)

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fail } from '../src/shared/errors.mjs';
import { createRecords } from '../src/shared/feature.mjs';
import { moduleEnabled, serverSettings } from '../src/shared/server-settings.mjs';
import { createStore } from '../src/host/services/store.mjs';
import { createEvents } from '../src/host/services/events.mjs';
import { createConsoleRegistry } from '../src/host/services/console.mjs';
import { validateConsoleSpec } from '../src/console/spec.mjs';
import { createAuth, parseCookies, SESSION_COOKIE, SESSION_TTL_MS } from '../src/console/auth.mjs';
import { createConsoleHandler } from '../src/console/handler.mjs';
import { createNodeBridge } from '../src/console/server.mjs';
import { MODULE_GROUPS } from '../src/console/groups.mjs';
import { fakeGuild, fakePlatform } from './_fakes.mjs';

const dirs = [];
const servers = [];
after(async () => {
    for (const server of servers) { try { await server.close(); } catch { /* 已關閉可忽略 */ } }
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
const tmpDir = prefix => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(dir); return dir; };

// 手動時鐘(登入失敗的時間窗、工作階段的到期)
function clock(start = 1_800_000_000_000) {
    let at = start;
    return { now: () => at, advance: ms => { at += ms; } };
}

// ── 登入與工作階段 ───────────────────────────────────────────
test('auth:密語正確才發工作階段;一分鐘內失敗 5 次就暫拒到時間窗結束;工作階段 12 小時到期、登出即失效', () => {
    const time = clock();
    const auth = createAuth({ password: 'sekret', now: time.now });
    for (let i = 1; i <= 5; i++) assert.deepEqual(auth.login('wrong'), { ok: false, reason: 'wrong', retryAfterMs: 0 }, `第 ${i} 次失敗`);
    const locked = auth.login('wrong');
    assert.deepEqual([locked.ok, locked.reason, locked.retryAfterMs], [false, 'locked', 60_000], '累積 5 次之後:暫拒,並告知還要等多久');
    assert.equal(auth.login('sekret').ok, false, '被鎖的期間答對也不放行');
    assert.equal(auth.size(), 0);
    time.advance(60_001);
    const session = auth.login('sekret');
    assert.equal(session.ok, true, '時間窗過去後可以再試');
    assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(session.expiresAt, time.now() + SESSION_TTL_MS);

    const verified = auth.verify(session.token);
    assert.deepEqual([verified.token, verified.csrf], [session.token, session.csrf]);
    assert.equal(auth.checkCsrf(session.token, session.csrf), true);
    assert.equal(auth.checkCsrf(session.token, 'nope'), false);
    assert.equal(auth.checkCsrf(session.token, undefined), false);
    const other = auth.login('sekret');
    assert.notEqual(other.csrf, session.csrf, '每個工作階段有自己的 CSRF token');
    assert.equal(auth.checkCsrf(session.token, other.csrf), false, '別的工作階段的 CSRF token 不通用');
    assert.equal(auth.verify('偽造的 token'), null);
    assert.equal(auth.verify(undefined), null);
    assert.equal(auth.size(), 2);

    time.advance(SESSION_TTL_MS);
    assert.equal(auth.verify(session.token), null, '到期即失效');
    assert.equal(auth.verify(other.token), null);
    const fresh = auth.login('sekret');
    assert.equal(auth.logout(fresh.token), true);
    assert.equal(auth.verify(fresh.token), null, '登出即失效');
    assert.equal(auth.logout(fresh.token), false);
    assert.throws(() => createAuth({}), /通關密語/);
    assert.throws(() => createAuth({ password: '' }), /通關密語/);
});

test('auth:cookie 的屬性(HttpOnly、SameSite=Strict、12 小時)與清除;cookie 表頭的解析', () => {
    const auth = createAuth({ password: 'sekret' });
    const { token } = auth.login('sekret');
    const cookie = auth.cookie(token);
    assert.equal(cookie.startsWith(`${SESSION_COOKIE}=${token}; `), true);
    for (const part of ['HttpOnly', 'SameSite=Strict', 'Path=/', `Max-Age=${SESSION_TTL_MS / 1000}`]) assert.ok(cookie.includes(part), part);
    assert.equal(cookie.includes('Secure'), false, '主控台走本機 http:加了 Secure 瀏覽器就不會送 cookie');
    assert.equal(auth.clearCookie(), `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    assert.deepEqual(parseCookies(`a=1; ${SESSION_COOKIE}=xyz; b="q=r" ; broken`), { a: '1', [SESSION_COOKIE]: 'xyz', b: '"q=r"' });
    assert.deepEqual(parseCookies(null), {});
});

// ── handler ──────────────────────────────────────────────────
const HOST = '127.0.0.1:8787';
const ORIGIN = `http://${HOST}`;

// 示範模組:設定、記錄、動作、統計、自帶腳本(處理函式直接落在 store 上,與功能插件同一套做法)
function demoSpec(store) {
    const scope = guildId => `guilds/${guildId}`;
    const records = createRecords(store, 'demo', { statuses: ['草稿', '啟用中'], initial: '草稿', transitions: [{ from: '草稿', to: '啟用中', label: '啟用' }] });
    return {
        title: '示範', group: '正式功能', description: '測試用的模組',
        settings: {
            fields: [{ key: 'greeting', label: '問候', type: 'text' }],
            get: ({ guildId }) => { const doc = store.read(scope(guildId), 'demo'); return { values: { greeting: doc?.greeting ?? '你好' }, version: doc?.version ?? 0 }; },
            set: ({ guildId }, values, { version } = {}) => store.update(scope(guildId), 'demo', (draft, current) => {
                if (version != null && (current?.version ?? 0) !== version) throw fail('CONFLICT', '設定剛被別人改過', { version: current?.version ?? 0 });
                if (typeof values.greeting !== 'string' || values.greeting.length === 0) throw fail('VALIDATION', '問候不能是空的');
                return { greeting: values.greeting };
            }).then(({ doc }) => ({ values: { greeting: doc.greeting }, version: doc.version }))
        },
        records: {
            name: '筆記', fields: [], statuses: ['草稿', '啟用中'], transitions: [{ from: '草稿', to: '啟用中', label: '啟用' }],
            list: (env, query) => { const rows = [...records.list(env.guildId)].reverse(); return { records: rows, more: false }; },
            save: (env, record, { version } = {}) => records.save(env.guildId, record, { version }).then(({ doc }) => ({ record: doc })),
            remove: async (env, id) => {
                if (!records.get(env.guildId, id)) throw fail('NOT_FOUND', '記錄不存在');
                await records.remove(env.guildId, id);
                return { removed: true };
            },
            transition: (env, id, to, { version } = {}) => records.transition(env.guildId, id, to, { version }).then(({ doc }) => ({ record: doc }))
        },
        actions: {
            ping: { label: 'Ping', run: () => ({ message: 'pong' }) },
            boom: { label: '爆炸', run: () => { throw new TypeError('非 fail 造出的錯誤'); } }
        },
        stats: () => [{ label: '筆記', value: 1 }],
        custom: { script: '/features/demo/page.js', tab: '編輯器' }
    };
}

async function setup({ password = 'sekret', remote = false, guilds } = {}) {
    const dir = tmpDir('bot-console-');
    const featuresDir = path.join(dir, 'features');
    fs.mkdirSync(path.join(featuresDir, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(featuresDir, 'demo', 'page.js'), '// 示範模組自帶的頁面腳本\n');
    const store = createStore({ dir: path.join(dir, 'data') });
    await store.load();
    const events = createEvents({ store });
    const registry = createConsoleRegistry({ validate: validateConsoleSpec });
    const platform = fakePlatform({ guilds: guilds ?? [fakeGuild()] });
    const adapters = [{
        platform: 'discord',
        listGuilds: () => platform.client.listGuilds(),
        describeGuild: guildId => platform.client.describeGuild(guildId),
        inviteUrl: permissions => platform.client.inviteUrl(permissions)
    }];
    const logs = [];
    const auth = createAuth({ password });
    const handle = createConsoleHandler({ auth, store, events, registry, adapters, featuresDir, remote, groups: MODULE_GROUPS, dryRun: true, log: line => logs.push(line) });
    registry.module('demo', demoSpec(store));
    registry.module('bare', { title: '空模組', group: '系統', description: '' });
    registry.module('settings', { title: '伺服器設定', group: '系統', description: '' });   // 真品由 settings 插件登記;這裡只讓「不能關掉」的規則有對象
    return { handle, store, events, registry, platform, logs, auth, dir };
}

// 以給定的身分與來源發請求
const call = (handle, method, pathname, { body, session = null, csrf = undefined, origin = ORIGIN, host = HOST, headers = {} } = {}) => handle(new Request(`http://${host}${pathname}`, {
    method,
    headers: {
        ...(origin == null ? {} : { origin }),
        ...(session ? { cookie: `${SESSION_COOKIE}=${session.token}` } : {}),
        ...(csrf === undefined ? (session ? { 'x-csrf-token': session.csrf } : {}) : { 'x-csrf-token': csrf }),
        ...headers
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
}));
const data = async response => [response.status, await response.json()];
async function login(handle, password = 'sekret') {
    const response = await call(handle, 'POST', '/api/login', { body: { password } });
    const body = await response.json();
    assert.equal(response.status, 200, '登入成功');
    return { token: parseCookies(response.headers.get('set-cookie'))[SESSION_COOKIE], csrf: body.csrf };
}

test('登入:密語錯誤 401、累計失敗 429;成功的回應設定 HttpOnly 工作階段 cookie 並發 CSRF token;登出清掉 cookie', async () => {
    const { handle } = await setup();
    const [status0, body0] = await data(await call(handle, 'GET', '/api/session'));
    assert.deepEqual([status0, body0], [200, { authenticated: false, csrf: null, expiresAt: null }]);

    const [wrong, error] = await data(await call(handle, 'POST', '/api/login', { body: { password: 'nope' } }));
    assert.deepEqual([wrong, error], [401, { error: { code: 'UNAUTHORIZED', message: '通關密語不正確', retryAfterMs: 0 } }]);
    for (let i = 0; i < 4; i++) assert.equal((await call(handle, 'POST', '/api/login', { body: { password: 'nope' } })).status, 401);
    const [locked, body] = await data(await call(handle, 'POST', '/api/login', { body: { password: 'nope' } }));
    assert.equal(locked, 429, '一分鐘內失敗 5 次之後暫拒');
    assert.equal(body.error.code, 'RATE_LIMITED');
    assert.ok(Number((await call(handle, 'POST', '/api/login', { body: { password: 'nope' } })).headers.get('retry-after')) >= 1, 'Retry-After 告知還要等多久');

    const other = (await setup()).handle;
    const response = await call(other, 'POST', '/api/login', { body: { password: 'sekret' } });
    const [ok, session] = await data(response);
    assert.equal(ok, 200);
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200$`));
    assert.equal(typeof session.csrf, 'string');
    assert.equal(session.expiresAt > Date.now(), true);
    const who = { token: parseCookies(cookie)[SESSION_COOKIE], csrf: session.csrf };
    assert.deepEqual(await data(await call(other, 'GET', '/api/session', { session: who })), [200, { authenticated: true, csrf: who.csrf, expiresAt: session.expiresAt }]);

    const out = await call(other, 'POST', '/api/logout', { session: who });
    assert.deepEqual([out.status, out.headers.get('set-cookie')], [200, `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`]);
    assert.equal((await data(await call(other, 'GET', '/api/session', { session: who })))[1].authenticated, false, '登出後工作階段失效');
});

test('同源:沒登入的讀取 401;寫入要有 cookie、Origin 與 CSRF token(缺一個都 403);只綁本機時 Host 也必須是本機位址', async () => {
    const { handle, store } = await setup();
    const denied = await call(handle, 'GET', '/api/guilds');
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.code, 'UNAUTHORIZED');
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.match(denied.headers.get('content-security-policy'), /script-src 'self'/, 'CSP 禁止內嵌腳本');
    assert.equal(denied.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(denied.headers.get('x-frame-options'), 'DENY');

    const session = await login(handle);
    const write = options => call(handle, 'PUT', '/api/guilds/800/modules/demo', { body: { enabled: false }, session, ...options });
    assert.equal((await call(handle, 'PUT', '/api/guilds/800/modules/demo', { body: { enabled: false } })).status, 401, '沒有 cookie');
    assert.equal((await write({ csrf: null })).status, 403, '沒有 CSRF token');
    assert.equal((await write({ csrf: 'nope' })).status, 403, 'CSRF token 不符');
    assert.equal((await write({ origin: null })).status, 403, '沒有 Origin');
    assert.equal((await write({ origin: 'https://evil.example' })).status, 403, '別的網站');
    assert.equal((await write({ host: 'evil.example:8787', origin: 'http://evil.example:8787' })).status, 403, 'DNS 重新綁定:Host 不是本機位址');
    assert.equal((await write()).status, 200, '三者齊全');
    assert.equal(moduleEnabled(serverSettings(store, '800'), 'demo'), false, '通過檢查的寫入生效');

    const loginAt = options => call(handle, 'POST', '/api/login', { body: { password: 'sekret' }, ...options });
    assert.equal((await loginAt({ origin: null })).status, 403, '登入也要同源');
    assert.equal((await loginAt({ origin: 'https://evil.example' })).status, 403);
    assert.equal((await loginAt({ host: 'evil.example:8787', origin: 'http://evil.example:8787' })).status, 403);
    // 允許從別的機器連線時:Host 不限,Origin 仍須是主控台自己
    const open = await setup({ remote: true });
    assert.equal((await call(open.handle, 'POST', '/api/login', { body: { password: 'sekret' }, host: 'console.example:8787', origin: 'http://console.example:8787' })).status, 200);
    assert.equal((await call(open.handle, 'POST', '/api/login', { body: { password: 'sekret' }, host: 'console.example:8787', origin: 'https://evil.example' })).status, 403);
});

test('伺服器清單與總覽:bot 加入的伺服器在線上、只在資料裡出現的離線;總覽帶設定、模組開關與近期事件', async () => {
    const { handle, store } = await setup({ guilds: [fakeGuild(), fakeGuild({ id: '801', name: '第二伺服器', memberCount: 7 })] });
    await store.update('guilds/802', 'settings', () => ({ language: 'en' }));
    const session = await login(handle);
    const [, list] = await data(await call(handle, 'GET', '/api/guilds', { session }));
    assert.deepEqual(list.guilds, [
        { id: '800', name: '測試伺服器', memberCount: 42, online: true },
        { id: '801', name: '第二伺服器', memberCount: 7, online: true },
        { id: '802', name: null, memberCount: null, online: false }
    ]);
    const [status, overview] = await data(await call(handle, 'GET', '/api/guilds/802', { session }));
    assert.equal(status, 200);
    assert.equal(overview.guild, null, 'bot 不在這個伺服器裡:照樣能看設定');
    assert.equal(overview.settings.language, 'en');
    assert.equal(overview.version, 1);
    assert.deepEqual(overview.modules.map(module => [module.pluginId, module.title, module.group, module.enabled, module.locked]), [
        ['settings', '伺服器設定', '系統', true, true], ['bare', '空模組', '系統', true, false], ['demo', '示範', '正式功能', true, false]
    ], '依群組順序排列;settings 是必備、不能關');
    assert.deepEqual((await data(await call(handle, 'GET', '/api/guilds/800', { session })))[1].guild.channels.map(channel => channel.name), ['general', '公告', '一起玩', '分類']);
});

test('模組開關:關閉與開啟寫進設定並記事件;settings 不能關;不存在的模組 404;參數不對 400', async () => {
    const { handle, store, events } = await setup();
    const session = await login(handle);
    const toggle = (moduleId, body) => call(handle, 'PUT', `/api/guilds/800/modules/${moduleId}`, { body, session });
    assert.equal((await toggle('demo', { enabled: false })).status, 200);
    assert.equal(moduleEnabled(serverSettings(store, '800'), 'demo'), false);
    assert.equal((await toggle('demo', { enabled: true })).status, 200);
    assert.equal(moduleEnabled(serverSettings(store, '800'), 'demo'), true);
    assert.deepEqual(events.all('800').map(event => [event.kind, event.title, event.actorId]),
        [['module.enabled', '啟用模組:示範', 'console'], ['module.disabled', '停用模組:示範', 'console']]);
    assert.deepEqual(await data(await toggle('settings', { enabled: false })), [400, { error: { code: 'VALIDATION', message: '伺服器設定不能關掉' } }]);
    assert.equal((await toggle('nope', { enabled: false })).status, 404);
    assert.equal((await toggle('demo', { enabled: 'yes' })).status, 400);
});

test('模組頁:規格資料只有純資料;設定與記錄的讀寫經模組的處理函式,版本不符 409 並帶現行版本', async () => {
    const { handle } = await setup();
    const session = await login(handle);
    const [, info] = await data(await call(handle, 'GET', '/api/guilds/800/modules/demo', { session }));
    assert.deepEqual(info, {
        module: {
            pluginId: 'demo', title: '示範', group: '正式功能', description: '測試用的模組', enabled: true, locked: false,
            settings: { fields: [{ key: 'greeting', label: '問候', type: 'text' }] },
            records: { name: '筆記', description: '', fields: [], statuses: ['草稿', '啟用中'], transitions: [{ from: '草稿', to: '啟用中', label: '啟用' }] },
            actions: [{ key: 'ping', label: 'Ping', confirm: null, fields: [] }, { key: 'boom', label: '爆炸', confirm: null, fields: [] }],
            custom: { script: '/features/demo/page.js', tab: '編輯器' }, hasStats: true
        }
    });
    assert.equal((await call(handle, 'GET', '/api/guilds/800/modules/nope', { session })).status, 404);
    const bare = (await data(await call(handle, 'GET', '/api/guilds/800/modules/bare', { session })))[1].module;
    assert.deepEqual([bare.settings, bare.records, bare.actions, bare.hasStats, bare.locked], [null, null, [], false, false]);

    // 設定
    assert.deepEqual(await data(await call(handle, 'GET', '/api/guilds/800/modules/demo/settings', { session })), [200, { values: { greeting: '你好' }, version: 0 }]);
    assert.deepEqual(await data(await call(handle, 'PUT', '/api/guilds/800/modules/demo/settings', { session, body: { values: { greeting: '嗨' } } })), [200, { values: { greeting: '嗨' }, version: 1 }]);
    assert.deepEqual(await data(await call(handle, 'PUT', '/api/guilds/800/modules/demo/settings', { session, body: { values: { greeting: '安' }, version: 0 } })),
        [409, { error: { code: 'CONFLICT', message: '設定剛被別人改過', version: 1 } }], '版本不符:帶回現行版本,頁面據此提供「載入伺服器版本」');
    assert.equal((await call(handle, 'PUT', '/api/guilds/800/modules/demo/settings', { session, body: { values: { greeting: '' } } })).status, 400);
    assert.equal((await call(handle, 'PUT', '/api/guilds/800/modules/demo/settings', { session, body: { values: 'x' } })).status, 400);
    assert.equal((await call(handle, 'GET', '/api/guilds/800/modules/bare/settings', { session })).status, 404);

    // 記錄:新增 → 列表 → 轉移 → 刪除
    const base = '/api/guilds/800/modules/demo/records';
    assert.deepEqual(await data(await call(handle, 'GET', base, { session })), [200, { records: [], more: false }]);
    const [, saved] = await data(await call(handle, 'POST', base, { session, body: { record: { name: '第一筆' } } }));
    assert.deepEqual([saved.record.name, saved.record.status, saved.record.version], ['第一筆', '草稿', 1]);
    const id = saved.record.id;
    assert.equal((await data(await call(handle, 'GET', `${base}?status=草稿`, { session })))[1].records.length, 1);
    // 空的篩選條件(頁面送出空字串)等同沒給
    assert.equal((await data(await call(handle, 'GET', `${base}?status=&q=`, { session })))[1].records.length, 1, 'status= 與 q= 視同沒有篩選');
    assert.equal((await call(handle, 'GET', `${base}?status=沒有這個狀態`, { session })).status, 400);
    assert.equal((await call(handle, 'GET', `${base}?limit=0`, { session })).status, 400);
    const [, moved] = await data(await call(handle, 'POST', `${base}/${id}/transition`, { session, body: { to: '啟用中' } }));
    assert.equal(moved.record.status, '啟用中');
    assert.equal((await call(handle, 'POST', `${base}/${id}/transition`, { session, body: { to: '啟用中' }, })).status, 200, '已在目標狀態:不寫入,但不是錯誤');
    assert.equal((await call(handle, 'POST', `${base}/nope/transition`, { session, body: { to: '啟用中' } })).status, 404);
    assert.equal((await call(handle, 'POST', `${base}/${id}/transition`, { session, body: {} })).status, 400);
    assert.equal((await call(handle, 'DELETE', `${base}/a%2Fb`, { session })).status, 400, '記錄的 id 不合法');
    assert.deepEqual(await data(await call(handle, 'DELETE', `${base}/${id}`, { session })), [200, { removed: true }]);
    assert.equal((await call(handle, 'DELETE', `${base}/${id}`, { session })).status, 404);

    // 動作與統計
    assert.deepEqual(await data(await call(handle, 'POST', '/api/guilds/800/modules/demo/actions/ping', { session, body: {} })), [200, { message: 'pong' }]);
    assert.equal((await call(handle, 'POST', '/api/guilds/800/modules/demo/actions/nope', { session, body: {} })).status, 404);
    assert.deepEqual(await data(await call(handle, 'GET', '/api/guilds/800/modules/demo/stats', { session })), [200, { stats: [{ label: '筆記', value: 1 }] }]);
    assert.deepEqual(await data(await call(handle, 'GET', '/api/guilds/800/modules/bare/stats', { session })), [200, { stats: [] }]);
});

test('不是 fail 造出的錯誤:500、訊息不外流、終端機留下完整堆疊;本文不是 JSON 物件或超過上限 → 400', async () => {
    const { handle, logs } = await setup();
    const session = await login(handle);
    const [status, body] = await data(await call(handle, 'POST', '/api/guilds/800/modules/demo/actions/boom', { session, body: {} }));
    assert.deepEqual([status, body], [500, { error: { code: 'INTERNAL', message: '主控台處理時發生錯誤(詳見終端機日誌)' } }]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /TypeError: 非 fail 造出的錯誤/);
    assert.equal((await call(handle, 'PUT', '/api/guilds/800/modules/demo/settings', { session, body: '[1,2]' })).status, 400);
    assert.equal((await call(handle, 'PUT', '/api/guilds/800/modules/demo/settings', { session, body: '{broken' })).status, 400);
    assert.equal((await call(handle, 'PUT', '/api/guilds/800/modules/demo/settings', { session, body: JSON.stringify({ values: { greeting: 'x'.repeat(270_000) } }) })).status, 400, '超過上限');
    assert.equal((await call(handle, 'POST', '/api/guilds/800/modules/demo/records', { session })).status, 400, '空本文視為 {}:缺少 record');
});

test('事件記錄:依模組、關鍵字、游標分頁;CSV 整份匯出(UTF-8 BOM、引號處理、防公式注入)', async () => {
    const { handle, events } = await setup();
    const session = await login(handle);
    for (const [module, title, detail] of [['demo', '記錄已新增', 'name = 第一筆'], ['demo', '=HYPERLINK("http://evil")', '細節'], ['bare', '標題,含逗號', '他說:"好"'], ['demo', '+SUM(1)', '-5'], ['demo', '一般', '']]) {
        await events.add('800', { module, kind: 'test', title, detail, actorId: 'u1', targetId: 'r1' });
    }
    const [, page] = await data(await call(handle, 'GET', '/api/guilds/800/events?limit=2', { session }));
    assert.deepEqual([page.events.map(event => event.title), page.more], [['一般', '+SUM(1)'], true], '新 → 舊');
    const next = (await data(await call(handle, 'GET', `/api/guilds/800/events?limit=2&before=${page.events.at(-1).id}`, { session })))[1];
    assert.deepEqual(next.events.map(event => event.title), ['標題,含逗號', '=HYPERLINK("http://evil")']);
    assert.deepEqual((await data(await call(handle, 'GET', '/api/guilds/800/events?module=bare', { session })))[1].events.map(event => event.title), ['標題,含逗號']);
    assert.deepEqual((await data(await call(handle, 'GET', '/api/guilds/800/events?q=第一筆', { session })))[1].events.map(event => event.title), ['記錄已新增'], '關鍵字也比對細節');
    assert.equal((await data(await call(handle, 'GET', '/api/guilds/800/events?module=&q=', { session })))[1].events.length, 5, 'module= 與 q= 視同沒有篩選');
    assert.equal((await call(handle, 'GET', '/api/guilds/800/events?limit=500', { session })).status, 400);
    assert.equal((await call(handle, 'GET', '/api/guilds/800/events?before=abc', { session })).status, 400, '游標不是數字');

    const csv = await call(handle, 'GET', '/api/guilds/800/events.csv?module=demo', { session });
    assert.equal(csv.status, 200);
    assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(csv.headers.get('content-disposition'), 'attachment; filename="events.csv"');
    assert.deepEqual([...new Uint8Array(await csv.clone().arrayBuffer()).slice(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM(試算表軟體才會以 UTF-8 開啟;text() 解碼時會吃掉它)');
    const text = await csv.text();
    const lines = text.split('\r\n');
    assert.equal(lines[0], '"#","時間","模組","種類","標題","細節","操作者","對象"', '表頭');
    assert.equal(lines.length, 5, '表頭 + 4 筆 demo 的事件(新 → 舊)');
    assert.equal(lines[2], `"4","${new Date((await events.all('800')).find(event => event.id === 4).at).toISOString()}","demo","test","'+SUM(1)","'-5","u1","r1"`, '以 + 或 - 開頭的內容前面加 \'');
    assert.ok(lines[3].includes(`"'=HYPERLINK(""http://evil"")","細節","u1","r1"`), '以 = 開頭:加 \' 之外,引號加倍');
    assert.equal((await call(handle, 'GET', '/api/guilds/800/events.csv', { session: undefined })).status, 401);
});

test('權限體檢與邀請連結:依已啟用的模組算出需要的權限、機器人缺什麼;邀請連結由平台的能力產生', async () => {
    const missing = fakeGuild({ permissions: ['VIEW_CHANNEL', 'SEND_MESSAGES'] });
    const { handle, platform } = await setup({ guilds: [missing] });
    const session = await login(handle);
    await call(handle, 'PUT', '/api/guilds/800/modules/demo', { session, body: { enabled: false } });
    const [, check] = await data(await call(handle, 'GET', '/api/guilds/800/permissions', { session }));
    assert.deepEqual(check, {
        guild: { id: '800', name: '測試伺服器' }, bot: ['VIEW_CHANNEL', 'SEND_MESSAGES'],
        required: ['VIEW_CHANNEL', 'SEND_MESSAGES', 'READ_MESSAGE_HISTORY', 'EMBED_LINKS'],
        missing: ['READ_MESSAGE_HISTORY', 'EMBED_LINKS'], intents: []
    });
    const [, invite] = await data(await call(handle, 'GET', '/api/invite?modules=welcome,tickets', { session }));
    assert.deepEqual(invite.permissions, ['VIEW_CHANNEL', 'SEND_MESSAGES', 'READ_MESSAGE_HISTORY', 'EMBED_LINKS', 'MANAGE_ROLES', 'CREATE_PRIVATE_THREADS', 'MANAGE_THREADS', 'SEND_MESSAGES_IN_THREADS']);
    assert.match(invite.url, /^https:\/\/discord\.com\/oauth2\/authorize\?client_id=900/);
    assert.deepEqual(platform.invites.at(-1), invite.permissions);
});

test('系統資訊:內核打包來源、運行時間、dry run、儲存統計;沒有核心時插件清單是空的', async () => {
    const { handle } = await setup();
    const session = await login(handle);
    const [, info] = await data(await call(handle, 'GET', '/api/system', { session }));
    assert.equal(info.node, process.version);
    assert.equal(info.dryRun, true);
    assert.equal(info.remote, false);
    assert.ok(info.uptime >= 0);
    assert.deepEqual([info.plugins, info.platforms, info.store.documents, info.sessions], [[], ['discord'], 0, 1]);
});

test('靜態檔案:外殼、腳本與樣式、功能自帶的腳本;其餘路徑與寫入方法 404;路徑不能穿越目錄', async () => {
    const { handle } = await setup();
    const page = await call(handle, 'GET', '/');
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await page.text(), /<script type="module" src="\/app\.js"><\/script>/, '外殼的程式在 .js 檔案裡(沒有內嵌腳本)');
    for (const [file, type] of [['/app.js', 'text/javascript; charset=utf-8'], ['/assets/app.js', 'text/javascript; charset=utf-8'], ['/app.css', 'text/css; charset=utf-8']]) {
        const response = await call(handle, 'GET', file);
        assert.equal(response.status, 200, file);
        assert.equal(response.headers.get('content-type'), type, file);
    }
    const custom = await call(handle, 'GET', '/features/demo/page.js');
    assert.deepEqual([custom.status, await custom.text()], [200, '// 示範模組自帶的頁面腳本\n']);
    for (const [method, file] of [['GET', '/nope'], ['GET', '/assets/secret.txt'], ['GET', '/features/demo/../demo.mjs'], ['GET', '/features/nope/x.js'], ['GET', '/features/demo/server.mjs'], ['GET', '/%E0%A4%A'], ['POST', '/'], ['HEAD', '/api/system']]) {
        assert.equal((await call(handle, method, file)).status, 404, `${method} ${file}`);
    }
    assert.equal((await call(handle, 'GET', '/api/nope')).status, 404);
    assert.equal((await call(handle, 'POST', '/api/system', { body: {} })).status, 404, '方法不對 = 沒有這個路徑');
});

// ── node:http 的橋接與開埠 ────────────────────────────────────
test('node 橋接:node 的 req / res ↔ Request / Response;本文過大回 413', async () => {
    const { handle } = await setup();
    const bridge = createNodeBridge(handle);
    const fakeRes = () => ({ status: 0, headers: {}, body: '', writeHead(status, headers) { this.status = status; this.headers = headers; }, end(chunk) { this.body = chunk ? Buffer.from(chunk).toString() : ''; } });
    const request = (method, url, chunks = [], headers = {}) => Object.assign(Readable.from(chunks), { method, url, headers: { host: HOST, ...headers } });

    const loginRes = fakeRes();
    await bridge(request('POST', '/api/login', [Buffer.from('{"password":"sekret"}')], { origin: ORIGIN }), loginRes);
    assert.equal(loginRes.status, 200);
    assert.match(String(loginRes.headers['set-cookie']), /HttpOnly/);
    assert.equal(JSON.parse(loginRes.body).ok, true);

    const page = fakeRes();
    await bridge(request('GET', '/app.css'), page);
    assert.deepEqual([page.status, page.headers['content-type']], [200, 'text/css; charset=utf-8']);

    const huge = fakeRes();
    await bridge(request('POST', '/api/login', [Buffer.alloc(270_000, 'a')], { origin: ORIGIN }), huge);
    assert.equal(huge.status, 413);

    const broken = fakeRes();
    await bridge(request('POST', '/api/login', [Buffer.from('x'.repeat(10))], { origin: ORIGIN, 'content-type': 'application/json' }), broken);
    assert.equal(broken.status, 400, '本文不是 JSON:交給 handler 判斷,回 400');
});
