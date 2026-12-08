// feature-helper.test.mjs — 功能插件的共用骨架:多國字串、伺服器設定與管理權限、記錄與狀態轉移,
// 以及 defineFeature 經真實內核的端到端(指令分派、拒絕與錯誤、表單、自動完成、平台動作與回報、主控台規格)
// 全程離線:假 Discord client,資料目錄隔離

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail } from '../src/shared/errors.mjs';
import { COMMON, interpolate, translator } from '../src/shared/messages.mjs';
import {
    ADMIN_MODES, SERVER_DEFAULTS, SERVER_MODULE, canAdmin, moduleEnabled, serverSettings, setModuleEnabled,
    updateServerSettings
} from '../src/shared/server-settings.mjs';
import { createRecords, defineFeature, describeChanges, newId } from '../src/shared/feature.mjs';
import { createStore } from '../src/host/services/store.mjs';
import { bootApp, cleanupApps, repoUrl, settle, topicEntries } from './_app.mjs';
import { fakeInteraction, fakeMessage, fakePlatform } from './_fakes.mjs';

const dirs = [];
after(async () => {
    await cleanupApps();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});
async function tempStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-feature-store-'));
    dirs.push(dir);
    const store = createStore({ dir });
    await store.load();
    return store;
}
const publicOf = doc => Object.fromEntries(Object.entries(doc).filter(([key]) => !['version', 'createdAt', 'updatedAt'].includes(key)));

// ── 多國字串 ─────────────────────────────────────────────────
test('translator:該語言缺字退回繁中,再缺回傳鍵;{名稱} 插值,沒給的參數原樣留著;不認得的語言以繁中處理', () => {
    const table = { 'zh-TW': { hi: '嗨,{名稱}', only_zh: '只有繁中' }, en: { hi: 'Hi, {名稱}' } };
    const zh = translator([table, COMMON], 'zh-TW');
    const en = translator([table, COMMON], 'en');
    assert.equal(zh('hi', { 名稱: '米卡' }), '嗨,米卡');
    assert.equal(en('hi', { 名稱: 'Mika' }), 'Hi, Mika');
    assert.equal(en('only_zh', { 名稱: 'x' }), '只有繁中', '英文缺字 → 退回繁中');
    assert.equal(en('nope', { 名稱: 'x' }), 'nope', '完全找不到 → 回傳鍵本身');
    assert.equal(en('no_permission'), COMMON.en.no_permission, '共用字串排在功能字串之後');
    assert.equal(translator([table], 'xx')('only_zh'), '只有繁中');
    assert.equal(interpolate('{a} 與 {b} 與 {c}', { a: 1, b: null }), '1 與  與 {c}', 'null 當空字串;缺少的參數留著');
});

// ── 伺服器設定與管理權限 ─────────────────────────────────────
test('伺服器設定:沒有設定時是預設值;更新經過驗證、不認識的鍵不留下;版本不符回 CONFLICT;啟用是預設', async () => {
    const store = await tempStore();
    assert.deepEqual(serverSettings(store, '800'), { ...SERVER_DEFAULTS, version: 0, createdAt: null, updatedAt: null });
    assert.equal(moduleEnabled(serverSettings(store, '800'), 'demo'), true, '沒列出 = 啟用');

    const { doc, version } = await updateServerSettings(store, '800', draft => ({ ...draft, language: 'en', extra: '不留下', adminRoles: { demo: ['203', '203'] } }));
    assert.equal(version, 1);
    assert.deepEqual(publicOf(doc), { ...SERVER_DEFAULTS, language: 'en', adminRoles: { demo: ['203'] } }, '不認識的鍵不留下;身分組 id 去重');

    await assert.rejects(updateServerSettings(store, '800', () => ({ ...SERVER_DEFAULTS, language: 'ko' })), { code: 'VALIDATION' });
    await assert.rejects(updateServerSettings(store, '800', () => ({ ...SERVER_DEFAULTS, notifyChannel: 'abc' })), { code: 'VALIDATION' });
    await assert.rejects(updateServerSettings(store, '800', () => ({ ...SERVER_DEFAULTS, adminMode: 'anyone' })), { code: 'VALIDATION' });
    await assert.rejects(updateServerSettings(store, '800', () => ({ ...SERVER_DEFAULTS, modules: { demo: 'yes' } })), { code: 'VALIDATION' });
    await assert.rejects(updateServerSettings(store, '800', () => ({ ...SERVER_DEFAULTS, timezone: 'Mars/Olympus' })), { code: 'VALIDATION' });
    await assert.rejects(updateServerSettings(store, '800', draft => draft, { version: 99 }), { code: 'CONFLICT' }, '版本不符');
    assert.equal(serverSettings(store, '800').language, 'en', '失敗的更新不留痕');
    await assert.rejects(updateServerSettings(store, '999', draft => draft, { create: false }), { code: 'NOT_FOUND' }, '還沒有設定就不能「只更新」');

    await setModuleEnabled(store, '800', 'demo', false);
    assert.equal(moduleEnabled(serverSettings(store, '800'), 'demo'), false);
    await setModuleEnabled(store, '800', 'demo', true);
    assert.equal(moduleEnabled(serverSettings(store, '800'), 'demo'), true, '啟用是預設:文件裡只留被關掉的');
    assert.deepEqual(serverSettings(store, '800').modules, {});
    assert.equal(moduleEnabled(serverSettings(store, '800'), SERVER_MODULE), true, 'settings 自己永遠啟用');
    assert.deepEqual(ADMIN_MODES.map(mode => mode.label), ['管理員', '管理員與志工', '僅擁有者']);
});

test('管理權限:管理員模式 = Administrator 權限或該模組獲授權的身分組;管理員與志工 = 再加志工身分組;僅擁有者 = 只有伺服器擁有者', async () => {
    const store = await tempStore();
    const base = { ...SERVER_DEFAULTS, adminRoles: { demo: ['203'] }, volunteerRoles: ['204'] };
    // 內核訊息的形狀:作者帶權限,meta 帶伺服器擁有者與成員的身分組 id
    const member = ({ id = 'u1', permissions = [], roles = [] } = {}) => ({ author: { id, permissions }, meta: { guildOwnerId: '1', memberRoles: roles } });
    const granted = member({ roles: ['203'] });
    const volunteer = member({ roles: ['204'] });
    const plain = member({ roles: ['205'] });
    const admin = member({ permissions: ['ADMINISTRATOR'] });
    const owner = member({ id: '1', permissions: ['ADMINISTRATOR'] });

    assert.equal(canAdmin(base, 'demo', admin), true);
    assert.equal(canAdmin(base, 'demo', granted), true, '被授予這個模組的身分組');
    assert.equal(canAdmin(base, 'other', granted), false, '別的模組沒有被授予');
    assert.equal(canAdmin(base, 'demo', volunteer), false, '管理員模式:志工不算');
    assert.equal(canAdmin(base, 'demo', { author: volunteer.author, meta: { interaction: { memberRoles: ['203'] } } }), true, '互動的身分組 id 在 meta.interaction.memberRoles');
    assert.equal(canAdmin({ ...base, adminMode: 'admins_volunteers' }, 'demo', volunteer), true, '管理員與志工:志工也算');
    assert.equal(canAdmin({ ...base, adminMode: 'admins_volunteers' }, 'demo', plain), false);

    const own = { ...base, adminMode: 'owner' };
    assert.equal(canAdmin(own, 'demo', owner), true, '擁有者本人(以 meta.guildOwnerId 認得)');
    assert.equal(canAdmin(own, 'demo', admin), false, '僅擁有者:Administrator 權限也不算');
    assert.equal(canAdmin(own, 'demo', granted), false, '僅擁有者:模組的授權也不算');
    assert.equal(canAdmin(base, 'demo', null), false);
});

// ── 記錄 ─────────────────────────────────────────────────────
test('記錄:新增帶初始狀態、更新不動狀態、狀態只能沿轉移走;版本不符回 CONFLICT;驗證的訊息原樣回到呼叫端', async () => {
    const store = await tempStore();
    const calls = [];
    const schema = {
        statuses: ['草稿', '啟用中', '已停用'], initial: '草稿',
        transitions: [{ from: '草稿', to: '啟用中', label: '啟用' }, { from: '啟用中', to: '已停用', label: '停用' }],
        validate: record => { if (!String(record.name ?? '').trim()) throw fail('VALIDATION', '名稱不能是空的'); return { name: record.name.trim() }; },
        onTransition: (record, { from, to }) => { calls.push([from, to]); return { ...record, log: [...(record.log ?? []), to] }; }
    };
    const records = createRecords(store, 'demo', schema);
    assert.deepEqual(records.list('800'), []);
    assert.equal(records.get('800', 'nope'), null);

    const created = await records.save('800', { name: ' 第一筆 ', status: '啟用中' });
    assert.deepEqual([created.created, created.version, publicOf(created.doc)], [true, 1, { id: created.doc.id, name: '第一筆', status: '草稿' }], '新增一律從初始狀態開始');
    assert.match(created.doc.id, /^demo-[0-9a-z]+$/);
    const updated = await records.save('800', { id: created.doc.id, name: '改名字', status: '已停用' });
    assert.deepEqual([updated.created, publicOf(updated.doc)], [false, { id: created.doc.id, name: '改名字', status: '草稿' }], '更新不動狀態');
    assert.equal(updated.doc.createdAt, created.doc.createdAt);
    await assert.rejects(records.save('800', { id: created.doc.id, name: 'x' }, { version: 1 }), { code: 'CONFLICT' });
    await assert.rejects(records.save('800', { name: '   ' }), { code: 'VALIDATION', message: '名稱不能是空的' });
    await assert.rejects(records.save('800', { id: 'a/b', name: 'x' }), { code: 'VALIDATION' });
    await assert.rejects(records.save('800', null), { code: 'VALIDATION' });

    await assert.rejects(records.transition('800', created.doc.id, '已停用'), { code: 'VALIDATION', message: '無法從「草稿」變更為「已停用」' });
    await assert.rejects(records.transition('800', 'nope', '啟用中'), { code: 'NOT_FOUND' });
    const moved = await records.transition('800', created.doc.id, '啟用中', { version: 2 });
    assert.deepEqual([moved.doc.status, moved.doc.log, calls], ['啟用中', ['啟用中'], [['草稿', '啟用中']]], 'onTransition 拿到轉移前後的狀態');
    assert.equal((await records.transition('800', created.doc.id, '啟用中')).changed, false, '已經在目標狀態:不寫入');
    await assert.rejects(records.transition('800', created.doc.id, '已停用', { version: 2 }), { code: 'CONFLICT' });
    assert.deepEqual((await records.transition('800', created.doc.id, '已停用')).doc.log, ['啟用中', '已停用']);

    assert.equal((await records.save('800', { id: 'custom-id', name: '指定 id' })).doc.id, 'custom-id', '新增時可以指定 id');
    assert.equal(records.list('800').length, 2);
    assert.equal(await records.remove('800', 'custom-id'), true);
    assert.equal(await records.remove('800', 'custom-id'), false);
    assert.deepEqual(records.list('800').map(record => record.id), [created.doc.id]);
    assert.match(newId('x'), /^x-[0-9a-z]+$/);
    assert.notEqual(newId('x'), newId('x'), '同一毫秒內也不重複');
});

test('定義寫錯在載入階段就失敗,訊息指出是哪裡', () => {
    const ok = { id: 'demo', title: '示範', group: '測試' };
    assert.equal(defineFeature(ok).id, 'demo');
    assert.equal(defineFeature(ok).ancp, '1.0');
    assert.throws(() => defineFeature({ ...ok, id: 'Demo' }), { code: 'VALIDATION', message: /id/ });
    assert.throws(() => defineFeature({ ...ok, title: '' }), { code: 'VALIDATION', message: /title/ });
    assert.throws(() => defineFeature({ ...ok, commands: [{ name: 'x', description: 'd' }] }), { code: 'VALIDATION', message: /run 或 subs/ });
    assert.throws(() => defineFeature({ ...ok, commands: [{ name: 'X', description: 'd', run() {} }] }), { code: 'VALIDATION', message: /名稱/ });
    assert.throws(() => defineFeature({ ...ok, commands: [{ name: 'x', description: 'd', run() {} }, { name: 'x', description: 'd', run() {} }] }), { code: 'VALIDATION', message: /重複/ });
    assert.throws(() => defineFeature({ ...ok, modals: { 'other:x'() {} } }), { code: 'VALIDATION', message: /modals/ });
    assert.equal(defineFeature({ ...ok, modals: { 'demo:x': { admin: true, run() {} } } }).id, 'demo', '表單可以標成管理員專用');
    assert.throws(() => defineFeature({ ...ok, modals: { 'demo:x': { admin: true } } }), { code: 'VALIDATION', message: /run/ }, '物件寫法要有 run');
    assert.throws(() => defineFeature({ ...ok, modals: { 'demo:x': { admin: 'yes', run() {} } } }), { code: 'VALIDATION', message: /admin/ });
    assert.throws(() => defineFeature({ ...ok, records: { statuses: ['a'], transitions: [{ from: 'a', to: 'zzz' }] } }), { code: 'VALIDATION', message: /transitions/ });
    assert.throws(() => defineFeature({ ...ok, strings: { ko: { hi: 'x' } } }), { code: 'VALIDATION', message: /語言代碼/ });
});

// ── 經真實內核的端到端 ────────────────────────────────────────
// 示範功能:一個公開指令(帶自動完成的選項與七個子指令)、一個管理指令、一張表單、一種記錄、
// 一個訂閱活動的端點(對人類訊息請求兩個平台動作;對自己的按鈕回應)。收到的 entry 與回報記在 globalThis.__feature
const DEMO_FEATURE = `
    import { defineFeature } from '${repoUrl('src/shared/feature.mjs')}';
    import { fail } from '${repoUrl('src/shared/errors.mjs')}';
    const STATUS = { draft: '草稿', active: '啟用中' };
    globalThis.__feature = { seen: [], done: [], failed: [] };
    export default defineFeature({
        id: 'demo',
        title: '示範',
        group: '測試',
        description: '測試用的功能',
        defaults: { greeting: '你好' },
        settingsFields: [{ key: 'greeting', label: '問候', type: 'text' }],
        validateSettings(next) {
            if (typeof next.greeting !== 'string' || next.greeting.length === 0 || next.greeting.length > 20) throw fail('VALIDATION', '問候必須是 1–20 字');
            return { greeting: next.greeting };
        },
        strings: {
            'zh-TW': { hello: '{名稱},{問候}!', latest: '最新一筆:{名稱}' },
            en: { hello: 'Hello, {名稱}!' },
            ja: {}
        },
        records: {
            name: '筆記', initial: STATUS.draft, statuses: [STATUS.draft, STATUS.active],
            transitions: [{ from: STATUS.draft, to: STATUS.active, label: '啟用' }, { from: STATUS.active, to: STATUS.draft, label: '停用' }],
            fields: [{ key: 'name', label: '名稱', type: 'text' }],
            validate(record) {
                if (typeof record.name !== 'string' || !record.name.trim()) throw fail('VALIDATION', '名稱不能是空的');
                return { name: record.name.trim() };
            },
            onTransition: (record, { to }) => ({ ...record, activatedAt: to === STATUS.active ? 'now' : null })
        },
        commands: [{
            name: 'demo', description: '示範指令', visibility: 'public',
            options: [{ name: 'name', description: '名字', required: true, autocomplete: true, complete: async () => ['mika|米卡', 'ren'] }],
            run: (message, ix, f) => f.t(message)('hello', { 名稱: ix.args.name, 問候: f.settings(f.guildOf(message)).greeting }),
            subs: {
                note: { description: '記一筆', options: [{ name: 'name', description: '名稱', required: true, maxLength: 100 }],
                    run: async (message, ix, f) => { await f.records.save(f.guildOf(message), { name: ix.args.name }); return '記好了'; } },
                latest: { description: '最新一筆', run: async (message, ix, f) => {
                    const list = f.records.list(f.guildOf(message));
                    return list.length === 0 ? f.t(message)('nothing') : f.t(message)('latest', { 名稱: list.at(-1).name });
                } },
                activate: { description: '啟用最新一筆(管理)', admin: true, run: async (message, ix, f) => {
                    await f.records.transition(f.guildOf(message), f.records.list(f.guildOf(message)).at(-1).id, STATUS.active);
                    return '已啟用';
                } },
                form: { description: '填表', run: (message, ix, f) => f.act(message, { activity: 'modal', target: ix.id,
                    meta: { title: '填一填', customId: f.customId('form'), fields: [{ customId: 'name', label: '名稱' }] } }) },
                fail: { description: '一定失敗', run: () => { throw new Error('爆了'); } },
                oops: { description: '驗證失敗', run: () => { throw fail('VALIDATION', '名字太長了'); } },
                twice: { description: '回覆後失敗', run: async (message, ix, f) => { f.reply(message, '先回一句'); throw new Error('又爆了'); } }
            }
        },
        { name: 'manage', description: '管理示範', admin: true, run: () => '管理專用' }
    ],
        modals: { 'demo:form': (message, ix) => '收到:' + ix.fields.name },
        actions: { ping: { label: 'Ping', run: () => ({ message: 'pong' }) } },
        stats: (f, { guildId }) => [{ label: '筆記', value: f.records.list(guildId).length }],
        setup(f) {
            f.endpoint({
                deliver: (channelId, topicId, entries) => {
                    for (const entry of entries) {
                        globalThis.__feature.seen.push(entry);
                        const report = { onDone: (result, reply) => globalThis.__feature.done.push({ result, verb: reply.meta.verb, target: reply.target }),
                            onFailed: error => globalThis.__feature.failed.push(error.code) };
                        if (entry.kind === 'activity') {
                            const pressed = f.component(entry);
                            if (pressed?.name === 'echo') f.act(entry, { activity: 'respond', target: pressed.interactionId, meta: { text: '收到 ' + [pressed.name, ...pressed.args, ...pressed.values].join('/') } });
                            continue;
                        }
                        f.act(entry, { activity: 'publish', content: '回聲:' + entry.content, ...report });
                        f.act(entry, { activity: 'roles.set', target: '501', meta: {}, onFailed: report.onFailed });
                    }
                }
            });
        }
    });
`;

const interaction = (app, props) => app.discord.onInteraction(fakeInteraction(props)).then(() => settle(app.kernel));
const replies = platform => platform.interactions.filter(call => call.method !== 'deferUpdate');

test('功能插件(經宿主組裝):指令只以資料宣告、主控台規格登記好;公開指令的回覆是公開的,子指令預設只有執行者看得到', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_FEATURE });
    assert.deepEqual(app.plugins.map(plugin => plugin.id), ['commands', 'transport', 'demo']);
    const [decl, manage] = platform.registered[0].snapshot.global;
    assert.deepEqual([decl.name, decl.visibility, decl.options.map(option => option.name)], ['demo', 'public', ['note', 'latest', 'activate', 'form', 'fail', 'oops', 'twice']]);
    assert.deepEqual(decl.options[0], { type: 'subcommand', name: 'note', description: '記一筆', visibility: 'ephemeral',
        options: [{ name: 'name', description: '名稱', type: 'string', required: true, maxLength: 100 }] }, '宣告只有資料:處理函式不進去');
    assert.equal('complete' in platform.registered[0].snapshot.global.find(item => item.name === 'demo'), false);
    assert.deepEqual([manage.name, manage.visibility, manage.options], ['manage', 'ephemeral', undefined]);
    const spec = app.services.console.get('demo');
    assert.deepEqual([spec.title, spec.group, spec.records.name, spec.records.statuses, Object.keys(spec.actions)], ['示範', '測試', '筆記', ['草稿', '啟用中'], ['ping']]);

    await interaction(app, { kind: 'command', name: 'demo', args: { name: '米卡' }, userId: 'u7' });
    assert.deepEqual(replies(platform), [{ method: 'reply', id: platform.interactions[0].id, content: '米卡,你好!', ephemeral: false }]);
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'latest', channelId: 'c2' });
    assert.deepEqual(replies(platform).at(-1), { method: 'reply', id: platform.interactions.at(-1).id, content: '目前沒有任何資料。', ephemeral: true }, '共用的字串(nothing)');
    await interaction(app, { kind: 'autocomplete', name: 'demo', args: { name: 'mi' }, focused: 'name', channelId: 'c2' });
    assert.deepEqual(platform.interactions.at(-1), { method: 'choices', id: platform.interactions.at(-1).id,
        choices: [{ name: '米卡', value: 'mika' }, { name: 'ren', value: 'ren' }] }, '自動完成:陣列以「值|名稱」成為選項');
    assert.deepEqual(globalThis.__feature.seen, [], '指令話語與自動完成都不歸檔:端點什麼都沒收到');
});

test('管理指令:沒有權限 → 拒絕只有執行者看得到;被授予的身分組、管理員、(其餘模式下的)擁有者可以;僅擁有者模式只認擁有者', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_FEATURE });
    const { store } = app.services;

    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'activate', userId: 'u7', channelId: 'c2' });
    assert.deepEqual(replies(platform), [{ method: 'reply', id: platform.interactions[0].id, content: '你沒有使用這項功能的權限。', ephemeral: true }]);
    await interaction(app, { kind: 'command', name: 'manage', userId: 'u7', channelId: 'c2' });
    assert.equal(replies(platform).at(-1).content, '你沒有使用這項功能的權限。');

    await updateServerSettings(store, '800', draft => ({ ...draft, adminRoles: { demo: ['203'] } }));
    await interaction(app, { kind: 'command', name: 'manage', userId: 'u8', roles: ['203'], channelId: 'c3' });
    assert.deepEqual(replies(platform).at(-1), { method: 'reply', id: platform.interactions.at(-1).id, content: '管理專用', ephemeral: true }, '被授予這個模組的身分組');
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'note', args: { name: '第一筆' }, permissions: ['Administrator'], userId: 'boss', channelId: 'c4' });
    assert.equal(replies(platform).at(-1).content, '記好了');
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'activate', permissions: ['Administrator'], userId: 'boss', channelId: 'c4' });
    assert.equal(replies(platform).at(-1).content, '已啟用');
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'latest', userId: 'u9', channelId: 'c4' });
    assert.equal(replies(platform).at(-1).content, '最新一筆:第一筆');

    await updateServerSettings(store, '800', draft => ({ ...draft, adminMode: 'owner' }));
    await interaction(app, { kind: 'command', name: 'manage', permissions: ['Administrator'], userId: 'boss', channelId: 'c4' });
    assert.equal(replies(platform).at(-1).content, '你沒有使用這項功能的權限。', '僅擁有者:Administrator 也不算');
    await interaction(app, { kind: 'command', name: 'manage', userId: '1', channelId: 'c4' });
    assert.equal(replies(platform).at(-1).content, '管理專用', '擁有者本人');
});

test('語言依伺服器設定:英文伺服器用英文字串,缺字退回繁中;模組停用時的訊息也跟著語言走', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_FEATURE });
    const { store } = app.services;
    await updateServerSettings(store, '800', draft => ({ ...draft, language: 'en' }));
    await interaction(app, { kind: 'command', name: 'demo', args: { name: 'Mika' } });
    assert.deepEqual(replies(platform).at(-1), { method: 'reply', id: platform.interactions.at(-1).id, content: 'Hello, Mika!', ephemeral: false });
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'oops', channelId: 'c2' });
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'latest', channelId: 'c2' });
    assert.equal(replies(platform).at(-1).content, 'There is nothing here yet.', '共用的字串也依語言');

    await setModuleEnabled(store, '800', 'demo', false);
    await interaction(app, { kind: 'command', name: 'demo', args: { name: 'Mika' }, channelId: 'c3' });
    assert.deepEqual(replies(platform).at(-1), { method: 'reply', id: platform.interactions.at(-1).id, content: '示範 is currently disabled.', ephemeral: true });
    await updateServerSettings(store, '800', draft => ({ ...draft, language: 'ja' }));
    await interaction(app, { kind: 'command', name: 'demo', args: { name: 'Mika' }, channelId: 'c3' });
    assert.equal(replies(platform).at(-1).content, '「示範」は現在無効です。', '模組名稱是主控台上的繁中標題');
});

test('處理函式出錯:VALIDATION 的訊息給使用者看;其餘錯誤回一句通用的話;回覆過就不再回第二則', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_FEATURE });
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'oops', channelId: 'c2' });
    assert.equal(replies(platform).at(-1).content, '名字太長了');
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'fail', channelId: 'c2' });
    assert.deepEqual(replies(platform).at(-1), { method: 'reply', id: platform.interactions.at(-1).id, content: '處理時發生錯誤,請稍後再試一次。', ephemeral: true });
    const before = platform.interactions.length;
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'twice', channelId: 'c2' });
    assert.deepEqual(platform.interactions.slice(before).map(call => [call.method, call.content]), [['reply', '先回一句']], '處理函式自己回過了:錯誤只記下來,不再回第二則');
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'no-such', channelId: 'c2' });
    assert.equal(replies(platform).at(-1).content, '沒有這個指令。', '宣告了指令,就得認領它的全部互動');
});

test('表單:指令以 modal 動作跳出表單;送出後由 modals 的處理函式接手', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_FEATURE });
    await interaction(app, { kind: 'command', name: 'demo', subcommand: 'form', channelId: 'c5' });
    assert.deepEqual(platform.interactions, [{ method: 'modal', id: platform.interactions[0].id, spec: { title: '填一填', customId: 'demo:form', fields: [{ customId: 'name', label: '名稱' }] } }]);
    await interaction(app, { kind: 'modal', name: null, customId: 'demo:form', fields: [{ customId: 'name', value: '小明' }], channelId: 'c5' });
    assert.deepEqual(replies(platform).at(-1), { method: 'reply', id: platform.interactions.at(-1).id, content: '收到:小明', ephemeral: true });
});

test('端點包裝:自己的動作請求與平台回報不回到功能手上;動作的結果分派給 onDone / onFailed,失敗另記一筆事件', async () => {
    const platform = fakePlatform({ channelGuilds: { c6: '800' } });
    const app = await bootApp(platform, { demo: DEMO_FEATURE });
    app.discord.onMessageCreate(fakeMessage({ content: '嗨', channelId: 'c6' }));
    await settle(app.kernel);
    const state = globalThis.__feature;
    assert.deepEqual(state.seen.map(entry => entry.content), ['嗨'], '只收到人類訊息:自己的請求與回報都被包裝消化掉');
    assert.deepEqual(state.done.map(({ result, verb }) => [result, verb]), [[{ messageId: '8000000000000001' }, 'publish']], 'publish 成功 → onDone 拿到訊息 id');
    assert.match(state.done[0].target, /^demo-[0-9a-z]+$/, '回報的對象就是請求活動的 id');
    assert.deepEqual(state.failed, ['VALIDATION'], 'roles.set 沒有身分組 → 驗證失敗 → onFailed');
    assert.deepEqual(platform.published.map(item => item.payload.content), ['回聲:嗨']);
    assert.deepEqual(app.services.events.query('800', { module: 'demo' }).events.map(event => [event.kind, event.title]),
        [['action.failed', '動作失敗:roles.set']], '失敗的動作留在伺服器的事件記錄裡');
    assert.deepEqual(topicEntries(app.kernel, 'c6').filter(entry => entry.activity === 'action.failed').map(entry => entry.meta.code), ['VALIDATION'], '平台端點的回報本身是話題裡的一則活動');
});

test('按鈕與下拉:customId 以模組名稱命名空間;別的模組的元件不歸這裡', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_FEATURE });
    await interaction(app, { kind: 'button', customId: 'demo:echo:7', messageId: 'm1', channelId: 'c7' });
    assert.deepEqual(platform.interactions.at(-1), { method: 'followUp', id: platform.interactions.at(-1).id, content: '收到 echo/7', ephemeral: true });
    await interaction(app, { kind: 'select', customId: 'demo:echo', values: ['a', 'b'], messageId: 'm2', channelId: 'c7' });
    assert.equal(platform.interactions.at(-1).content, '收到 echo/a/b', '下拉的選取值接在參數之後');
    const before = platform.interactions.length;
    await interaction(app, { kind: 'button', customId: 'other:echo:7', messageId: 'm3', channelId: 'c7' });
    assert.equal(platform.interactions.length, before + 1, '別的模組的按鈕:只有接入層的確認,沒有回應');
});

test('主控台規格:設定與記錄的讀寫經同一套驗證;版本不符回 CONFLICT;每一次變更都記事件', async () => {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO_FEATURE });
    const spec = app.services.console.get('demo');
    const env = { guildId: '800', actorId: 'console' };
    assert.deepEqual(await spec.settings.get(env), { values: { greeting: '你好' }, version: 0 });
    assert.deepEqual(await spec.settings.set(env, { greeting: '嗨' }), { values: { greeting: '嗨' }, version: 1 });
    await assert.rejects(spec.settings.set(env, { greeting: '安' }, { version: 0 }), { code: 'CONFLICT' }, '主控台送出表單時帶版本:兩位管理員互不覆蓋');
    await assert.rejects(spec.settings.set(env, { greeting: 'x'.repeat(30) }), { code: 'VALIDATION', message: '問候必須是 1–20 字' });
    await interaction(app, { kind: 'command', name: 'demo', args: { name: '米卡' } });
    assert.equal(replies(platform).at(-1).content, '米卡,嗨!', '指令讀到主控台改過的設定');

    assert.deepEqual(await spec.records.list(env), { records: [], more: false });
    const { record } = await spec.records.save(env, { name: ' 第一筆 ' });
    assert.deepEqual([record.name, record.status], ['第一筆', '草稿']);
    await spec.records.save(env, { name: '第二筆' });
    assert.deepEqual((await spec.records.list(env)).records.map(item => item.name), ['第二筆', '第一筆'], '新 → 舊');
    assert.deepEqual(await spec.records.list(env, { status: '草稿', q: '第一', limit: 5 }), { records: [record], more: false }, '依狀態與關鍵字篩選');
    assert.deepEqual((await spec.records.list(env, { limit: 1 })).records.map(item => item.name), ['第二筆'], 'limit 限制一頁幾筆');
    assert.equal((await spec.records.list(env, { limit: 1 })).more, true);
    await assert.rejects(spec.records.transition(env, record.id, '不存在'), { code: 'VALIDATION' });
    const moved = await spec.records.transition(env, record.id, '啟用中');
    assert.deepEqual([moved.record.status, moved.record.activatedAt], ['啟用中', 'now']);
    await assert.rejects(spec.records.remove(env, 'nope'), { code: 'NOT_FOUND' });
    assert.deepEqual(await spec.records.remove(env, record.id), { removed: true });
    assert.deepEqual(await spec.actions.ping.run(env, {}), { message: 'pong' });
    assert.deepEqual(await spec.stats(env), [{ label: '筆記', value: 1 }]);
    assert.deepEqual(app.services.events.query('800', { module: 'demo' }).events.map(event => [event.kind, event.title]),
        [['record.removed', '筆記:第一筆'], ['record.status', '筆記:第一筆 → 啟用中'], ['record.created', '筆記:第二筆'], ['record.created', '筆記:第一筆'], ['settings.updated', '設定已更新']]);
    assert.equal(app.services.events.all('800').find(event => event.kind === 'settings.updated').detail, '變更:問候 你好 → 嗨', '設定變更的事件留下改了什麼');
});

test('設定變更的摘要:只列有變的欄位;開關、清單、空值、長文字的呈現;沒有變更就是空字串;最長 1000 字', () => {
    const fields = [
        { key: 'greeting', label: '問候', type: 'text' }, { key: 'verbose', label: '詳細紀錄', type: 'toggle' }, { key: 'roles', label: '身分組', type: 'roles' },
        { key: 'note', label: '備註', type: 'textarea' }, { key: 'channel', label: '頻道', type: 'channel' }, { key: 'flags', label: '旗標', type: 'text' },
        { key: 'adminRoles', label: '管理權限', type: 'grants' }
    ];
    const before = { greeting: '你好', verbose: false, roles: [], note: '', channel: null, flags: { a: 1 }, adminRoles: {} };
    const after = { greeting: '你好', verbose: true, roles: ['1', '2'], note: 'x'.repeat(40), channel: '102', flags: { a: 2 }, adminRoles: { demo: ['1'], rules: [], tickets: ['2'] } };
    assert.equal(describeChanges(fields, before, after),
        `變更:詳細紀錄 關 → 開、身分組 — → 2 個、備註 — → ${'x'.repeat(30)}…、頻道 — → 102、旗標 {"a":1} → {"a":2}、管理權限 demo(新增 1 個)、tickets(新增 1 個)`);
    assert.equal(describeChanges(fields, after, { ...after }), '', '沒有變更');
    assert.equal(describeChanges(fields, before, { ...before, greeting: '嗨' }), '變更:問候 你好 → 嗨');
    assert.equal(describeChanges(fields, after, { ...after, verbose: false, roles: [] }), '變更:詳細紀錄 開 → 關、身分組 2 個 → —');
    // 清單與對照表換了內容但數量不變:以增減與對象呈現,才看得出改了什麼
    assert.equal(describeChanges(fields, after, { ...after, roles: ['2', '3'], adminRoles: { demo: ['2'], tickets: ['2'], rules: ['9'] } }),
        '變更:身分組 +1 −1、管理權限 demo(+1 −1)、rules(新增 1 個)');
    const many = Array.from({ length: 200 }, (_, index) => ({ key: `f${index}`, label: `欄位${index}`, type: 'text' }));
    const long = describeChanges(many, {}, Object.fromEntries(many.map(field => [field.key, '值'])));
    assert.equal(long.length, 1000);
    assert.ok(long.endsWith('…'), '超過上限時截斷並標示');
});
