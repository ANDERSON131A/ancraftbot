// console-client.test.mjs — 主控台前端的純邏輯:時間與數值的呈現、欄位值的樣子、API 層(以假的 fetch 驅動),
// 以及外殼檔案的靜態規則(沒有內嵌腳本、不以 innerHTML 呈現內容)。不碰瀏覽器

import './_no-net.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
    ADMIN_LABELS, LANGUAGE_LABELS, displayValue, formatTime, formatUptime, fromLocalInput, groupModules, permissionLabel,
    recordTitle, titleField, toLocalInput
} from '../src/console/client/ui.js';
import { ApiError, api, guildPath, modulePath, queryOf } from '../src/console/client/api.js';

const CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'console', 'client');

test('時間的呈現:本地時間、運行時間、datetime-local 的字串', () => {
    const at = new Date(2026, 11, 7, 14, 3, 5).getTime();
    assert.equal(formatTime(at), '2026/12/07 14:03');
    assert.equal(formatTime(at, { seconds: true }), '2026/12/07 14:03:05');
    assert.equal(formatTime(null), '—');
    assert.equal(formatTime('不是時間'), '—');
    assert.equal(formatUptime(45), '1 分');
    assert.equal(formatUptime(27 * 60), '27 分');
    assert.equal(formatUptime(3 * 3600 + 12 * 60), '3 小時 12 分');
    assert.equal(formatUptime(2 * 86400 + 5 * 3600), '2 天 5 小時');
    assert.equal(formatUptime(undefined), '1 分');

    assert.equal(toLocalInput(at), '2026-12-07T14:03');
    assert.equal(toLocalInput(null), '');
    assert.equal(fromLocalInput('2026-12-07T14:03'), new Date(2026, 11, 7, 14, 3).getTime());
    assert.equal(fromLocalInput(''), null);
    assert.equal(fromLocalInput('2026-13-40T99:99'), null);
});

test('欄位值的樣子:身分組與頻道以名稱呈現、開關、下拉的選項名稱、陣列、空值;記錄的標題;模組分組', () => {
    const context = { channels: [{ id: '101', name: 'general', type: 'text' }], roles: [{ id: '203', name: '版主' }, { id: '204', name: '志工' }] };
    assert.equal(displayValue({ type: 'role' }, '203', context), '版主');
    assert.equal(displayValue({ type: 'roles' }, ['203', '999'], context), '版主、999', '查不到名稱的以 id 呈現');
    assert.equal(displayValue({ type: 'channel' }, '101', context), 'general');
    assert.equal(displayValue({ type: 'channel' }, '101'), '101', '沒有伺服器資料時以 id 呈現');
    assert.equal(displayValue({ type: 'toggle' }, true), '開');
    assert.equal(displayValue({ type: 'toggle' }, false), '關');
    assert.equal(displayValue({ type: 'select', choices: [{ value: 'a', label: '選項 A' }] }, 'a'), '選項 A');
    assert.equal(displayValue({ type: 'select', choices: [] }, 'zzz'), 'zzz');
    assert.equal(displayValue({ type: 'text' }, ''), '—');
    assert.equal(displayValue({ type: 'roles' }, [], context), '—');
    assert.equal(displayValue({ type: 'textarea' }, '多行\n文字'), '多行\n文字', '原樣呈現,不轉譯');
    assert.equal(displayValue({ type: 'textarea' }, '<script>alert(1)</script>'), '<script>alert(1)</script>', '內容只是文字');

    const fields = [{ key: 'name', type: 'text' }, { key: 'note', type: 'textarea' }, { key: 'level', type: 'number' }];
    assert.equal(recordTitle({ id: 'x1', name: '新手教學', note: '...' }, fields), '新手教學');
    assert.equal(recordTitle({ id: 'x1', level: 5 }, fields), '5', '沒有文字欄位時以第一個數字欄位呈現');
    assert.equal(recordTitle({ id: 'x1' }, fields), 'x1');

    const groups = groupModules([
        { pluginId: 'rules', group: '正式功能' }, { pluginId: 'settings', group: '系統' },
        { pluginId: 'flows', group: '正式功能' }, { pluginId: 'welcome', group: '社群管理' }
    ]);
    assert.deepEqual(groups.map(group => [group.group, group.modules.map(module => module.pluginId)]),
        [['正式功能', ['rules', 'flows']], ['系統', ['settings']], ['社群管理', ['welcome']]], '沿用伺服器給的順序');
    assert.deepEqual(groupModules([]), []);
    assert.equal(permissionLabel('MANAGE_ROLES'), '管理身分組');
    assert.equal(permissionLabel('SOMETHING_NEW'), 'SOMETHING_NEW');
    assert.deepEqual([LANGUAGE_LABELS['zh-TW'], ADMIN_LABELS.admins_volunteers], ['繁體中文', '管理員與志工']);
});

test('API 層:同源請求帶 CSRF token、錯誤是統一的 ApiError、登入後記下 token、登出後清掉', async () => {
    const calls = [];
    let reply = { status: 200, body: { ok: true, csrf: 'csrf-1' } };
    const guardedFetch = globalThis.fetch;                 // 零網路守衛的 fetch:測試結束後放回去
    globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
        return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
    };
    try {
        assert.equal((await api.get('/api/session')).ok, true, '第一次沒有 token 可帶');
        assert.equal(calls[0].headers['X-CSRF-Token'], undefined);
        await api.post('/api/logout');
        assert.equal(calls[1].headers['X-CSRF-Token'], 'csrf-1', '之後的請求帶上 CSRF token');
        assert.equal(calls[1].headers['Content-Type'], 'application/json');
        assert.equal(calls[1].body, '{}');

        reply = { status: 409, body: { error: { code: 'CONFLICT', message: '剛被別人改過', version: 7 } } };
        await assert.rejects(api.put('/api/guilds/800/modules/demo/settings', { values: {} }), error => {
            assert.ok(error instanceof ApiError);
            assert.deepEqual([error.status, error.code, error.message, error.version], [409, 'CONFLICT', '剛被別人改過', 7]);
            return true;
        });
        reply = { status: 500, body: null };
        await assert.rejects(api.get('/api/system'), { status: 500, code: 'HTTP', message: 'HTTP 500' });
        globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
        await assert.rejects(api.get('/api/system'), { status: 0, code: 'NETWORK' });
    } finally {
        globalThis.fetch = guardedFetch;
    }
    assert.equal(guildPath('800'), '/api/guilds/800');
    assert.equal(modulePath('800', 'rules', '/settings'), '/api/guilds/800/modules/rules/settings');
    assert.equal(api.csvUrl('800', { module: 'demo', q: '關鍵 字', before: '' }), '/api/guilds/800/events.csv?module=demo&q=%E9%97%9C%E9%8D%B5+%E5%AD%97', '空的篩選條件不進網址');
    assert.equal(api.csvUrl('800', { module: '', q: '' }), '/api/guilds/800/events.csv', '沒有篩選條件:網址後面不留問號');
    // 清單的查詢參數同樣去掉空值(表單送出的空字串不該被伺服器當成狀態或關鍵字)
    assert.equal(queryOf({ status: '', q: '', before: undefined, limit: '25' }).toString(), 'limit=25');
    assert.equal(queryOf({ status: '草稿', q: '筆記' }).toString(), 'status=%E8%8D%89%E7%A8%BF&q=%E7%AD%86%E8%A8%98');
});

test('靜態規則的補充:hidden 屬性要壓過元件的 display(否則「載入更多」、登出鈕在該隱藏時看得到);標題欄位的判定', () => {
    const css = fs.readFileSync(path.join(CLIENT, 'app.css'), 'utf8');
    assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
    const fields = [{ key: 'level', type: 'number' }, { key: 'note', type: 'textarea' }, { key: 'role', type: 'role' }];
    assert.equal(titleField(fields), fields[0], '第一個文字類欄位(數字也算)');
    assert.equal(titleField([{ key: 'role', type: 'role' }]), null, '沒有文字類欄位');
    assert.equal(titleField([]), null);
});

test('外殼檔案的規則:沒有內嵌的腳本與樣式、不用 innerHTML、樣式與腳本都是同一個來源的檔案', () => {
    const html = fs.readFileSync(path.join(CLIENT, 'index.html'), 'utf8');
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(html), false, '每個 <script> 都指向檔案');
    assert.equal(/<style/i.test(html), false, '樣式在 .css 檔案裡');
    assert.equal(/\son[a-z]+=/i.test(html), false, '沒有內嵌的事件處理屬性');
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
    for (const file of ['app.js', 'ui.js', 'api.js', 'app.css', 'icon.svg']) assert.ok(fs.existsSync(path.join(CLIENT, file)), file);
    for (const file of ['app.js', 'ui.js', 'api.js']) {
        // 只在瀏覽器裡執行的腳本:Node 匯入不到,至少確認語法正確(括號對不上在這裡現形)
        execFileSync(process.execPath, ['--check', path.join(CLIENT, file)]);
        const source = fs.readFileSync(path.join(CLIENT, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');   // 註解裡提到 innerHTML 不算
        assert.equal(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(source), false, `${file}:內容一律經 textContent`);
        assert.equal(/https?:\/\//.test(source.replace(/\/\/.*$/gm, '')), false, `${file}:不依賴任何外部來源`);
    }
});
