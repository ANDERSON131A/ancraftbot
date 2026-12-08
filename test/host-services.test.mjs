// host-services.test.mjs — 宿主服務:store(狀態儲存)、schedule(計時器)、commands(指令宣告)、
// events(事件記錄)、console(主控台登記),以及資料目錄的單一行程鎖
// 這些是內核沒有、由宿主補上的機制;插件經 ctx.services 取得。全程離線,資料目錄隔離在暫存目錄

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, storeService } from '../src/host/services/store.mjs';
import { createSchedule, scheduleService } from '../src/host/services/schedule.mjs';
import { createCommands } from '../src/host/services/commands.mjs';
import { createEvents } from '../src/host/services/events.mjs';
import { createConsoleRegistry } from '../src/host/services/console.mjs';
import { acquireLock } from '../src/host/lock.mjs';
import { captureLogs } from './_fakes.mjs';

const dirs = [];
const tmpDir = (prefix = 'bot-services-') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
};
after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

// ── store ────────────────────────────────────────────────────
const word = (name, content) => draft => ({ ...draft, name, content });

test('store:建立與更新帶 version(建立 1、每次 +1)與時間戳;讀到的文件凍結,改不動', async () => {
    const store = createStore({ dir: tmpDir() });
    assert.equal(store.read('guilds/1', 'rules'), null, '一開始沒有文件');
    const first = await store.update('guilds/1', 'rules', word('規則', '你好'));
    assert.deepEqual([first.created, first.version, first.doc.version], [true, 1, 1]);
    const second = await store.update('guilds/1', 'rules', draft => ({ ...draft, content: '再改' }));
    assert.equal(second.version, 2);
    assert.equal(second.created, false);
    assert.equal(store.read('guilds/1', 'rules').content, '再改');
    assert.ok(Number.isFinite(second.doc.updatedAt), '時間戳由服務維護');
    assert.throws(() => { store.read('guilds/1', 'rules').content = '偷改'; }, TypeError);
    assert.throws(() => { store.read('guilds/1', 'rules').nested = {}; }, TypeError);
});

test('store:草稿是複本 —— mutate 拋錯即放棄寫入,原文件不動;在草稿上比對版本後拋 CONFLICT 就是樂觀並發', async () => {
    const store = createStore({ dir: tmpDir() });
    await store.update('guilds/1', 'tickets', () => ({ list: [{ id: 'a', status: '待處理', version: 1 }] }));
    const save = (id, expected, status) => draft => {
        const row = draft.list.find(ticket => ticket.id === id);
        if (row.version !== expected) { const error = new Error('已被修改'); error.code = 'CONFLICT'; throw error; }
        row.status = status;
        row.version += 1;
        return draft;
    };
    await store.update('guilds/1', 'tickets', save('a', 1, '處理中'));
    await assert.rejects(store.update('guilds/1', 'tickets', save('a', 1, '已結案')), { code: 'CONFLICT' });
    const doc = store.read('guilds/1', 'tickets');
    assert.deepEqual(doc.list, [{ id: 'a', status: '處理中', version: 2 }], '衝突的寫入沒有生效');
    assert.equal(doc.version, 2, '拋錯的那次不計版本');
});

test('store:mutate 回傳 undefined = 不寫入;回傳非物件明確失敗;create: false 時文件必須已存在', async () => {
    const store = createStore({ dir: tmpDir() });
    const skipped = await store.update('guilds/1', 'rules', () => undefined);
    assert.deepEqual([skipped.changed, skipped.version, store.read('guilds/1', 'rules')], [false, 0, null]);
    await assert.rejects(store.update('guilds/1', 'rules', () => '字串'), { code: 'VALIDATION' });
    await assert.rejects(store.update('guilds/1', 'rules', () => []), { code: 'VALIDATION' });
    await store.update('guilds/1', 'rules', word('規則', 'x'));
    await assert.rejects(store.update('guilds/1', 'other', () => ({}), { create: false }), { code: 'NOT_FOUND' });
});

test('store:同一集合的寫入依先後序列化 —— 併發的讀改寫不會互相蓋掉', async () => {
    const store = createStore({ dir: tmpDir() });
    const bump = () => draft => ({ ...draft, count: (draft.count ?? 0) + 1 });
    await Promise.all(Array.from({ length: 20 }, () => store.update('guilds/1', 'counter', bump())));
    assert.equal(store.read('guilds/1', 'counter').count, 20);
    assert.equal(store.read('guilds/1', 'counter').version, 20);
});

test('store:落盤為人讀得懂的 JSON;重新載入後內容、version 都在', async () => {
    const dir = tmpDir();
    const store = createStore({ dir });
    await store.update('guilds/1', 'rules', word('規則', '第一行\n第二行'));
    const file = path.join(dir, 'guilds', '1', 'rules.json');
    assert.equal(fs.existsSync(file), true);
    assert.match(fs.readFileSync(file, 'utf8'), /"content": "第一行\\n第二行"/);
    const reopened = createStore({ dir });
    await reopened.load();
    assert.deepEqual(reopened.read('guilds/1', 'rules'), store.read('guilds/1', 'rules'));
    assert.deepEqual(reopened.collections(), ['guilds/1']);
    await reopened.update('guilds/1', 'rules', draft => ({ ...draft, content: '重開之後' }));
    assert.equal(reopened.read('guilds/1', 'rules').version, 2, '版本接續');
});

test('store:lazy 更新只改記憶體,flush 才落盤;flush 之後磁碟與記憶體一致', async () => {
    const dir = tmpDir();
    const store = createStore({ dir, flushDelayMs: 60_000 });
    await store.update('guilds/1', 'levels', () => ({ xp: 1 }), { lazy: true });
    await store.update('guilds/1', 'levels', draft => ({ ...draft, xp: draft.xp + 1 }), { lazy: true });
    assert.equal(fs.existsSync(path.join(dir, 'guilds', '1', 'levels.json')), false, '延遲期間磁碟上還沒有');
    assert.equal(store.read('guilds/1', 'levels').xp, 2, '讀得到最新的記憶體內容');
    assert.equal(store.stats().dirty, 1);
    assert.deepEqual(await store.flush(), { flushed: 1, failed: 0 });
    assert.equal(store.stats().dirty, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'guilds', '1', 'levels.json'), 'utf8')).xp, 2);
    // 寫穿的更新會取消同一份文件排程中的延遲落盤
    await store.update('guilds/1', 'levels', draft => ({ ...draft, xp: 9 }), { lazy: true });
    await store.update('guilds/1', 'levels', draft => ({ ...draft, xp: 10 }));
    assert.equal(store.stats().dirty, 0);
});

test('store:ids、collections、remove;settle 等待該集合排隊中的寫入', async () => {
    const dir = tmpDir();
    const store = createStore({ dir });
    await store.update('guilds/1', 'rules', () => ({}));
    await store.update('guilds/1', 'tickets', () => ({}));
    await store.update('guilds/2', 'rules', () => ({}));
    await store.update('guilds/1/archive', 'rules', () => ({}));          // 更深一層的集合
    assert.deepEqual(store.ids('guilds/1'), ['rules', 'tickets'], 'ids 只列該集合自己的文件');
    assert.deepEqual(store.collections(), ['guilds/1', 'guilds/1/archive', 'guilds/2']);
    assert.equal(await store.remove('guilds/1', 'rules'), true);
    assert.equal(await store.remove('guilds/1', 'rules'), false, '已經不存在');
    assert.equal(fs.existsSync(path.join(dir, 'guilds', '1', 'rules.json')), false);
    void store.update('guilds/1', 'tickets', draft => ({ ...draft, done: true }));
    await store.settle('guilds/1');
    assert.equal(store.read('guilds/1', 'tickets').done, true);
});

test('store:集合與 id 不得夾帶路徑(檔名被限制在根目錄之下)', async () => {
    const store = createStore({ dir: tmpDir() });
    assert.throws(() => store.read('../escape', 'x'), { code: 'VALIDATION' });
    assert.throws(() => store.read('guilds/1', '../../x'), { code: 'VALIDATION' });
    assert.throws(() => store.read('guilds/1', 'a\\b'), { code: 'VALIDATION' });
    assert.throws(() => store.update('guilds/1', '', () => ({})), { code: 'VALIDATION' });
    assert.throws(() => store.update('guilds/1', 'x', null), { code: 'VALIDATION' });
});

test('store:內容損壞的檔案隔離為 .corrupt-<時間> 並視為不存在,其他文件照常載入', async () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'guilds', '1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'guilds', '1', 'bad.json'), '{ 不是 JSON');
    fs.writeFileSync(path.join(dir, 'guilds', '1', 'array.json'), '[1,2]');
    fs.writeFileSync(path.join(dir, 'guilds', '1', 'good.json'), JSON.stringify({ ok: true, version: 3 }));
    const lines = [];
    const store = createStore({ dir, log: line => lines.push(line), now: () => 12345 });
    await store.load();
    assert.deepEqual(store.ids('guilds/1'), ['good']);
    assert.equal(store.read('guilds/1', 'good').version, 3);
    assert.equal(lines.length, 2, '兩份壞文件各記一行');
    assert.ok(fs.existsSync(path.join(dir, 'guilds', '1', 'bad.json.corrupt-12345')), '原檔保留給人檢查,不被覆蓋');
    assert.equal(fs.existsSync(path.join(dir, 'guilds', '1', 'bad.json')), false);
});

test('store:claim 冪等 —— 同一個鍵在時效內只成立一次,過期後再成立', () => {
    let clock = 1000;
    const store = createStore({ dir: tmpDir(), now: () => clock });
    assert.equal(store.claim('ix:1', 500), true);
    assert.equal(store.claim('ix:1', 500), false, '時效內重送');
    clock += 501;
    assert.equal(store.claim('ix:1', 500), true, '過期後重新成立');
});

test('storeService:start 載入、dispose 寫回延遲落盤的文件', async () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'guilds', '1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'guilds', '1', 'rules.json'), JSON.stringify({ content: '舊資料', version: 4 }));
    const service = storeService({ dir, flushDelayMs: 60_000 });
    await service.start();
    assert.equal(service.instance.read('guilds/1', 'rules').content, '舊資料');
    await service.instance.update('guilds/1', 'levels', () => ({ xp: 7 }), { lazy: true });
    await service.dispose();
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'guilds', '1', 'levels.json'), 'utf8')).xp, 7);
});

// ── schedule ─────────────────────────────────────────────────
// 手動時鐘:setTimer 排進佇列,tick 推進時間並執行到期的回呼
function manualClock() {
    let clock = 10_000;
    let seq = 0;
    const timers = new Map();
    return {
        get now() { return clock; },
        options: {
            now: () => clock,
            setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: clock + ms }); return id; },
            clearTimer: id => timers.delete(id)
        },
        async tick(ms) {
            clock += ms;
            const due = [...timers].filter(([, timer]) => timer.at <= clock);
            for (const [id, timer] of due) { timers.delete(id); timer.fn(); }
            await new Promise(resolve => setImmediate(resolve));
        },
        pending: () => timers.size
    };
}

test('schedule:at 在指定時間呼叫一次(時間已過就立即);every 每次做完才排下一次;cancel、同鍵取代', async () => {
    const clock = manualClock();
    const schedule = createSchedule(clock.options);
    const calls = [];
    schedule.at(clock.now + 500, 'a:once', () => calls.push('once'));
    schedule.at(clock.now - 100, 'a:past', () => calls.push('past'));
    schedule.every(200, 'b:tick', () => calls.push('tick'));
    assert.equal(schedule.list().length, 3);
    await clock.tick(0);
    assert.deepEqual(calls, ['past'], '已過的時間立即執行');
    await clock.tick(200);
    assert.deepEqual(calls, ['past', 'tick']);
    await clock.tick(200);
    assert.deepEqual(calls, ['past', 'tick', 'tick']);
    await clock.tick(100);
    assert.deepEqual(calls, ['past', 'tick', 'tick', 'once']);
    assert.equal(schedule.list().map(job => job.key).join(), 'b:tick', '單次的執行後就消失,週期的還在');
    schedule.every(1000, 'b:tick', () => calls.push('slow'));
    assert.equal(schedule.list().length, 1, '同鍵取代,不會疊加');
    assert.equal(schedule.cancel('b:tick'), true);
    assert.equal(schedule.cancel('b:tick'), false);
    assert.equal(schedule.list().length, 0);
    await clock.tick(5000);
    assert.equal(calls.length, 4, '取消後不再呼叫');
});

test('schedule:工作拋錯只記錄,不影響其他工作;stop 清掉全部;參數不合法明確失敗', async () => {
    const clock = manualClock();
    const lines = [];
    const schedule = createSchedule({ ...clock.options, log: line => lines.push(line) });
    const calls = [];
    schedule.at(clock.now, 'x:bad', () => { throw new Error('壞掉了'); });
    schedule.at(clock.now, 'x:good', () => calls.push('good'));
    const linesSeen = await captureLogs(async () => clock.tick(0));
    assert.deepEqual(linesSeen, []);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /工作 x:bad 執行失敗:壞掉了/);
    assert.deepEqual(calls, ['good']);
    schedule.every(100, 'y:z', () => {});
    schedule.stop();
    assert.equal(clock.pending(), 0);
    assert.throws(() => schedule.at(NaN, 'k', () => {}), { code: 'VALIDATION' });
    assert.throws(() => schedule.every(0, 'k', () => {}), { code: 'VALIDATION' });
    assert.throws(() => schedule.at(1, 'k', null), { code: 'VALIDATION' });
});

// ── commands ─────────────────────────────────────────────────
const decl = (name, extra = {}) => ({ name, description: `指令 ${name}`, ...extra });

test('commands:宣告是平台無關的資料 —— 形狀不合法、名稱重複、與全域同名都明確失敗', () => {
    const commands = createCommands();
    assert.equal(commands.declare('rules', null, [decl('rules', { visibility: 'public' })]), 1);
    assert.equal(commands.declare('custom', '111', [decl('規則')]), 1, '中文名稱合法');
    assert.throws(() => commands.declare('a', null, [decl('Rules')]), { code: 'VALIDATION', message: /名稱不合法/ }, '有大小的文字必須是小寫');
    assert.throws(() => commands.declare('a', null, [decl('x', { description: '' })]), { code: 'VALIDATION' });
    assert.throws(() => commands.declare('a', null, [decl('x', { visibility: 'loud' })]), { code: 'VALIDATION' });
    assert.throws(() => commands.declare('a', null, [decl('x', { options: [{ type: 'nope', name: 'o', description: 'd' }] })]), { code: 'VALIDATION' });
    assert.throws(() => commands.declare('a', null, [decl('x', { options: [{ type: 'string', name: 'o', description: 'd' }, { type: 'integer', name: 'o', description: 'd' }] })]), { code: 'VALIDATION', message: /重複/ });
    assert.throws(() => commands.declare('a', null, [decl('x'), decl('x')]), { code: 'VALIDATION' });
    assert.throws(() => commands.declare('a', null, [decl('rules')]), { code: 'CONFLICT' }, '與別支插件的全域指令同名');
    assert.throws(() => commands.declare('a', '222', [decl('rules')]), { code: 'CONFLICT' }, '伺服器專屬的不得與全域同名');
    assert.throws(() => commands.declare('a', 'not-an-id', [decl('y')]), { code: 'VALIDATION' });
    assert.deepEqual(commands.list().map(d => d.name), ['rules'], '失敗的宣告不留痕跡');
});

test('commands:list 合併全域與該伺服器專屬(全域在前);find 依名稱;onChange 通知;unregisterPlugin 清掉整支插件', () => {
    const commands = createCommands();
    const changes = [];
    const off = commands.onChange(change => changes.push(change));
    commands.declare('rules', null, [decl('rules')]);
    commands.declare('tickets', null, [decl('ticket')]);
    commands.declare('custom', '111', [decl('規則')]);
    commands.declare('custom', '222', [decl('公告')]);
    assert.deepEqual(changes, [
        { scope: null, pluginId: 'rules' }, { scope: null, pluginId: 'tickets' },
        { scope: '111', pluginId: 'custom' }, { scope: '222', pluginId: 'custom' }
    ]);
    assert.deepEqual(commands.list().map(d => [d.name, d.scope]), [['rules', null], ['ticket', null]]);
    assert.deepEqual(commands.list('111').map(d => d.name), ['rules', 'ticket', '規則'], '某範圍看得到的 = 全域 + 專屬');
    assert.deepEqual(commands.owned('111').map(d => d.name), ['規則'], 'owned 只看登記在該範圍的');
    assert.equal(commands.find('111', '規則').scope, '111');
    assert.equal(commands.find('222', '規則'), null);
    assert.equal(commands.find(null, 'rules').visibility, undefined, '沒有指定可見性:預設值由接入層補');
    assert.deepEqual(commands.guildScopes(), ['111', '222']);
    assert.equal(commands.unregisterPlugin('custom'), true);
    assert.deepEqual(commands.guildScopes(), []);
    assert.equal(commands.unregisterPlugin('custom'), false);
    assert.equal(commands.undeclare('rules', null), true);
    off();
    assert.equal(commands.list().length, 1);
});

// ── events ───────────────────────────────────────────────────
test('events:記錄帶流水號與時間;查詢新 → 舊,可依模組、關鍵字、游標篩選;超過上限只留最近的', async () => {
    let clock = 1000;
    const store = createStore({ dir: tmpDir() });
    const events = createEvents({ store, limit: 5, now: () => clock });
    await events.add('111', { module: 'rules', kind: '設定變更', title: '更新規則', actorId: 'u1' });
    await events.add('111', { module: 'tickets', kind: '管理操作', title: '工單 #3 已結案', detail: '處理完畢' });
    await events.add('111', { module: 'moderation', kind: '審核命中', title: '可疑連結', targetId: 'm9' });
    const first = await events.query('111');
    assert.deepEqual(first.events.map(e => [e.id, e.module]), [[3, 'moderation'], [2, 'tickets'], [1, 'rules']]);
    assert.equal(first.more, false);
    assert.deepEqual((await events.query('111', { module: 'tickets' })).events.map(e => e.title), ['工單 #3 已結案']);
    assert.deepEqual((await events.query('111', { q: '處理' })).events.map(e => e.id), [2], '關鍵字比對標題與細節');
    assert.deepEqual((await events.query('111', { before: 3 })).events.map(e => e.id), [2, 1]);
    const paged = await events.query('111', { limit: 2 });
    assert.deepEqual([paged.events.length, paged.more], [2, true]);
    for (let i = 0; i < 4; i++) await events.add('111', { module: 'x', kind: '系統事件', title: `多出來 ${i}` });
    assert.deepEqual((await events.query('111', { limit: 100 })).events.map(e => e.id), [7, 6, 5, 4, 3], '只保留最近 5 則');
    assert.deepEqual((await events.query('222')).events, [], '別的伺服器看不到');
    await assert.rejects(events.add('abc', { module: 'x', kind: 'k', title: 't' }), { code: 'VALIDATION' });
    await assert.rejects(events.add('111', { module: 'x', kind: 'k', title: '' }), { code: 'VALIDATION' });
    assert.throws(() => events.query('111', { before: 0 }), { code: 'VALIDATION' }, '查詢是同步的:游標不合法當場拋錯');
});

// ── console 登記 ─────────────────────────────────────────────
test('console 登記:登記、取代、清單依指定的群組順序與標題排序、變動通知、註銷', () => {
    const registry = createConsoleRegistry();
    const changes = [];
    registry.onChange(change => changes.push(change.pluginId));
    registry.module('tickets', { title: '客服工單', group: '社群管理', settings: { fields: [] } });
    registry.module('welcome', { title: '新手引導', group: '社群管理', records: { statuses: [] } });
    registry.module('settings', { title: '伺服器設定', group: '系統設定' });
    registry.module('other', { title: '別的', group: '未分類' });
    assert.deepEqual(registry.list({ groups: ['社群管理', '系統設定'] }).map(m => [m.group, m.pluginId, m.hasSettings, m.hasRecords]), [
        ['社群管理', 'tickets', true, false], ['社群管理', 'welcome', false, true],
        ['系統設定', 'settings', false, false], ['未分類', 'other', false, false]
    ], '群組依指定順序、不在表上的排最後;同群組依標題');
    assert.equal(registry.get('tickets').title, '客服工單');
    registry.module('tickets', { title: '工單', group: '社群管理' });
    assert.equal(registry.list().length, 4, '同一個插件重複登記即取代');
    assert.equal(registry.get('tickets').title, '工單');
    assert.throws(() => registry.module('', { title: 'x' }), /插件 id/);
    assert.equal(registry.unregister('tickets'), true);
    assert.equal(registry.unregister('tickets'), false);
    assert.deepEqual(changes, ['tickets', 'welcome', 'settings', 'other', 'tickets', 'tickets']);
});

// ── 單一行程鎖 ───────────────────────────────────────────────
test('資料目錄的鎖:第一個行程取得,第二個明白失敗(LOCKED);持有者已不在則接管;釋放只動自己的鎖', async () => {
    const dir = tmpDir('bot-lock-');
    const release = await acquireLock(dir, { pid: 111, isAlive: pid => pid !== 999 });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'bot.lock'), 'utf8')).pid, 111);
    await assert.rejects(acquireLock(dir, { pid: 222, isAlive: pid => pid !== 999 }), { code: 'LOCKED', pid: 111 });
    const takeover = await acquireLock(dir, { pid: 222, isAlive: () => false });     // 持有者已不在
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'bot.lock'), 'utf8')).pid, 222);
    await release();                                   // 鎖已被接管:不動它
    assert.equal(fs.existsSync(path.join(dir, 'bot.lock')), true);
    await takeover();
    assert.equal(fs.existsSync(path.join(dir, 'bot.lock')), false);
    // 內容無法辨識的殘留檔視為沒有持有者
    fs.writeFileSync(path.join(dir, 'bot.lock'), '不是 JSON');
    const release2 = await acquireLock(dir, { pid: 333, isAlive: () => true });
    await release2();
});
