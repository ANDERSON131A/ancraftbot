// server-settings.mjs — 伺服器設定(每個伺服器一份)與「誰能管理哪個模組」的規則
// 這一份設定全體功能插件共用:語言、時區、管理通知頻道、管理模式、各模組開關、各模組的管理權限。
// settings 插件是它的擁有者(主控台上的頁面與 /config 指令),其餘插件只讀;
// 主控台的模組目錄(開關)也經由這裡讀寫 —— 主控台不認識 settings 插件,只認識這份資料。
// 文件放在 store 的 guilds/<伺服器 id>/settings.json;本檔只依賴 store 的讀寫介面與錯誤碼

import { fail } from './errors.mjs';
import { DEFAULT_LANGUAGE, LANGUAGES } from './messages.mjs';

// settings 文件的 id(也是擁有這份設定的插件 id)。這個模組不能被關掉:關掉就沒有人能把它打開
export const SERVER_MODULE = 'settings';

// 管理模式:誰可以使用各模組的管理指令
//   admins            管理員        有 Administrator 權限的成員,以及被授予該模組管理權限的身分組
//   admins_volunteers  管理員與志工   以上,加上志工身分組
//   owner             僅擁有者      只有伺服器的擁有者(有 Administrator 權限也不算)
export const ADMIN_MODES = Object.freeze([
    Object.freeze({ value: 'admins', label: '管理員' }),
    Object.freeze({ value: 'admins_volunteers', label: '管理員與志工' }),
    Object.freeze({ value: 'owner', label: '僅擁有者' })
]);

// 主控台的下拉選單提供的時區(平台上限 25 個選項);設定時接受任何作業系統認得的時區名稱
export const TIMEZONES = Object.freeze([
    'Asia/Taipei', 'Asia/Tokyo', 'Asia/Seoul', 'Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Singapore',
    'Asia/Bangkok', 'Asia/Jakarta', 'Asia/Manila', 'Asia/Kolkata', 'Asia/Dubai',
    'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Europe/Amsterdam', 'Europe/Stockholm', 'Europe/Moscow',
    'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'America/Sao_Paulo',
    'Australia/Sydney', 'Pacific/Auckland', 'UTC'
]);

export const SERVER_DEFAULTS = Object.freeze({
    language: DEFAULT_LANGUAGE,
    timezone: 'Asia/Taipei',
    notifyChannel: null,        // 管理通知頻道(審核通報、排程失敗……);null = 還沒設定
    adminMode: 'admins',
    volunteerRoles: [],         // 志工身分組的 id
    modules: {},                // 各模組開關:沒有列出或不是 false = 啟用
    adminRoles: {}              // 各模組的管理權限:模組 id → 身分組 id 陣列
});

const SNOWFLAKE = /^[0-9]{1,20}$/;
const guildCollection = guildId => `guilds/${guildId}`;

const isTimezone = value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; }
    catch { return false; }
};
const idList = (value, label) => {
    if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !SNOWFLAKE.test(id))) throw fail('VALIDATION', `${label}必須是 id 陣列`);
    return [...new Set(value)];
};

// 驗證並正規化整份設定:不認識的鍵不留下(改過的 JSON 檔案裡多出的東西不會進到記憶體)
export function validateServerSettings(input) {
    const s = { ...SERVER_DEFAULTS, ...input };
    if (!LANGUAGES.includes(s.language)) throw fail('VALIDATION', `語言只能是 ${LANGUAGES.join(' / ')}`);
    if (typeof s.timezone !== 'string' || !isTimezone(s.timezone)) throw fail('VALIDATION', '時區不合法');
    if (s.notifyChannel != null && (typeof s.notifyChannel !== 'string' || !SNOWFLAKE.test(s.notifyChannel))) throw fail('VALIDATION', '管理通知頻道不合法');
    if (!ADMIN_MODES.some(mode => mode.value === s.adminMode)) throw fail('VALIDATION', '管理模式不合法');
    if (s.modules == null || typeof s.modules !== 'object' || Array.isArray(s.modules)
        || Object.values(s.modules).some(enabled => typeof enabled !== 'boolean')) {
        throw fail('VALIDATION', '模組開關必須是 { 模組: true | false }');
    }
    if (s.adminRoles == null || typeof s.adminRoles !== 'object' || Array.isArray(s.adminRoles)) throw fail('VALIDATION', '管理權限必須是 { 模組: [身分組 id] }');
    return {
        language: s.language,
        timezone: s.timezone,
        notifyChannel: s.notifyChannel ?? null,
        adminMode: s.adminMode,
        volunteerRoles: idList(s.volunteerRoles ?? [], '志工身分組'),
        modules: { ...s.modules },
        adminRoles: Object.fromEntries(Object.entries(s.adminRoles).map(([moduleId, roles]) => [moduleId, idList(roles, `「${moduleId}」的管理權限`)]))
    };
}

// 某伺服器的設定(併上預設值)。還沒有任何設定時回傳預設值(version 0)
export function serverSettings(store, guildId) {
    const doc = store.read(guildCollection(guildId), SERVER_MODULE);
    return doc ? { ...SERVER_DEFAULTS, ...doc } : { ...SERVER_DEFAULTS, version: 0, createdAt: null, updatedAt: null };
}

// 更新某伺服器的設定。mutate(草稿, 現行文件) 回傳新內容或 undefined(不寫入);
// version 給定時必須等於現行版本(主控台送出表單時帶上,兩位管理員互不覆蓋)
export function updateServerSettings(store, guildId, mutate, { create = true, version = null } = {}) {
    return store.update(guildCollection(guildId), SERVER_MODULE, (draft, current) => {
        if (version != null && (current?.version ?? 0) !== version) {
            throw fail('CONFLICT', '這份設定剛被別人改過,請重新載入後再試一次', { version: current?.version ?? 0 });
        }
        const next = mutate({ ...SERVER_DEFAULTS, ...draft }, current);
        return next === undefined ? undefined : validateServerSettings(next);
    }, { create });
}

export const setModuleEnabled = (store, guildId, moduleId, enabled) => updateServerSettings(store, guildId, draft => {
    const modules = { ...draft.modules };
    if (enabled) delete modules[moduleId];            // 啟用是預設:文件裡只留「被關掉」的
    else modules[moduleId] = false;
    return { ...draft, modules };
});

// 模組是否啟用。settings 自己永遠啟用
export const moduleEnabled = (settings, moduleId) => moduleId === SERVER_MODULE || settings.modules?.[moduleId] !== false;

// 成員的身分組 id:一般訊息在 meta.memberRoles,指令在 meta.interaction.memberRoles,按鈕與下拉在 meta.component.memberRoles
export const memberRoles = message => [
    ...(message?.meta?.memberRoles ?? []),
    ...(message?.meta?.interaction?.memberRoles ?? []),
    ...(message?.meta?.component?.memberRoles ?? [])
].map(String);

// 端點收到的活動 entry(按鈕、下拉)沒有 author 物件,只有 authorId:成員的權限在 meta.component.permissions
const authorIdOf = message => String(message?.author?.id ?? message?.authorId ?? '');
const isOwner = message => message?.meta?.guildOwnerId != null && String(message.meta.guildOwnerId) === authorIdOf(message);
// 有 Administrator 權限(訊息在 author.permissions;按鈕、下拉的 entry 在 meta.component.permissions)
export const hasAdministrator = message => [
    ...(message?.author?.permissions ?? []), ...(message?.meta?.component?.permissions ?? [])
].includes('ADMINISTRATOR');

// 這位成員能不能管理伺服器設定本身(/config:管理模式、各模組的管理權限……)。
// 這件事不經由授予 —— 能把權限給出去的人,本來就要是全伺服器的管理員:
// 有 Administrator 權限的成員,或伺服器擁有者;「僅擁有者」模式下只有擁有者
export function canManageServer(settings, message) {
    if (authorIdOf(message) === '') return false;
    return settings.adminMode === 'owner' ? isOwner(message) : hasAdministrator(message) || isOwner(message);
}

// 這位成員能不能使用某個模組的管理指令(規則見 ADMIN_MODES)
export function canAdmin(settings, moduleId, message) {
    if (authorIdOf(message) === '') return false;
    if (settings.adminMode === 'owner') return isOwner(message);
    if (hasAdministrator(message)) return true;
    const roles = memberRoles(message);
    if ((settings.adminRoles?.[moduleId] ?? []).some(role => roles.includes(String(role)))) return true;
    return settings.adminMode === 'admins_volunteers' && (settings.volunteerRoles ?? []).some(role => roles.includes(String(role)));
}

// 有設定資料的伺服器 id(已排序):store 裡任何 guilds/<伺服器 id> 或 guilds/<伺服器 id>/… 這個集合的文件都算
export const knownGuilds = store => [...new Set([
    ...store.collections().flatMap(collection => /^guilds\/([0-9]{1,20})(?:\/|$)/.exec(collection)?.slice(1) ?? []),
    ...store.ids('guilds')
])].sort();
