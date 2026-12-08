// console-server.test.mjs — 主控台開埠與宿主組裝
// 只綁本機迴圈位址(127.0.0.1)的臨時埠;HTTP 往返只打自己的主控台,沒有任何對外連線,驗證完立刻關閉。
// 本檔不載入零網路守衛:node:http 綁定位址時會呼叫 dns.lookup(即使是 IP 字面值),守衛會把它擋下

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/host/services/store.mjs';
import { createEvents } from '../src/host/services/events.mjs';
import { createConsoleRegistry } from '../src/host/services/console.mjs';
import { createAuth } from '../src/console/auth.mjs';
import { createConsoleHandler } from '../src/console/handler.mjs';
import { startConsole } from '../src/console/server.mjs';
import { bootApp, cleanupApps } from './_app.mjs';
import { fakePlatform } from './_fakes.mjs';

const dirs = [];
const servers = [];

// 主控台的固定埠:每個測試行程一個(避免 port 0 的隨機埠偶爾落在 fetch 的封鎖埠清單裡;
// 31000–40999 不在封鎖清單)。撞埠(別的行程佔用)就換備用埠
const consolePort = offset => String(31000 + ((process.pid + offset) % 9000));

after(async () => {
    for (const server of servers) { try { await server.close(); } catch { /* 已關閉可忽略 */ } }
    await cleanupApps();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('startConsole:只綁本機迴圈、臨時埠、不撐住行程;關閉後釋放;設定不合法明確失敗', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-console-server-'));
    dirs.push(dir);
    const store = createStore({ dir });
    await store.load();
    const events = createEvents({ store });
    const registry = createConsoleRegistry();
    const lines = [];
    const server = await startConsole({ password: 'sekret', store, events, registry, adapters: [], env: { CONSOLE_PORT: consolePort(0) }, log: line => lines.push(line) });
    servers.push(server);
    assert.equal(server.server.listening, true);
    assert.ok(server.port > 0, 'CONSOLE_PORT=0:由系統挑臨時埠');
    assert.equal(server.server.address().address, '127.0.0.1');
    assert.equal(server.remote, false);
    assert.match(lines[0], /主控台已啟動:http:\/\/127\.0\.0\.1:\d+\/\(僅本機/);
    await server.close();
    assert.equal(server.server.listening, false);

    await assert.rejects(startConsole({ password: 'x', store, events, registry, env: { CONSOLE_PORT: 'abc' } }), /CONSOLE_PORT/);
    await assert.rejects(startConsole({ store, events, registry, env: {} }), /通關密語/);
    assert.throws(() => createConsoleHandler({ auth: createAuth({ password: 'x' }) }), /必須提供/);
});

test('經宿主組裝:設了 CONSOLE_PASSWORD 主控台才開;真實的 HTTP 往返(頁面、登入、cookie、讀取、同源);stop 時一併關閉', async () => {
    const app = await bootApp(fakePlatform(), {}, { env: { ...process.env, CONSOLE_PASSWORD: 'sekret', CONSOLE_PORT: consolePort(0) } });
    const base = `http://127.0.0.1:${app.console.port}`;

    const anonymous = await fetch(`${base}/api/session`);
    assert.equal(anonymous.status, 200);
    assert.deepEqual(await anonymous.json(), { authenticated: false, csrf: null, expiresAt: null });

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(await page.text(), /<script type="module" src="\/app\.js"><\/script>/);
    for (const file of ['/app.js', '/ui.js', '/api.js', '/app.css', '/icon.svg']) {
        const asset = await fetch(`${base}${file}`);
        assert.equal(asset.status, 200, file);
    }
    // 功能自帶的頁面腳本來自「內核實際載入功能插件的那個目錄」,不是預設路徑
    fs.mkdirSync(path.join(app.featuresDir, 'demo'));
    fs.writeFileSync(path.join(app.featuresDir, 'demo', 'page.js'), '// 功能自帶的頁面腳本\n');
    const script = await fetch(`${base}/features/demo/page.js`);
    assert.equal(script.status, 200);
    assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(await script.text(), '// 功能自帶的頁面腳本\n');

    const login = await fetch(`${base}/api/login`, {
        method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'sekret' })
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie, /^bot_console=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/);
    const cookie = setCookie.split(';')[0];
    const { csrf } = await login.json();

    const guilds = await fetch(`${base}/api/guilds`, { headers: { Cookie: cookie } });
    assert.deepEqual((await guilds.json()).guilds.map(guild => guild.name), ['測試伺服器']);
    const bare = await fetch(`${base}/api/guilds/800/modules/rules`, {
        method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false })
    });
    assert.equal(bare.status, 403, '沒有 Origin 與 CSRF token 的寫入被拒(瀏覽器以外的呼叫端也一樣)');
    const system = await fetch(`${base}/api/system`, { headers: { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: base } });
    assert.deepEqual((await system.json()).plugins.map(plugin => plugin.id), ['commands', 'transport']);

    await app.stop();
    await assert.rejects(fetch(`${base}/api/session`), '主控台隨 app.stop() 關閉');

    const quiet = await bootApp(fakePlatform(), {}, { env: { ...process.env, CONSOLE_PASSWORD: '' } });
    assert.equal(quiet.console, null, '沒有設通關密語:主控台不開');
});

// 最大的流程:1 個觸發、14 個條件(一路往下,「是」各接一個回覆)、15 個各 1500 字的回覆 = 30 個節點
const bigFlow = () => {
    const nodes = [{ id: 'start', type: 'trigger', next: 'c1' }];
    for (let index = 1; index <= 14; index++) {
        nodes.push({ id: `c${index}`, type: 'condition', mode: 'contains', value: `關鍵字${index}`, trueNext: `r${index}`, falseNext: index < 14 ? `c${index + 1}` : 'r15' });
    }
    for (let index = 1; index <= 15; index++) nodes.push({ id: `r${index}`, type: 'reply', text: '回'.repeat(1500) });
    return { name: 'big-flow', title: '最大的流程', description: '', nodes };
};

test('功能自帶的頁面腳本與大的請求:全部的功能插件一起載入;編輯器與它的模組取得到;最大的流程存得進去,超過上限回 413', async () => {
    const app = await bootApp(fakePlatform(), {}, { realFeatures: true, env: { ...process.env, CONSOLE_PASSWORD: 'sekret', CONSOLE_PORT: consolePort(0) } });
    const base = `http://127.0.0.1:${app.console.port}`;
    for (const file of ['/features/flows/editor.js', '/features/flows/engine.mjs', '/features/flows/editing.mjs']) {
        const script = await fetch(`${base}${file}`);
        assert.equal(script.status, 200, file);
        assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8', file);
        assert.match(await script.text(), file.endsWith('editor.js') ? /export function mount/ : /export function/, file);
    }
    // 只有模組資料夾裡的腳本外流:插件的進入檔(含處理函式)與資料夾以外的路徑都取不到
    for (const file of ['/features/flows/flows.mjs', '/features/flows.mjs', '/features/nope/x.js', '/features/flows/../settings.mjs', '/features/flows/editor.js%00', '/features/settings/settings.mjs']) {
        assert.equal((await fetch(`${base}${file}`)).status, 404, file);
    }

    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'sekret' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const { csrf } = await login.json();
    const headers = { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: base, 'Content-Type': 'application/json' };

    // 中文一個字 3 位元組:最大的流程約 70 KB,超過原本 64 KB 的上限
    const body = JSON.stringify({ record: bigFlow(), version: null });
    assert.ok(Buffer.byteLength(body) > 64 * 1024, `本文 ${Buffer.byteLength(body)} 位元組`);
    const saved = await fetch(`${base}/api/guilds/800/modules/flows/records`, { method: 'POST', headers, body });
    if (saved.status !== 200) assert.fail(`${saved.status}:${await saved.text()}`);
    const { record } = await saved.json();
    assert.deepEqual([record.status, record.nodes.length, record.nodes[29].text.length], ['草稿', 30, 1500]);
    const listed = await fetch(`${base}/api/guilds/800/modules/flows/records`, { headers });
    assert.equal((await listed.json()).records[0].nodes.length, 30, '清單也帶得回來');

    const huge = await fetch(`${base}/api/guilds/800/modules/flows/records`, { method: 'POST', headers, body: JSON.stringify({ record: { name: 'huge', padding: 'x'.repeat(270_000) } }) });
    assert.equal(huge.status, 413, '超過上限:連線直接切斷');
});
