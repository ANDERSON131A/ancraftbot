// settings-feature.test.mjs — 伺服器設定插件(真的 src/features/settings.mjs 經宿主組裝):
// 主控台的設定頁(含管理權限的對照表)、/config 指令(查看、調整、開關功能)、以選單授予管理權限、測試通知
// 全程離線:假 Discord client,資料目錄隔離。另放一支測試用的功能(demo)當「被授予、被開關」的對象

import './_no-net.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { serverSettings } from '../src/shared/server-settings.mjs';
import { bootApp, cleanupApps, repoUrl, settle, sleep } from './_app.mjs';
import { fakeInteraction, fakePlatform } from './_fakes.mjs';

after(cleanupApps);

// 測試用的功能:公開指令的回覆依伺服器語言、一個管理指令(被授予的對象)
const DEMO = `
    import { defineFeature } from '${repoUrl('src/shared/feature.mjs')}';
    export default defineFeature({
        id: 'demo', title: '示範功能', group: '正式功能', description: '測試用的功能',
        strings: { 'zh-TW': { hello: '你好' }, en: { hello: 'Hello' }, ja: { hello: 'こんにちは' } },
        commands: [
            { name: 'hello', description: '打招呼', run: (message, ix, f) => f.t(message)('hello') },
            { name: 'manage', description: '管理指令', admin: true, run: () => '管理專用' }
        ]
    });
`;

const ADMIN = { userId: 'admin', permissions: ['ADMINISTRATOR'] };
const MEMBER = { userId: 'mika', roles: ['203'] };            // 有「版主」身分組的一般成員
const OUTSIDER = { userId: 'ren', roles: [] };
const OWNER = { userId: '1', roles: [] };

async function start() {
    const platform = fakePlatform();
    const app = await bootApp(platform, { demo: DEMO }, { realFeatures: ['settings'] });
    // 送進一則互動,等管線靜止;回傳平台對互動的呼叫中,最後一則有內容的回覆
    const send = async props => {
        await app.discord.onInteraction(fakeInteraction(props));
        await settle(app.kernel);
        return platform.interactions.filter(call => call.method !== 'deferUpdate').at(-1) ?? null;
    };
    const config = (props, who) => send({ name: 'config', ...who, ...props });
    const pick = (customId, values, who) => send({ kind: 'select', customId, values, messageId: 'm-1', ...who });
    return { app, platform, send, config, pick, settings: () => serverSettings(app.services.store, '800') };
}

test('插件載入:必備模組、主控台的設定頁規格、/config 的六個子指令已宣告', async () => {
    const { app, platform } = await start();
    assert.ok(app.kernel.plugins.list().some(plugin => plugin.id === 'settings'), 'settings 是核心載入的插件之一');
    const spec = app.services.console.get('settings');
    assert.deepEqual([spec.title, spec.group, spec.settings.fields.map(field => [field.key, field.type])], [
        '伺服器設定', '系統',
        [['language', 'select'], ['timezone', 'select'], ['notifyChannel', 'channel'], ['adminMode', 'select'], ['volunteerRoles', 'roles'], ['adminRoles', 'grants']]
    ]);
    assert.deepEqual(spec.settings.fields.at(-1).skip, ['settings'], '管理權限的對照表不列 settings 自己');
    assert.equal(spec.settings.fields[0].choices.length, 3);
    assert.equal(spec.settings.fields[1].choices.length, 25, '時區的選項剛好是平台上限');
    // 模組清單依群組順序排列:「正式功能」在「系統」之前
    assert.deepEqual(app.services.console.list().map(module => [module.pluginId, module.title]), [['demo', '示範功能'], ['settings', '伺服器設定']]);

    const config = platform.registered.at(-1).snapshot.global.find(command => command.name === 'config');
    assert.deepEqual(config.options.map(option => option.name), ['show', 'set', 'module', 'volunteers', 'grant', 'test']);
    assert.equal(config.visibility, 'ephemeral', '/config 的回覆預設只有執行者看得到');
    assert.deepEqual(config.options.find(option => option.name === 'set').options.map(option => [option.name, option.type ?? 'string']),
        [['language', 'string'], ['timezone', 'string'], ['notify_channel', 'channel'], ['admin_mode', 'string']]);
});

test('/config show:管理員看得到目前的設定;不是管理員就被拒絕(只有執行者看得到)', async () => {
    const { config } = await start();
    const shown = await config({ subcommand: 'show' }, ADMIN);
    assert.equal(shown.method, 'reply');
    assert.equal(shown.ephemeral, true);
    assert.deepEqual(shown.content.split('\n'), [
        '**伺服器設定**', '語言:繁體中文', '時區:Asia/Taipei', '管理模式:管理員', '志工身分組:未設定', '管理通知頻道:未設定',
        '功能:全部啟用(共 1 個)', '管理權限:', '- 示範功能:僅管理員'
    ]);
    for (const who of [MEMBER, OUTSIDER]) {
        const denied = await config({ subcommand: 'show' }, who);
        assert.deepEqual([denied.method, denied.content, denied.ephemeral], ['reply', '你沒有使用這項功能的權限。', true]);
    }
    // 沒有管理員權限的伺服器擁有者也可以
    assert.equal((await config({ subcommand: 'show' }, OWNER)).content.split('\n')[1], '語言:繁體中文');
});

test('/config set:只改指定的項目;驗證失敗的訊息給使用者看;設定後其他功能的回覆跟著換語言;事件留下改了什麼', async () => {
    const { app, config, send, settings } = await start();
    assert.equal((await config({ subcommand: 'set' }, ADMIN)).content, '請至少指定一個要調整的項目。');

    const done = await config({ subcommand: 'set', args: { language: 'en', timezone: 'Asia/Tokyo', notify_channel: '102', admin_mode: 'admins_volunteers' } }, ADMIN);
    assert.equal(done.content, '已更新:語言、時區、管理通知頻道、管理模式');
    const saved = settings();
    assert.deepEqual([saved.language, saved.timezone, saved.notifyChannel, saved.adminMode, saved.version], ['en', 'Asia/Tokyo', '102', 'admins_volunteers', 1]);
    assert.equal((await send({ name: 'hello', ...MEMBER })).content, 'Hello', '示範功能的回覆依新的語言');
    const event = app.services.events.all('800').find(item => item.kind === 'settings.updated');
    assert.deepEqual([event.module, event.actorId, event.detail], ['settings', 'admin',
        '變更:語言 zh-TW → en、時區 Asia/Taipei → Asia/Tokyo、管理通知頻道 — → 102、管理模式 admins → admins_volunteers']);

    // 不合法的值:平台的選項擋在前面,這裡模擬直接送進來的情形
    assert.equal((await config({ subcommand: 'set', args: { language: 'xx' } }, ADMIN)).content, '語言只能是 zh-TW / en / ja');
    assert.equal((await send({ name: 'hello', ...MEMBER })).content, 'Hello', '驗證失敗不寫入');
    assert.equal((await config({ subcommand: 'set', args: { language: 'zh-TW' } }, MEMBER)).content, "You don't have permission to use this.", '不是管理員:不能改(回覆跟著伺服器的語言)');
});

test('/config module:開關功能、名稱自動完成;不認識的功能回一句說明', async () => {
    const { app, config, send } = await start();
    const choices = await send({ kind: 'autocomplete', name: 'config', subcommand: 'module', args: { module: '範' }, focused: 'module', ...ADMIN });
    assert.deepEqual(choices.choices, [{ name: '示範功能', value: 'demo' }], '自動完成以功能的名稱比對正在輸入的文字,值是插件 id');
    assert.equal((await config({ subcommand: 'module', args: { module: 'nope', enabled: true } }, ADMIN)).content, '沒有「nope」這個功能。');

    assert.equal((await config({ subcommand: 'module', args: { module: 'demo', enabled: false } }, ADMIN)).content, '「示範功能」已停用。');
    assert.equal((await send({ name: 'hello', ...MEMBER })).content, '「示範功能」目前沒有啟用。');
    assert.equal(serverSettings(app.services.store, '800').modules.demo, false);
    assert.equal((await config({ subcommand: 'module', args: { module: 'demo', enabled: true } }, ADMIN)).content, '「示範功能」已啟用。');
    assert.equal(serverSettings(app.services.store, '800').modules.demo, undefined, '啟用是預設:文件裡只留被關掉的');
    assert.equal((await send({ name: 'hello', ...MEMBER })).content, '你好');
    assert.deepEqual(app.services.events.query('800', { module: 'settings' }).events.map(event => [event.kind, event.title, event.targetId, event.actorId]),
        [['module.enabled', '啟用功能:示範功能', 'demo', 'admin'], ['module.disabled', '停用功能:示範功能', 'demo', 'admin']]);
    assert.equal((await config({ subcommand: 'module', args: { module: 'demo', enabled: false } }, MEMBER)).content, '你沒有使用這項功能的權限。');
});

test('/config grant:回一則帶「身分組」選單的訊息;選完即寫入管理權限,被授予的身分組就能使用該功能的管理指令', async () => {
    const { app, platform, config, pick, send, settings } = await start();
    const prompt = await config({ subcommand: 'grant', args: { module: 'demo' } }, ADMIN);
    assert.equal(prompt.method, 'reply');
    assert.equal(prompt.ephemeral, true, '授予用的訊息只有執行者看得到');
    assert.equal(prompt.content, '選擇可以使用「示範功能」管理指令的身分組。選完即生效;不選就是只限管理員。');
    assert.deepEqual(prompt.components, [{ select: { type: 'roles', customId: 'settings:grant:demo', placeholder: '選擇身分組(可複選)', min: 0, max: 25 } }]);
    assert.equal((await config({ subcommand: 'grant', args: { module: 'nope' } }, ADMIN)).content, '沒有「nope」這個功能。');

    // 一開始:有版主身分組的成員不能使用管理指令
    assert.equal((await send({ name: 'manage', ...MEMBER })).content, '你沒有使用這項功能的權限。');
    // 選了「版主」「管理員」:寫入(排序、去重),選單下方回一句
    const done = await pick('settings:grant:demo', ['203', '202', '203'], ADMIN);
    assert.deepEqual([done.method, done.content, done.ephemeral], ['followUp', '「示範功能」的管理權限已更新:<@&202>、<@&203>', true]);
    assert.deepEqual(settings().adminRoles, { demo: ['202', '203'] });
    assert.equal((await send({ name: 'manage', ...MEMBER })).content, '管理專用', '被授予的身分組可以使用管理指令');
    assert.equal((await send({ name: 'manage', ...OUTSIDER })).content, '你沒有使用這項功能的權限。', '沒有被授予的成員還是不行');
    const event = app.services.events.all('800')[0];   // all():新 → 舊
    assert.deepEqual([event.kind, event.title, event.actorId, event.targetId], ['admin.grant', '示範功能 的管理權限:<@&202>、<@&203>', 'admin', 'demo']);

    // 不是管理員的成員送出選單:拒絕,設定不變
    const denied = await pick('settings:grant:demo', ['203'], MEMBER);
    assert.equal(denied.content, '你沒有使用這項功能的權限。');
    assert.deepEqual(settings().adminRoles, { demo: ['202', '203'] });
    // 別的模組的選單不歸這裡:只有接入層的確認,沒有回應
    const before = platform.interactions.length;
    await pick('other:grant:demo', ['203'], ADMIN);
    assert.deepEqual(platform.interactions.slice(before).map(call => call.method), ['deferUpdate']);

    // 什麼都不選 = 清除
    assert.equal((await pick('settings:grant:demo', [], ADMIN)).content, '「示範功能」的管理權限已清除:只限管理員。');
    assert.deepEqual(settings().adminRoles, {});
    assert.equal((await send({ name: 'manage', ...MEMBER })).content, '你沒有使用這項功能的權限。');
});

test('/config volunteers 與「僅擁有者」模式:志工身分組在「管理員與志工」模式下可以管理;僅擁有者時 /config 只認擁有者', async () => {
    const { app, config, pick, send, settings } = await start();
    const prompt = await config({ subcommand: 'volunteers' }, ADMIN);
    assert.equal(prompt.components[0].select.customId, 'settings:volunteers');
    assert.equal(prompt.components[0].select.type, 'roles');
    assert.equal((await pick('settings:volunteers', ['203'], ADMIN)).content, '志工身分組已更新:<@&203>');
    assert.deepEqual(settings().volunteerRoles, ['203']);
    assert.equal((await send({ name: 'manage', ...MEMBER })).content, '你沒有使用這項功能的權限。', '管理模式還是「管理員」:志工身分組還不算');
    await config({ subcommand: 'set', args: { admin_mode: 'admins_volunteers' } }, ADMIN);
    assert.equal((await send({ name: 'manage', ...MEMBER })).content, '管理專用', '「管理員與志工」:志工身分組可以管理所有功能');
    assert.equal((await pick('settings:volunteers', [], ADMIN)).content, '志工身分組已清除。');
    assert.deepEqual(settings().volunteerRoles, []);

    await config({ subcommand: 'set', args: { admin_mode: 'owner' } }, ADMIN);
    assert.equal((await config({ subcommand: 'show' }, ADMIN)).content, '你沒有使用這項功能的權限。', '僅擁有者:有 Administrator 權限也不行');
    assert.equal((await config({ subcommand: 'show' }, OWNER)).content.split('\n')[3], '管理模式:僅擁有者');
    assert.equal((await send({ name: 'manage', ...ADMIN })).content, '你沒有使用這項功能的權限。');
    assert.equal(serverSettings(app.services.store, '800').adminMode, 'owner');
});

test('/config test:還沒設定通知頻道就說明怎麼設;設了就送一則測試訊息到該頻道', async () => {
    const { platform, config, send, settings } = await start();
    assert.equal((await config({ subcommand: 'test' }, ADMIN)).content, '還沒設定管理通知頻道:請先在 /config set 或主控台設定。');
    assert.deepEqual(platform.published, []);
    await config({ subcommand: 'set', args: { notify_channel: '102' } }, ADMIN);
    assert.equal((await config({ subcommand: 'test' }, ADMIN)).content, '測試通知已送到 <#102>。');
    assert.equal(platform.published.length, 1);
    assert.deepEqual([platform.published[0].channelId, Object.keys(platform.published[0].payload)], ['102', ['content', 'embed', 'components', 'mentions']]);
    assert.ok(platform.published[0].payload.content.startsWith('這是一則測試通知:管理通知頻道設定正確。<@admin>'), '測試訊息帶著觸發的成員,但不 mention');
    assert.equal((await config({ subcommand: 'test' }, MEMBER)).content, '你沒有使用這項功能的權限。');
    assert.equal(platform.published.length, 1);
    assert.equal(settings().notifyChannel, '102');
});

test('主控台規格:設定頁的讀寫走同一套驗證,不認識的功能的授予不留下;傳送測試通知與統計', async () => {
    const { app, platform } = await start();
    const spec = app.services.console.get('settings');
    const env = { guildId: '800', actorId: 'console' };
    assert.deepEqual(await spec.settings.get(env), {
        values: { language: 'zh-TW', timezone: 'Asia/Taipei', notifyChannel: null, adminMode: 'admins', volunteerRoles: [], modules: {}, adminRoles: {} }, version: 0
    });
    const saved = await spec.settings.set(env, {
        language: 'ja', timezone: 'UTC', notifyChannel: '102', adminMode: 'admins', volunteerRoles: ['203'], adminRoles: { demo: ['203'], ghost: ['203'], settings: ['203'] }
    }, { version: 0 });
    assert.deepEqual([saved.version, saved.values.language, saved.values.adminRoles, saved.values.volunteerRoles], [1, 'ja', { demo: ['203'] }, ['203']], 'ghost 不是已登記的功能、settings 不列在對照表裡:都不留');
    await assert.rejects(spec.settings.set(env, { language: 'en' }, { version: 0 }), { code: 'CONFLICT', version: 1 });
    await assert.rejects(spec.settings.set(env, { timezone: '火星/奧林帕斯' }), { code: 'VALIDATION' });
    const event = app.services.events.all('800').find(item => item.kind === 'settings.updated');
    assert.deepEqual([event.actorId, event.detail], ['console', '變更:語言 zh-TW → ja、時區 Asia/Taipei → UTC、管理通知頻道 — → 102、志工身分組 — → 1 個、管理權限 demo(新增 1 個)']);

    // 動作經主控台規格呼叫:處理函式拿到的是真的 f。還沒設頻道的伺服器 → 說明怎麼設;設了 → 送出
    await assert.rejects(async () => spec.actions.notify.run({ guildId: '900' }, {}), { code: 'VALIDATION', message: '還沒設定管理通知頻道:請先在 /config set 或主控台設定。' });
    assert.deepEqual(await spec.actions.notify.run({ guildId: '800' }, {}), { message: 'テスト通知を送信しました' }, '回覆跟著伺服器的語言(剛才設成日文)');
    // 動作是經活動事件請求的:等它進到話題、派發给平台端點
    await sleep(40);
    await settle(app.kernel);
    assert.deepEqual([platform.published.length, platform.published[0].channelId], [1, '102']);

    assert.deepEqual(await spec.stats({ guildId: '800' }), [
        { label: '語言', value: '日本語' }, { label: '時區', value: 'UTC' }, { label: '管理模式', value: '管理員' }, { label: '已授予管理權限的功能', value: 1 }
    ]);
});
