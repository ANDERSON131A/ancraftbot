// settings.mjs — 伺服器設定:全體功能共用的那一份設定的擁有者
// 主控台:設定頁(語言、時區、管理通知頻道、管理模式、志工身分組、各模組的管理權限)、傳送測試通知、統計
// Discord:/config —— 查看、調整、開關功能、以選單指定志工身分組與各功能的管理權限、傳送測試通知。
// 模組開關本身由主控台的模組目錄處理(主控台不認識這支插件,只認識同一份資料);這裡另外提供 /config module。
// 這個模組不能關掉:關掉就沒有人能把它打開。
// 誰能使用 /config:全伺服器的管理員(Administrator)或擁有者;「僅擁有者」模式下只有擁有者 ——
// 能把管理權限給出去的人,本來就要是管理員,所以這件事不經由授予

import { defineFeature, describeChanges } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';
import { LANGUAGE_LABELS, LANGUAGES } from '../shared/messages.mjs';
import {
    ADMIN_MODES, SERVER_DEFAULTS, SERVER_MODULE, TIMEZONES, canManageServer, setModuleEnabled, updateServerSettings
} from '../shared/server-settings.mjs';

// 設定頁的欄位(主控台據此渲染;/config 的回覆與事件的摘要也用同一份標籤)
const FIELDS = [
    { key: 'language', label: '語言', type: 'select', required: true, choices: LANGUAGES.map(code => ({ value: code, label: LANGUAGE_LABELS[code] })) },
    { key: 'timezone', label: '時區', type: 'select', required: true, choices: TIMEZONES.map(zone => ({ value: zone, label: zone })), hint: '排程、每週統計的「一天」依這裡計算' },
    { key: 'notifyChannel', label: '管理通知頻道', type: 'channel', hint: '審核通報、排程失敗這類系統訊息送到這裡;不設定就不送' },
    { key: 'adminMode', label: '管理模式', type: 'select', required: true, choices: ADMIN_MODES.map(mode => ({ value: mode.value, label: mode.label })), hint: '誰能在 Discord 裡使用各功能的管理指令' },
    { key: 'volunteerRoles', label: '志工身分組', type: 'roles', hint: '「管理員與志工」模式下,這些身分組可以使用所有功能的管理指令' },
    { key: 'adminRoles', label: '管理權限', type: 'grants', skip: [SERVER_MODULE], hint: '勾選的身分組可以使用該功能的管理指令。管理員在任何管理模式下都可以' }
];
const LABEL_KEY = { language: 'language', timezone: 'timezone', notifyChannel: 'notify_channel', adminMode: 'admin_mode', volunteerRoles: 'volunteers' };
const publicOf = doc => Object.fromEntries(Object.entries(doc).filter(([key]) => !['version', 'createdAt', 'updatedAt'].includes(key)));
const roleList = (ids, empty) => (ids.length === 0 ? empty : ids.map(id => `<@&${id}>`).join('、'));

// 主控台已登記的功能(這裡只列可以授予、可以開關的:不含 settings 自己)
let registered = () => [];
const features = () => registered().filter(module => module.pluginId !== SERVER_MODULE);
// 自動完成:功能的名稱或 id 含有正在輸入的文字
const completeModule = async (message, ix, f) => {
    const typed = String(ix.args.module ?? '').toLowerCase();
    return features().filter(module => module.title.toLowerCase().includes(typed) || module.pluginId.startsWith(typed))
        .slice(0, 25).map(module => ({ value: module.pluginId, label: module.title }));
};

// ── /config ──────────────────────────────────────────────────
// 某個成員能不能用 /config;不能時回一句拒絕(只有執行者看得到)
const denied = (message, f) => (f.canManage(message) ? null : f.t(message)('no_permission'));

const show = (message, ix, f) => {
    const no = denied(message, f);
    if (no) return no;
    const guildId = f.guildOf(message);
    const settings = f.settings(guildId);
    const t = f.t(message);
    const modules = registered();
    const off = modules.filter(module => module.pluginId !== SERVER_MODULE && settings.modules[module.pluginId] === false);
    const lines = [
        '**' + t('title') + '**',
        `${t('language')}:${LANGUAGE_LABELS[settings.language] ?? settings.language}`,
        `${t('timezone')}:${settings.timezone}`,
        `${t('admin_mode')}:${ADMIN_MODES.find(mode => mode.value === settings.adminMode)?.label ?? settings.adminMode}`,
        `${t('volunteers')}:${roleList(settings.volunteerRoles, t('not_set'))}`,
        `${t('notify_channel')}:${settings.notifyChannel ? `<#${settings.notifyChannel}>` : t('not_set')}`,
        `${t('modules')}:${off.length === 0 ? t('all_on', { 數量: String(modules.length - 1) }) : t('some_off', { 清單: off.map(module => module.title).join('、') })}`,
        t('grants') + ':',
        ...features().map(module => `- ${module.title}:${roleList(settings.adminRoles[module.pluginId] ?? [], t('admins_only'))}`)
    ];
    return lines.join('\n');
};

const set = async (message, ix, f) => {
    const no = denied(message, f);
    if (no) return no;
    const guildId = f.guildOf(message);
    const t = f.t(message);
    const patch = {};
    for (const [option, key] of [['language', 'language'], ['timezone', 'timezone'], ['notify_channel', 'notifyChannel'], ['admin_mode', 'adminMode']]) {
        if (ix.args[option] != null) patch[key] = String(ix.args[option]);
    }
    if (Object.keys(patch).length === 0) throw fail('VALIDATION', t('nothing_to_set'));
    const before = publicOf(f.settings(guildId));
    const { doc } = await f.updateSettings(guildId, patch);
    const after = publicOf(doc);
    await f.event(guildId, {
        kind: 'settings.updated', title: '設定已更新(/config set)', detail: describeChanges(FIELDS, before, after), actorId: message.author.id
    });
    const changed = Object.keys(patch).filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    return t('set_done', { 項目: changed.map(key => t(LABEL_KEY[key])).join('、') });
};

// 開關某個功能(/config module)
const toggle = async (message, ix, f) => {
    const no = denied(message, f);
    if (no) return no;
    const guildId = f.guildOf(message);
    const t = f.t(message);
    const target = features().find(module => module.pluginId === ix.args.module);
    if (!target) throw fail('VALIDATION', t('unknown_module', { 模組: String(ix.args.module ?? '') }));
    const enabled = ix.args.enabled === true;
    await setModuleEnabled(f.store, guildId, target.pluginId, enabled);
    await f.event(guildId, { kind: enabled ? 'module.enabled' : 'module.disabled', title: `${enabled ? '啟用' : '停用'}功能:${target.title}`, actorId: message.author.id, targetId: target.pluginId });
    return t('module_done', { 模組: target.title, 狀態: enabled ? t('state_on') : t('state_off') });
};

// /config grant、/config volunteers:回一則(只有執行者看得到)帶「身分組」選單的訊息,成員選完由端點寫入
const picker = (name, moduleId = null) => (message, ix, f) => {
    const no = denied(message, f);
    if (no) return no;
    const t = f.t(message);
    const target = moduleId ? features().find(module => module.pluginId === ix.args.module) : null;
    if (moduleId && !target) throw fail('VALIDATION', t('unknown_module', { 模組: String(ix.args.module ?? '') }));
    f.act(message, {
        activity: 'respond', target: ix.id,
        meta: {
            text: t(`${name}_prompt`, { 模組: target?.title ?? '' }),
            components: [{ select: { type: 'roles', customId: f.customId(name, ...(target ? [target.pluginId] : [])), placeholder: t('pick_roles'), min: 0, max: 25 } }]
        }
    });
};

const test = (message, ix, f) => {
    const no = denied(message, f);
    if (no) return no;
    const guildId = f.guildOf(message);
    const t = f.t(message);
    if (f.notify(guildId, t('test_message', { 成員: `<@${message.author.id}>` })) == null) throw fail('VALIDATION', t('no_channel'));
    return t('test_sent', { 頻道: `<#${f.settings(guildId).notifyChannel}>` });
};

// 選單的結果:寫入設定,並在選單下方回一句結果
async function picked(f, entry, { name, args, values, interactionId }) {
    const guildId = entry.meta?.guildId;
    const t = f.t(guildId);
    const say = text => f.act(entry, { activity: 'respond', target: interactionId, meta: { text } });
    if (guildId == null) return;
    if (!canManageServer(f.settingsOf(guildId), entry)) return say(t('no_permission'));
    const roles = [...new Set(values.map(String))].sort();
    const isGrant = name === 'grant';
    const target = isGrant ? features().find(module => module.pluginId === args[0]) : null;
    if (isGrant && !target) return say(t('unknown_module', { 模組: String(args[0] ?? '') }));
    await updateServerSettings(f.store, guildId, draft => {
        if (!isGrant) return { ...draft, volunteerRoles: roles };
        // 清除的時候把該功能的鍵拿掉,文件裡不留空陣列
        const adminRoles = { ...draft.adminRoles };
        if (roles.length === 0) delete adminRoles[target.pluginId]; else adminRoles[target.pluginId] = roles;
        return { ...draft, adminRoles };
    });
    // entry 沒有 author 物件:操作的人是 authorId
    await f.event(guildId, {
        kind: isGrant ? 'admin.grant' : 'settings.updated', actorId: entry.authorId, targetId: target?.pluginId ?? null,
        title: isGrant ? `${target.title} 的管理權限:${roleList(roles, '僅管理員')}` : `志工身分組:${roleList(roles, '未設定')}`
    });
    say(isGrant
        ? t(roles.length === 0 ? 'grant_cleared' : 'grant_done', { 模組: target.title, 身分組: roleList(roles, '') })
        : t(roles.length === 0 ? 'volunteers_cleared' : 'volunteers_done', { 身分組: roleList(roles, '') }));
}

export default defineFeature({
    id: SERVER_MODULE,
    title: '伺服器設定',
    group: '系統',
    description: '語言、時區、管理通知頻道、管理模式,以及各功能的管理權限。這個功能不能關掉。',

    defaults: SERVER_DEFAULTS,
    // 不認識的功能的授予不留下(功能移除了,授予就沒有意義);沒有勾任何身分組的也不留
    validateSettings(next) {
        const known = new Set(registered().map(module => module.pluginId));
        return {
            ...next,
            adminRoles: Object.fromEntries(Object.entries(next.adminRoles ?? {}).filter(([moduleId, roles]) => (
                moduleId !== SERVER_MODULE && known.has(moduleId) && Array.isArray(roles) && roles.length > 0)))
        };
    },

    settingsFields: FIELDS,

    actions: {
        notify: {
            label: '傳送測試通知', confirm: '會在管理通知頻道發出一則測試訊息。',
            run: (env, values, f) => {
                const t = f.t(env.guildId);
                if (f.notify(env.guildId, t('test_message', { 成員: '' }).trim()) == null) throw fail('VALIDATION', t('no_channel'));
                return { message: t('test_sent_short') };
            }
        }
    },

    stats: (f, { guildId }) => {
        const settings = f.settings(guildId);
        return [
            { label: '語言', value: LANGUAGE_LABELS[settings.language] ?? settings.language },
            { label: '時區', value: settings.timezone },
            { label: '管理模式', value: ADMIN_MODES.find(mode => mode.value === settings.adminMode)?.label ?? settings.adminMode },
            { label: '已授予管理權限的功能', value: Object.values(settings.adminRoles).filter(roles => roles.length > 0).length }
        ];
    },

    strings: {
        'zh-TW': {
            title: '伺服器設定', language: '語言', timezone: '時區', admin_mode: '管理模式', volunteers: '志工身分組',
            notify_channel: '管理通知頻道', grants: '管理權限', modules: '功能', not_set: '未設定', admins_only: '僅管理員',
            all_on: '全部啟用(共 {數量} 個)', some_off: '已停用:{清單}',
            nothing_to_set: '請至少指定一個要調整的項目。', set_done: '已更新:{項目}',
            unknown_module: '沒有「{模組}」這個功能。', module_done: '「{模組}」已{狀態}。', state_on: '啟用', state_off: '停用',
            pick_roles: '選擇身分組(可複選)', grant_prompt: '選擇可以使用「{模組}」管理指令的身分組。選完即生效;不選就是只限管理員。',
            volunteers_prompt: '選擇「志工」身分組:管理模式是「管理員與志工」時,這些身分組可以使用所有功能的管理指令。',
            grant_done: '「{模組}」的管理權限已更新:{身分組}', grant_cleared: '「{模組}」的管理權限已清除:只限管理員。',
            volunteers_done: '志工身分組已更新:{身分組}', volunteers_cleared: '志工身分組已清除。',
            test_message: '這是一則測試通知:管理通知頻道設定正確。{成員}',
            test_sent: '測試通知已送到 {頻道}。', test_sent_short: '測試通知已送出', no_channel: '還沒設定管理通知頻道:請先在 /config set 或主控台設定。'
        },
        en: {
            title: 'Server settings', language: 'Language', timezone: 'Time zone', admin_mode: 'Admin mode', volunteers: 'Volunteer roles',
            notify_channel: 'Admin notice channel', grants: 'Admin access', modules: 'Features', not_set: 'not set', admins_only: 'admins only',
            all_on: 'all enabled ({數量} in total)', some_off: 'disabled: {清單}',
            nothing_to_set: 'Specify at least one setting to change.', set_done: 'Updated: {項目}',
            unknown_module: 'There is no feature called "{模組}".', module_done: '"{模組}" is now {狀態}.', state_on: 'enabled', state_off: 'disabled',
            pick_roles: 'Pick roles (multiple allowed)', grant_prompt: 'Pick the roles that may use the admin commands of "{模組}". Takes effect immediately; pick nothing for admins only.',
            volunteers_prompt: 'Pick the volunteer roles: in "Admins and volunteers" mode these roles may use the admin commands of every feature.',
            grant_done: 'Admin access for "{模組}" is now: {身分組}', grant_cleared: 'Admin access for "{模組}" cleared: admins only.',
            volunteers_done: 'Volunteer roles are now: {身分組}', volunteers_cleared: 'Volunteer roles cleared.',
            test_message: 'This is a test notice: the admin notice channel is set up correctly. {成員}',
            test_sent: 'A test notice was sent to {頻道}.', test_sent_short: 'Test notice sent', no_channel: 'The admin notice channel is not set yet: set it with /config set or in the console.'
        },
        ja: {
            title: 'サーバー設定', language: '言語', timezone: 'タイムゾーン', admin_mode: '管理模式', volunteers: 'ボランティアロール',
            notify_channel: '管理通知チャンネル', grants: '管理権限', modules: '機能', not_set: '未設定', admins_only: '管理者のみ',
            all_on: 'すべて有効(全 {數量} 件)', some_off: '無効:{清單}',
            nothing_to_set: '変更する項目を少なくとも 1 つ指定してください。', set_done: '更新しました:{項目}',
            unknown_module: '「{模組}」という機能はありません。', module_done: '「{模組}」を{狀態}にしました。', state_on: '有効', state_off: '無効',
            pick_roles: 'ロールを選択(複数可)', grant_prompt: '「{模組}」の管理コマンドを使えるロールを選んでください。選ぶとすぐに反映されます。選ばなければ管理者のみになります。',
            volunteers_prompt: 'ボランティアロールを選んでください:「管理者とボランティア」モードでは、これらのロールはすべての機能の管理コマンドを使えます。',
            grant_done: '「{模組}」の管理権限を更新しました:{身分組}', grant_cleared: '「{模組}」の管理権限を解除しました:管理者のみ。',
            volunteers_done: 'ボランティアロールを更新しました:{身分組}', volunteers_cleared: 'ボランティアロールを解除しました。',
            test_message: 'これはテスト通知です:管理通知チャンネルは正しく設定されています。{成員}',
            test_sent: 'テスト通知を {頻道} に送信しました。', test_sent_short: 'テスト通知を送信しました', no_channel: '管理通知チャンネルがまだ設定されていません:/config set またはコンソールで設定してください。'
        }
    },

    commands: [{
        name: 'config',
        description: '查看或調整伺服器設定(管理員)',
        subs: {
            show: { description: '查看目前的設定', run: show },
            set: {
                description: '調整語言、時區、通知頻道或管理模式',
                options: [
                    { name: 'language', description: '機器人回覆的語言', choices: LANGUAGES.map(code => ({ value: code, label: LANGUAGE_LABELS[code] })) },
                    { name: 'timezone', description: '排程與統計使用的時區', choices: TIMEZONES.map(zone => ({ value: zone, label: zone })) },
                    { name: 'notify_channel', description: '管理通知頻道', type: 'channel' },
                    { name: 'admin_mode', description: '誰可以使用各功能的管理指令', choices: ADMIN_MODES.map(mode => ({ value: mode.value, label: mode.label })) }
                ],
                run: set
            },
            module: {
                description: '啟用或停用某個功能',
                options: [
                    { name: 'module', description: '功能名稱', required: true, autocomplete: true, complete: completeModule },
                    { name: 'enabled', description: '啟用(true)或停用(false)', type: 'boolean', required: true }
                ],
                run: toggle
            },
            volunteers: { description: '指定志工身分組', run: picker('volunteers') },
            grant: {
                description: '指定可以使用某個功能管理指令的身分組',
                options: [{ name: 'module', description: '功能名稱', required: true, autocomplete: true, complete: completeModule }],
                run: picker('grant', true)
            },
            test: { description: '傳一則測試通知到管理通知頻道', run: test }
        }
    }],

    setup(f) {
        registered = () => f.ctx.services.get('console').list();
        // 選單的結果(button / select 活動):只認自己的 customId。
        // deliver 回傳 promise:端點的序列鏈會等它做完,後面請求的動作才排得進同一輪派發
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                const hit = f.component(entry);
                if (hit?.name !== 'grant' && hit?.name !== 'volunteers') return;
                try { await picked(f, entry, hit); }
                catch (error) { f.ctx.log(`[settings] 選單處理失敗(${hit.customId}):${error?.stack ?? error}`, 'error'); }
            }))
        });
    }
});
