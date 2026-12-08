// console-data-route.test.mjs — 主控台的模組資料路由(GET /modules/<id>/data,趨勢圖用):
// 有 data 鉤子的功能回每日計數;沒有的回 404;功能自帶的腳本(趨勢圖)取得到。
// 本檔不載入零網路守衛(與 console-server.test.mjs 同一個例外):HTTP 只打自己的主控台(127.0.0.1)。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { bootApp, cleanupApps, settle } from './_app.mjs';
import { fakeMessage, fakePlatform } from './_fakes.mjs';

after(cleanupApps);

// 主控台的固定埠:每個測試行程一個(避免 port 0 的隨機埠偶爾落在 fetch 的封鎖埠清單裡;
// 31000–40999 不在封鎖清單)。撞埠(別的行程佔用)就換備用埠
const consolePort = offset => String(31000 + ((process.pid + offset) % 9000));


test('模組資料路由:analytics 的每日計數、沒有提供資料的功能 404、趨勢圖腳本取得到', async () => {
    const app = await bootApp(fakePlatform({ channelGuilds: { c1: '800' } }), {}, { realFeatures: true, env: { ...process.env, CONSOLE_PASSWORD: 'sekret', CONSOLE_PORT: consolePort(0) } });
    const base = `http://127.0.0.1:${app.console.port}`;
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'sekret' }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const { csrf } = await login.json();
    const headers = { Cookie: cookie, 'X-CSRF-Token': csrf, Origin: base };

    await app.discord.onMessageCreate(fakeMessage({ content: '嗨', authorId: '9001', channelId: 'c1' }));
    await settle(app.kernel);

    const data = await fetch(`${base}/api/guilds/800/modules/analytics/data`, { headers });
    assert.equal(data.status, 200);
    const { data: payload } = await data.json();
    assert.equal(payload.timezone, 'Asia/Taipei', '沒有設定文件:用內核預設時區');
    assert.equal(payload.days.length, 1);
    assert.deepEqual(payload.days[0], { date: payload.days[0].date, messages: 1, joins: 0, leaves: 0, active: 1 });
    assert.match(payload.days[0].date, /^\d{4}-\d{2}-\d{2}$/);

    const noData = await fetch(`${base}/api/guilds/800/modules/flows/data`, { headers });
    assert.equal(noData.status, 404, '沒有提供資料的功能:404');

    const chart = await fetch(`${base}/features/analytics/chart.js`);
    assert.equal(chart.status, 200);
    assert.equal(chart.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(await chart.text(), /export async function mount/);
});
