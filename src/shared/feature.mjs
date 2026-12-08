// feature.mjs — 功能插件的共用骨架:defineFeature(定義) → up70 插件
// 一個功能 = 一支插件(src/features/<名稱>.mjs 加同名資料夾),15 支插件同一個形狀。
// 功能只描述「我有哪些指令、設定、記錄、平台動作」,重複的接線都在這裡:
//   指令     宣告給宿主(commands 服務)→ 閘門認領互動 → 依名稱與子指令分派;管理指令先查模組開關與管理權限
//   設定     guilds/<伺服器>/<模組>.json,併上預設值;版本不符回 CONFLICT
//   記錄     guilds/<伺服器>/<模組>/<id>.json;狀態只能沿定義的轉移走
//   平台動作  以活動事件請求(ctx.emitActivity),一律帶 id;平台的回報(action.done / action.failed)依 id 分派
//   主控台   依定義產生規格(console 服務):設定頁籤、管理頁籤、動作、統計
//   事件     寫進伺服器的事件記錄(events 服務)
// 插件對內核的認識只有 ctx(閘門、端點、活動事件、回覆);對平台的認識只有動作表的動詞名稱。
// 本檔不 import 任何核心或平台模組:測試以假的 ctx 驅動,也可單獨重用

import { fail } from './errors.mjs';
import { COMMON, DEFAULT_LANGUAGE, LANGUAGES, translator } from './messages.mjs';
import {
    SERVER_MODULE, canAdmin as canAdminBySettings, canManageServer, moduleEnabled,
    serverSettings, validateServerSettings
} from './server-settings.mjs';

// 目前唯一的平台。由訊息觸發的動作送去「訊息所在的平台」;不由訊息觸發的(排程、輪詢)用這個常數
export const PLATFORM = 'discord';

// 平台回報動作結果的活動動詞(見 platforms/discord/actions.mjs)
export const ACTION_DONE = 'action.done';
export const ACTION_FAILED = 'action.failed';

// 等待回報的期限:超過就放下(平台不會回報的動作、dry run 的彩排)
const REPORT_TTL_MS = 60 * 1000;

// 自動完成回應空清單時送出的內容:「值|名稱」一行一個,值是空的行會被略過 → 平台收到零個選項
export const EMPTY_CHOICES = '|';

const MODULE_ID = /^[a-z][a-z0-9-]{0,39}$/;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[-_\p{L}\p{N}]{1,32}$/u;
const MANAGED = ['version', 'createdAt', 'updatedAt'];   // store 維護的欄位:功能的驗證不必管,主控台的表單不送

let counter = 0;
// 記錄與動作的 id:時間在前(大致依建立先後排序)、流水號與亂數在後(同一毫秒內不重複)
export function newId(prefix) {
    return `${prefix}-${Date.now().toString(36)}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(0, 64);
}

const publicOf = doc => Object.fromEntries(Object.entries(doc).filter(([key]) => !MANAGED.includes(key)));
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// 設定變更的摘要(事件記錄的細節):只列有變的欄位,「標籤 舊 → 新」。
// 單一值:空值 —、開關 開/關、其餘截斷成 30 字(設定的值可能很長)。
// 清單(身分組這類 id 陣列)與對照表(grants):「幾個 → 幾個」看不出換了誰,改以增減呈現(+1 −1)
const showValue = value => {
    if (value === true) return '開';
    if (value === false) return '關';
    if (value == null || value === '' || (Array.isArray(value) && value.length === 0)) return '—';
    if (Array.isArray(value)) return `${value.length} 個`;
    if (typeof value === 'object') return JSON.stringify(value).slice(0, 30);
    return String(value).length > 30 ? `${String(value).slice(0, 30)}…` : String(value);
};
const listChange = (before, after) => {
    const old = new Set((before ?? []).map(String));
    const now = new Set((after ?? []).map(String));
    if (old.size === 0) return `— → ${now.size} 個`;
    if (now.size === 0) return `${old.size} 個 → —`;
    return [[...now].filter(id => !old.has(id)).length, [...old].filter(id => !now.has(id)).length]
        .map((count, index) => (count === 0 ? null : `${index === 0 ? '+' : '−'}${count}`)).filter(Boolean).join(' ');
};
// 對照表:只列內容有變的對象 —— 新增、清除,或每個對象的增減
const grantsChange = (before, after) => [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])]
    .filter(id => JSON.stringify(before?.[id] ?? []) !== JSON.stringify(after?.[id] ?? []))
    .map(id => `${id}(${(before?.[id] ?? []).length === 0 ? `新增 ${(after?.[id] ?? []).length} 個` : (after?.[id] ?? []).length === 0 ? '清除' : listChange(before[id], after[id])})`)
    .join('、');
export function describeChanges(fields, before, after) {
    const parts = fields
        .filter(field => JSON.stringify(before?.[field.key]) !== JSON.stringify(after?.[field.key]))
        .map(field => {
            const old = before?.[field.key];
            const now = after?.[field.key];
            const change = field.type === 'grants' ? grantsChange(old, now)
                : Array.isArray(old) || Array.isArray(now) ? listChange(old, now)
                    : `${showValue(old)} → ${showValue(now)}`;
            return `${field.label ?? field.key} ${change}`;
        });
    if (parts.length === 0) return '';
    const text = `變更:${parts.join('、')}`;
    return text.length > 1000 ? `${text.slice(0, 999)}…` : text;
}

// ── 記錄 ─────────────────────────────────────────────────────
// schema = { name, statuses, initial?, transitions, fields?, validate?, onTransition?, onChanged? }
//   statuses      狀態名稱(主控台直接顯示,所以用看得懂的名字:草稿、啟用中、已停用……)
//   validate      (草稿, { isNew, guildId, others }) → 正規化後的記錄;不合格就拋 fail('VALIDATION', 給使用者看的訊息)。
//                 others = 同伺服器裡的其他記錄(名稱不能重複、數量有上限這類規則用)
//   onTransition   (草稿, { from, to, by, guildId, others }) → 轉移後的記錄(順帶清理欄位);拋錯即取消轉移
//   onChanged      (guildId):記錄有任何增減或狀態變化之後呼叫(功能據此同步到平台,例如重新註冊指令)
export function createRecords(store, moduleId, schema) {
    const collection = guildId => `guilds/${guildId}/${moduleId}`;
    const byCreated = (a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id));
    const conflict = current => fail('CONFLICT', '這筆資料剛被別人改過,請重新載入後再試一次', { version: current.version });
    // 同伺服器裡除了這一筆以外的記錄
    const othersIn = (guildId, id) => {
        const scope = collection(guildId);
        return store.ids(scope).filter(key => key !== String(id)).map(key => store.read(scope, key)).filter(Boolean);
    };
    // 記錄有變化之後通知功能(功能自己負責處理失敗:它才有日誌與事件可用)
    const changed = guildId => { schema.onChanged?.(guildId); };

    return {
        // 全部記錄,建立時間先後
        list(guildId) {
            const scope = collection(guildId);
            return store.ids(scope).map(id => store.read(scope, id)).sort(byCreated);
        },
        get(guildId, id) {
            return id == null ? null : store.read(collection(guildId), String(id));
        },

        // 新增(不帶 id,或帶著還沒被用掉的 id)或整筆更新。狀態不經這裡改(見 transition);
        // version 給定時必須等於現行版本
        save(guildId, input, { version = null } = {}) {
            if (!isObject(input)) return Promise.reject(fail('VALIDATION', '記錄必須是物件'));
            const id = input.id != null ? String(input.id) : newId(moduleId);
            if (!RECORD_ID.test(id)) return Promise.reject(fail('VALIDATION', `記錄的 id 不合法(${id})`));
            return store.update(collection(guildId), id, async (draft, current) => {
                if (current && version != null && current.version !== version) throw conflict(current);
                const status = current ? current.status : (schema.initial ?? schema.statuses[0]);
                const base = { ...draft, ...input, id, status };
                // id 與狀態由這裡把關:驗證回傳的物件不一定帶著它們
                return { ...(schema.validate ? await schema.validate(base, { isNew: current === null, guildId, others: othersIn(guildId, id) }) : base), id, status };
            }).then(result => { changed(guildId); return result; });
        },

        async remove(guildId, id) {
            const removed = await store.remove(collection(guildId), String(id));
            if (removed) changed(guildId);
            return removed;
        },

        // 狀態轉移:只能沿 schema.transitions 走。已經在目標狀態就不寫入
        transition(guildId, id, to, { version = null, by = null } = {}) {
            return store.update(collection(guildId), String(id), async (draft, current) => {
                if (version != null && current.version !== version) throw conflict(current);
                const from = current.status;
                if (from === to) return undefined;
                if (!schema.transitions.some(step => step.from === from && step.to === to)) {
                    throw fail('VALIDATION', `無法從「${from}」變更為「${to}」`);
                }
                const next = { ...draft, status: to };
                return {
                    ...(schema.onTransition ? await schema.onTransition(next, { from, to, by, guildId, others: othersIn(guildId, current.id) }) : next),
                    id: current.id, status: to
                };
            }, { create: false }).then(result => { if (result.changed) changed(guildId); return result; });
        }
    };
}

// ── 定義的檢查 ───────────────────────────────────────────────
// 定義寫錯在載入階段就失敗,訊息指出是哪一個欄位(而不是等到有人按下指令才爆)
function validateDefinition(definition) {
    const where = '功能定義';
    if (!isObject(definition)) throw fail('VALIDATION', `${where}:必須是物件`);
    if (!MODULE_ID.test(definition.id ?? '')) throw fail('VALIDATION', `${where}:id 必須是小寫字母開頭的英數與連字號(${definition.id})`);
    if (typeof definition.title !== 'string' || definition.title.trim().length === 0 || definition.title.length > 40) throw fail('VALIDATION', `${where}(${definition.id}):title 必須是 1–40 字`);
    if (typeof definition.group !== 'string' || definition.group.trim().length === 0 || definition.group.length > 20) throw fail('VALIDATION', `${where}(${definition.id}):group 必須是 1–20 字`);
    for (const [key, value] of Object.entries(definition.strings ?? {})) {
        if (!LANGUAGES.includes(key) || !isObject(value)) throw fail('VALIDATION', `${where}(${definition.id}):strings 的鍵必須是語言代碼(${key})`);
        if (Object.values(value).some(text => typeof text !== 'string')) throw fail('VALIDATION', `${where}(${definition.id}):strings.${key} 的值必須是字串`);
    }
    if (definition.defaults != null && !isObject(definition.defaults)) throw fail('VALIDATION', `${where}(${definition.id}):defaults 必須是物件`);

    const names = new Set();
    for (const command of definition.commands ?? []) {
        if (!NAME.test(command?.name ?? '') || command.name !== command.name.toLowerCase()) throw fail('VALIDATION', `${where}(${definition.id}):指令名稱不合法(${command?.name})`);
        if (typeof command.description !== 'string' || command.description.trim().length === 0 || command.description.length > 100) throw fail('VALIDATION', `${where}(${definition.id}):指令 ${command.name} 需要 1–100 字的說明`);
        if (names.has(command.name)) throw fail('VALIDATION', `${where}(${definition.id}):指令名稱重複(${command.name})`);
        names.add(command.name);
        for (const [name, sub] of Object.entries(command.subs ?? {})) {
            if (!NAME.test(name) || name !== name.toLowerCase()) throw fail('VALIDATION', `${where}(${definition.id}):子指令名稱不合法(${command.name} ${name})`);
            if (typeof sub?.description !== 'string' || sub.description.trim().length === 0 || sub.description.length > 100) throw fail('VALIDATION', `${where}(${definition.id}):子指令 ${command.name} ${name} 需要 1–100 字的說明`);
            if (typeof sub.run !== 'function') throw fail('VALIDATION', `${where}(${definition.id}):子指令 ${command.name} ${name} 需要 run`);
        }
        if (!command.subs && typeof command.run !== 'function') throw fail('VALIDATION', `${where}(${definition.id}):指令 ${command.name} 需要 run 或 subs`);
    }
    for (const [customId, handler] of Object.entries(definition.modals ?? {})) {
        const run = typeof handler === 'function' ? handler : handler?.run;
        if (typeof customId !== 'string' || !customId.startsWith(`${definition.id}:`) || typeof run !== 'function') {
            throw fail('VALIDATION', `${where}(${definition.id}):modals 的鍵必須是「${definition.id}:名稱」,值是處理函式或 { admin?, run }`);
        }
        if (typeof handler !== 'function' && handler.admin != null && typeof handler.admin !== 'boolean') {
            throw fail('VALIDATION', `${where}(${definition.id}):modals.${customId} 的 admin 必須是布林值`);
        }
    }

    const schema = definition.records;
    if (schema != null) {
        if (!Array.isArray(schema.statuses) || schema.statuses.length === 0 || schema.statuses.length > 12 || new Set(schema.statuses).size !== schema.statuses.length) {
            throw fail('VALIDATION', `${where}(${definition.id}):records.statuses 必須是 1–12 個不重複的狀態名稱`);
        }
        if (!Array.isArray(schema.transitions) || schema.transitions.some(step => !schema.statuses.includes(step?.from) || !schema.statuses.includes(step?.to))) {
            throw fail('VALIDATION', `${where}(${definition.id}):records.transitions 必須指向已定義的狀態`);
        }
        if (schema.initial != null && !schema.statuses.includes(schema.initial)) throw fail('VALIDATION', `${where}(${definition.id}):records.initial 必須是已定義的狀態`);
        for (const key of ['validate', 'onTransition', 'onChanged']) if (schema[key] != null && typeof schema[key] !== 'function') throw fail('VALIDATION', `${where}(${definition.id}):records.${key} 必須是函式`);
    }
    for (const key of ['setup', 'dynamic', 'dynamicNames']) if (definition[key] != null && typeof definition[key] !== 'function') throw fail('VALIDATION', `${where}(${definition.id}):${key} 必須是函式`);
    return definition;
}

// 指令的選項 → 宣告給宿主的純資料。處理函式(complete)不進宣告:插件只能經宣告表達指令
function optionsOf(list) {
    return (list ?? []).map(({ name, description, type = 'string', required = false, choices, autocomplete = false, maxLength, min, max }) => ({
        name, description, type, required,
        ...(choices?.length ? { choices: choices.map(choice => (isObject(choice) ? choice : { value: String(choice), label: String(choice) })) } : {}),
        ...(autocomplete ? { autocomplete: true } : {}),
        ...(maxLength != null ? { maxLength } : {}),
        ...(min != null ? { min } : {}),
        ...(max != null ? { max } : {})
    }));
}

// 指令定義 → 宣告給宿主的純資料。可見性:指令自己的宣告,子指令可以另外宣告
function declarationOf(command) {
    const visibility = source => (source?.visibility === 'public' ? 'public' : 'ephemeral');
    const base = { name: command.name, description: command.description, visibility: visibility(command) };
    if (command.subs) {
        return {
            ...base,
            options: Object.entries(command.subs).map(([name, sub]) => ({
                type: 'subcommand', name, description: sub.description, visibility: visibility(sub),
                ...(sub.options?.length ? { options: optionsOf(sub.options) } : {})
            }))
        };
    }
    return command.options?.length ? { ...base, options: optionsOf(command.options) } : base;
}

// 閘門:認領本模組的指令互動與表單送出,分派給定義裡的處理函式。
// peek 是純函數(內核重播歷史時也會呼叫):只比對 meta.interaction,不碰任何狀態。
// 動態指令(名稱在運行期間才決定,例如自訂指令):dynamicNames() 回傳目前的名稱 —— 有 has(name) 的物件
// (Set、Map)或可迭代的字串;dynamic(name, message) 回傳該名稱的處理函式,或 { admin?, run }
const asHandler = handler => (typeof handler === 'function' ? { run: handler } : handler);
function createGate(f, definition) {
    const routes = new Map((definition.commands ?? []).map(command => [command.name, command]));
    const modals = definition.modals ?? {};
    const hasDynamic = name => {
        if (!definition.dynamic || typeof name !== 'string') return false;
        const names = definition.dynamicNames?.() ?? [];
        return typeof names.has === 'function' ? names.has(name) : [...names].includes(name);
    };
    return {
        peek(message) {
            const ix = message?.meta?.interaction;
            if (!ix) return false;
            if (ix.type === 'modal') return typeof ix.customId === 'string' && Object.hasOwn(modals, ix.customId);
            return routes.has(ix.name) || hasDynamic(ix.name);
        },
        handle(message) {
            const ix = message.meta.interaction;
            if (ix.type === 'modal') {
                // 表單可以只是函式,或 { admin: true, run }:後者的送出者必須有本模組的管理權限
                // (跳出表單的指令已經擋過一次;這裡再擋一次,直接送出表單的互動也過不了)
                const handler = modals[ix.customId];
                const run = typeof handler === 'function' ? handler : handler?.run;
                return f.guard(message, async () => {
                    const denied = f.denial(message);
                    if (denied) return f.whisper(message, denied);
                    if (handler?.admin && !f.canAdmin(message)) return f.whisper(message, f.t(message)('no_permission'));
                    return run(message, ix, f);
                });
            }
            const command = routes.get(ix.name) ?? (hasDynamic(ix.name) ? asHandler(definition.dynamic(ix.name, message)) : null);
            if (!command?.run && !command?.subs) return f.guard(message, () => f.text('unknown_command'));
            const sub = ix.subcommand ? command.subs?.[ix.subcommand] : null;
            if (ix.subcommand && !sub) return f.guard(message, () => f.text('unknown_command'));

            // 自動完成:正在輸入的選項回覆選項清單(一行一個「值|名稱」)
            if (ix.type === 'autocomplete') {
                const option = (sub?.options ?? command.options ?? []).find(item => item.name === ix.focused);
                return f.guard(message, async () => {
                    const out = await option?.complete?.(message, ix, f);
                    if (!Array.isArray(out)) return out;
                    // 自動完成的互動一定要有回應:空清單回一行「|」(接入層解析成零個選項),不留給接入層逾期後才補空回應
                    return out.map(item => (isObject(item) ? `${item.value}|${item.label ?? item.value}` : String(item))).join('\n') || EMPTY_CHOICES;
                });
            }
            const handler = sub ?? command;
            const denied = f.denial(message);
            if (denied) return f.whisper(message, denied);
            // 只打了指令名稱(平台允許):告訴他有哪些項目,而不是記成處理錯誤
            if (typeof handler.run !== 'function') return f.whisper(message, f.t(message)('pick_subcommand', { 子指令: Object.keys(command.subs ?? {}).join('、') }));
            if (handler.admin && !f.canAdmin(message)) return f.whisper(message, f.t(message)('no_permission'));
            return f.guard(message, () => handler.run(message, ix, f));
        }
    };
}

// ── 輔助物件 ─────────────────────────────────────────────────
function createHelpers(ctx, definition) {
    const moduleId = definition.id;
    const store = ctx.services.get('store');
    if (!store) throw new Error(`[${moduleId}] 需要宿主服務 store(請以 host/boot.mjs 組裝)`);
    const events = ctx.services.get('events');
    const records = definition.records ? createRecords(store, moduleId, definition.records) : null;
    const pending = new Map();          // 動作 id → { onDone, onFailed, timer }
    const inflight = new Set();         // 已請求、還沒送進管線的動作(端點的 deliver 收尾時等它們)
    const replied = new WeakSet();      // 已經回覆過的訊息:錯誤處理據此不再回第二則
    const defaults = definition.defaults ?? {};

    const guildOf = message => (message?.meta?.guildId != null ? String(message.meta.guildId) : null);
    const settingsOf = guildId => serverSettings(store, guildId);

    // 某伺服器語言的 t(鍵, 參數):功能自己的字串在前、共用字串在後。
    // source 給訊息或伺服器 id 都可以;沒有伺服器(私訊、排程)時用預設語言
    const languageOf = source => {
        const guildId = typeof source === 'string' ? source : guildOf(source);
        return guildId == null ? DEFAULT_LANGUAGE : settingsOf(guildId).language;
    };
    const t = source => translator([definition.strings, COMMON], languageOf(source));

    // 記一筆事件到伺服器的事件記錄。detail 與 title 以伺服器的語言呈現由呼叫端決定
    const event = (guildId, { kind, title, detail = '', actorId = null, targetId = null, link = null } = {}) => {
        if (guildId == null || !events) return null;
        const clip = (value, max) => String(value ?? '').slice(0, max);
        return events.add(String(guildId), { module: moduleId, kind, title: clip(title, 200), detail: clip(detail, 1000), actorId, targetId: targetId == null ? null : String(targetId), link });
    };

    const f = {
        id: moduleId,
        ctx,
        store,
        records,
        definition,

        guildOf,
        settingsOf,
        t,
        text: (key, params) => t(null)(key, params),           // 預設語言(排程、輪詢這類沒有觸發訊息的場合)
        language: guildId => (guildId == null ? DEFAULT_LANGUAGE : settingsOf(guildId).language),

        // 本模組在這個伺服器的設定(併上預設值);version 給定時必須相符
        settings(guildId) {
            const doc = store.read(`guilds/${guildId}`, moduleId);
            return doc ? { ...defaults, ...doc } : { ...defaults, version: 0, createdAt: null, updatedAt: null };
        },
        updateSettings(guildId, patch, { version = null } = {}) {
            if (!isObject(patch)) return Promise.reject(fail('VALIDATION', '設定必須是物件'));
            const validate = definition.validateSettings ?? (next => next);
            return store.update(`guilds/${guildId}`, moduleId, (draft, current) => {
                if (version != null && (current?.version ?? 0) !== version) {
                    throw fail('CONFLICT', '這份設定剛被別人改過,請重新載入後再試一次', { version: current?.version ?? 0 });
                }
                const next = validate({ ...defaults, ...draft, ...patch });
                return moduleId === SERVER_MODULE ? validateServerSettings(next) : next;
            });
        },

        // 模組開關(沒有伺服器 = 私訊,一律視為啟用,讓指令回得出「要在伺服器裡使用」以外的內容)
        isEnabled(source) {
            const guildId = typeof source === 'string' ? source : guildOf(source);
            return guildId == null || moduleEnabled(settingsOf(guildId), moduleId);
        },
        // 這位成員能不能使用本模組的管理指令
        canAdmin(message) {
            const guildId = guildOf(message);
            return guildId != null && canAdminBySettings(settingsOf(guildId), moduleId, message);
        },
        // 這位成員能不能管理伺服器設定本身(只有 settings 插件用得到:授予不能管到授予的規則)
        canManage(message) {
            const guildId = guildOf(message);
            return guildId != null && canManageServer(settingsOf(guildId), message);
        },
        // 指令被拒絕的原因(模組沒啟用);可以用時回 null
        denial(message) {
            if (!f.isEnabled(message)) return t(message)('disabled', { 模組: definition.title });
            return null;
        },

        event,

        // 回覆觸發的訊息。指令的回覆經互動表送出,可見性來自指令的宣告;空字串不送。
        // 每則訊息只回第一則有意義的內容:錯誤處理據此知道處理函式有沒有回過話
        reply(message, content) {
            if (typeof content !== 'string' || content.trim().length === 0) return false;
            replied.add(message);
            ctx.reply(message, content);
            return true;
        },

        // 只有執行者看得到的回覆:拒絕與錯誤訊息一律走這裡,指令就算宣告公開,別人也看不到。
        // 對互動是以 respond 動作送出(可見性由動作指定);其他訊息同 reply
        whisper(message, content) {
            if (typeof content !== 'string' || content.trim().length === 0) return false;
            const interactionId = message?.meta?.interaction?.id;
            if (interactionId == null) return f.reply(message, content);
            replied.add(message);
            f.act(message, { activity: 'respond', target: String(interactionId), meta: { text: content.slice(0, 2000) } });
            return true;
        },

        // 執行處理函式並統一處理結果與錯誤:回傳字串就回覆;VALIDATION 的訊息直接給使用者看,
        // 其餘錯誤記下來、回一句通用的話;已經回覆過就不再回第二則
        async guard(message, run) {
            try {
                const out = await run();
                if (typeof out === 'string') f.reply(message, out);
                // 處理函式請求的平台動作(發訊息、開討論串……)等它們進了管線才算做完
                for (let round = 0; inflight.size > 0 && round < 50; round++) {
                    await Promise.all([...inflight]);
                }
                return true;
            } catch (error) {
                if (replied.has(message)) { ctx.log(`處理失敗(已回覆過,不再回覆):${error?.stack ?? error}`, 'error'); return false; }
                if (error?.code === 'VALIDATION') return f.whisper(message, error.message);
                ctx.log(`處理失敗:${error?.stack ?? error}`, 'error');
                if (error?.code === 'CONFLICT') return f.whisper(message, t(message)('conflict'));
                if (error?.code === 'NOT_FOUND') return f.whisper(message, t(message)('not_found'));
                return f.whisper(message, t(message)('error'));
            }
        },

        // 按鈕、下拉的 customId:<模組>:<名稱>[:<參數>…]。不是這個模組的回 null
        component(entry) {
            const customId = entry?.meta?.component?.customId;
            if (typeof customId !== 'string' || !customId.startsWith(`${moduleId}:`)) return null;
            const [name, ...args] = customId.slice(moduleId.length + 1).split(':');
            return { name, args, customId, interactionId: entry.meta.component.interactionId ?? null, values: [...(entry.meta.component.values ?? [])] };
        },
        customId: (...parts) => [moduleId, ...parts].join(':'),

        // 請求平台動作(活動事件)。source = 觸發的訊息或 entry(取它的平台與頻道),或 { platform, channelId }。
        // 回傳 { id }。平台回報時呼叫 onDone(結果) 或 onFailed(錯誤) —— 不會在這個呼叫堆疊裡發生,
        // 所以不要在端點的 deliver 裡「等」回報:回報經由同一條端點序列鏈送達,等它就是等自己
        act(source, { activity, target = null, meta = null, content = null, topicId = null, onDone = null, onFailed = null, id = null } = {}) {
            const origin = source?.origin ?? { platform: source?.platform, channelId: source?.channel?.id ?? source?.channelId };
            if (typeof activity !== 'string' || activity.trim().length === 0) throw fail('VALIDATION', 'act:必須提供 activity');
            if (typeof origin?.platform !== 'string' || typeof origin?.channelId !== 'string') throw fail('VALIDATION', 'act:必須提供平台與頻道');
            const actionId = id ?? newId(moduleId);
            if (onDone || onFailed) {
                const timer = setTimeout(() => {
                    pending.delete(actionId);
                    ctx.log(`動作 ${actionId}(${activity})一直沒有回報,已放下`);
                }, REPORT_TTL_MS);
                timer.unref?.();
                pending.set(actionId, { onDone, onFailed, timer, activity });
            }
            // 請求本身也追蹤起來:emitActivity 是發後即忘,端點的序列鏈得知道「還有動作在路上」,
            // 測試的 settle 與關機的 drain 才等得到這些動作落檔與派發
            const sending = ctx.emitActivity(origin.channelId, { id: actionId, activity, target, topicId, content, meta, origin })
                .catch(error => ctx.log(`動作 ${actionId}(${activity})請求失敗:${error?.message ?? error}`, 'error'));
            inflight.add(sending);
            sending.then(() => inflight.delete(sending), () => inflight.delete(sending));
            return { id: actionId };
        },

        // 送到伺服器的管理通知頻道(審核通報、排程失敗……);還沒設定頻道就不送,回 null
        notify(guildId, content, options = {}) {
            const channel = settingsOf(guildId).notifyChannel;
            if (channel == null) return null;
            return f.act({ platform: PLATFORM, channelId: channel }, { activity: 'publish', content, ...options });
        },

        // 端點包裝:自己的 entry 與動作回報在這裡消化掉,其餘才交給功能的 deliver
        // (訂閱活動事件:平台活動與回報都是活動)。
        // 回報觸發的後續處理(onDone / onFailed 回傳的 promise)也在這裡等完,deliver 裡請求的
        // 平台動作(emitActivity 的落檔與派發)也等完:端點的序列鏈因此知道它還沒做完,
        // 後續請求的動作排得進同一輪派發(關機前排得完、測試也等得到)。
        // 回呼裡不要「等」下一個回報:回報經由同一條序列鏈送達,等它就是等自己
        endpoint({ id = 'main', activities = true, deliver }) {
            if (typeof deliver !== 'function') throw fail('VALIDATION', 'endpoint:deliver 必須是函式');
            return ctx.registerEndpoint({
                id, kind: id, activities,
                deliver: (channelId, topicId, entries) => {
                    const rest = [];
                    const followUps = [];
                    for (const entry of entries) {
                        // 自己寫的 entry(端點的回覆、閘門或排程發出的動作請求)不回到自己手上
                        if (String(entry.authorEndpoint ?? '').startsWith(`${moduleId}:`)) continue;
                        // 進來的活動 entry 一定屬於這個頻道:沒帶 origin 的補上,功能才能直接以它請求平台動作
                        if (entry.kind === 'activity' && entry.origin == null) entry.origin = { platform: PLATFORM, channelId };
                        if (entry.activity !== ACTION_DONE && entry.activity !== ACTION_FAILED) { rest.push(entry); continue; }
                        const job = f.absorb(entry);
                        if (job !== true && job !== false) followUps.push(job);
                    }
                    const work = followUps.length === 0
                        ? (rest.length === 0 ? null : deliver(channelId, topicId, rest))
                        : Promise.all([rest.length === 0 ? null : deliver(channelId, topicId, rest), ...followUps]);
                    // 等待期間可能又請求了新的動作(回報觸發的後續):每輪重看,直到沒有在路上的動作。
                    // 有輪數上限:核心出不來的請求(參數被拒等)不該無限等下去
                    return Promise.resolve(work).then(async () => {
                        for (let round = 0; inflight.size > 0 && round < 50; round++) {
                            await Promise.all([...inflight]);
                        }
                    }).then(() => undefined);
                }
            });
        },
        // 平台的回報:分派給等待中的回呼;失敗一律記一筆事件。
        // 回傳 true(沒有要等的)、false(連事件都沒記),或一個保證不拒絕的 promise(事件寫完、回呼的後續處理做完)
        absorb(entry) {
            const key = String(entry.target ?? '');
            const guildId = entry.meta?.guildId ?? null;
            const handler = pending.get(key);
            const logged = entry.activity === ACTION_FAILED
                ? Promise.resolve(event(guildId, { kind: 'action.failed', title: `動作失敗:${entry.meta?.verb ?? ''}`, detail: entry.meta?.error ?? '', targetId: key || null })).catch(() => true)
                : null;
            if (!handler) return logged ?? false;
            clearTimeout(handler.timer);
            pending.delete(key);
            const args = entry.activity === ACTION_DONE
                ? [entry.meta?.result ?? null, entry]
                : [fail(entry.meta?.code ?? 'UNAVAILABLE', entry.meta?.error ?? '平台無法執行這個動作', { platformCode: entry.meta?.platformCode ?? null }), entry];
            let job;
            try { job = (entry.activity === ACTION_DONE ? handler.onDone : handler.onFailed)?.(...args); }
            catch (error) { job = Promise.reject(error); }
            // 回呼出錯不能變成沒人處理的拒絕(那會讓整個行程結束):記下來就好
            const waits = [logged, job && typeof job.then === 'function' ? job.catch(error => { ctx.log(`動作 ${key}(${handler.activity})回報後的處理失敗:${error?.stack ?? error}`, 'error'); }) : null].filter(Boolean);
            return waits.length === 0 ? true : Promise.all(waits).then(() => true);
        },

        // 排程捷徑(宿主服務 schedule;鍵冠上模組名稱,各模組互不碰撞)
        at(time, key, job) { return ctx.services.get('schedule').at(time, `${moduleId}:${key}`, job); },
        every(ms, key, job) { return ctx.services.get('schedule').every(ms, `${moduleId}:${key}`, job); },
        cancel(key) { return ctx.services.get('schedule').cancel(`${moduleId}:${key}`); },

        // 插件卸載:放下還在等回報的動作(回呼不再被呼叫)
        dispose() {
            for (const { timer } of pending.values()) clearTimeout(timer);
            pending.clear();
        }
    };
    return f;
}

// ── 主控台規格 ───────────────────────────────────────────────
// 定義 → 主控台的純資料規格(console/spec.mjs 的形狀)。處理函式收到的 env = { guildId, actorId }
function consoleSpec(f, definition) {
    const moduleId = definition.id;
    const spec = { title: definition.title, group: definition.group, description: definition.description ?? '' };
    const fields = definition.settingsFields ?? [];

    if (fields.length > 0) {
        spec.settings = {
            fields,
            get: ({ guildId }) => { const values = f.settings(guildId); return { values: publicOf(values), version: values.version ?? 0 }; },
            set: async ({ guildId, actorId = null }, values, { version = null } = {}) => {
                const before = publicOf(f.settings(guildId));
                const { doc, version: saved } = await f.updateSettings(guildId, values, { version });
                const after = publicOf(doc);
                f.event(guildId, { kind: 'settings.updated', title: '設定已更新', detail: describeChanges(fields, before, after), actorId });
                return { values: after, version: saved };
            }
        };
    }

    const schema = definition.records;
    if (schema) {
        const logChange = (guildId, actorId, kind, record, to = null) => f.event(guildId, {
            kind, title: `${schema.name}:${schema.title?.(record) ?? record.name ?? record.id}${to ? ` → ${to}` : ''}`, actorId, targetId: record.id
        });
        spec.records = {
            name: schema.name,
            description: schema.description ?? '',
            fields: schema.fields ?? [],
            statuses: [...schema.statuses],
            transitions: schema.transitions.map(({ from, to, label }) => ({ from, to, label })),
            // 新 → 舊;status 依狀態篩選、q 比對標題、before = 上一頁最後一筆的 id
            list: async ({ guildId }, { status = null, q = null, limit = 50, before = null } = {}) => {
                const title = record => String(schema.title?.(record) ?? record.name ?? record.id);
                let rows = [...f.records.list(guildId)].reverse();
                if (status) rows = rows.filter(record => record.status === status);
                if (q) rows = rows.filter(record => title(record).includes(q));
                if (before != null) {
                    const at = rows.findIndex(record => String(record.id) === String(before));
                    if (at !== -1) rows = rows.slice(at + 1);
                }
                const size = Math.max(1, Math.min(100, Number(limit) || 50));
                return { records: rows.slice(0, size), more: rows.length > size };
            },
            save: async ({ guildId, actorId = null }, record, { version = null } = {}) => {
                const { doc, created } = await f.records.save(guildId, record, { version });
                // 記錄事件寫完才回應(事件的寫入是非同步的)
                await logChange(guildId, actorId, created ? 'record.created' : 'record.updated', doc);
                return { record: doc };
            },
            remove: async ({ guildId, actorId = null }, id) => {
                const doc = f.records.get(guildId, id);
                if (!doc) throw fail('NOT_FOUND', '記錄不存在');
                await f.records.remove(guildId, id);
                await logChange(guildId, actorId, 'record.removed', doc);
                return { removed: true };
            },
            transition: async ({ guildId, actorId = null }, id, to, { version = null } = {}) => {
                const { doc } = await f.records.transition(guildId, id, to, { version, by: actorId });
                await logChange(guildId, actorId, 'record.status', doc, to);
                return { record: doc };
            }
        };
    }

    spec.actions = Object.fromEntries(Object.entries(definition.actions ?? {}).map(([key, action]) => [key, {
        label: action.label, confirm: action.confirm ?? null, fields: action.fields ?? [],
        run: (env, values) => action.run(env, values ?? {}, f)
    }]));
    if (definition.stats) spec.stats = env => definition.stats(f, env);
    // 功能自帶的唯讀資料(自訂頁的腳本以 GET /modules/<id>/data 取用)
    if (definition.data) spec.data = env => definition.data(f, env);
    if (definition.custom) spec.custom = { script: definition.custom.script, tab: definition.custom.tab ?? '自訂' };
    return spec;
}

/**
 * 定義一個功能插件。
 * @param {object} definition
 * @param {string}   definition.id            模組 id(插件 id、資料檔名;小寫英數與連字號)
 * @param {string}   definition.title         主控台顯示的名稱
 * @param {string}   definition.group         主控台的分組
 * @param {object}   [definition.strings]     { 'zh-TW': { 鍵: 字串 }, en: {…}, ja: {…} }
 * @param {object}   [definition.defaults]    設定的預設值
 * @param {Function} [definition.validateSettings] (下一版設定) → 正規化後的設定;不合格拋 fail('VALIDATION', …)
 * @param {Array}    [definition.settingsFields]  主控台設定頁籤的欄位(console/spec.mjs 的欄位形狀)
 * @param {Array}    [definition.commands]    指令:[{ name, description, visibility?, admin?, run(message, ix, f), options?, subs: { 名稱: {…} } }]
 * @param {object}   [definition.modals]      { '<id>:名稱': (message, ix, f) => … } 或 { '<id>:名稱': { admin: true, run } }
 * @param {object}   [definition.records]     記錄的 schema(見 createRecords),另加 name、fields、title?
 * @param {Function} [definition.dynamic]     (名稱, message) => 處理函式或 { admin?, run }:名稱在運行期間才決定的指令
 * @param {Function} [definition.dynamicNames] () => 目前的動態指令名稱(有 has 的物件,或可迭代的字串)
 * @param {object}   [definition.actions]     主控台的按鈕:{ key: { label, confirm?, fields?, run(env, values, f) } }
 * @param {Function} [definition.stats]       (f, env) => [{ label, value }]
 * @param {object}   [definition.custom]      { script, tab? }:外殼渲染不了的頁面
 * @param {Function} [definition.setup]       (f) => …:其餘的接線(端點、排程)
 */
export function defineFeature(definition) {
    validateDefinition(definition);
    const moduleId = definition.id;
    return {
        id: moduleId,
        ancp: '1.0',
        version: '1.0.0',
        description: definition.description ?? definition.title,
        capabilities: ['gates', 'reply', 'activity', 'endpoints', 'services'],
        async setup(ctx) {
            const services = ctx.services;
            for (const name of ['store', 'commands', 'console']) {
                if (!services.get(name)) throw new Error(`[${moduleId}] 需要宿主服務 ${name}(請以 host/boot.mjs 組裝)`);
            }
            const f = createHelpers(ctx, definition);
            const commands = (definition.commands ?? []).map(declarationOf);
            if (commands.length > 0) services.get('commands').declare(moduleId, null, commands);
            if (commands.length > 0 || Object.keys(definition.modals ?? {}).length > 0 || definition.dynamic) ctx.registerGate({ id: 'commands', ...createGate(f, definition) });
            services.get('console').module(moduleId, consoleSpec(f, definition));
            ctx.onTeardown(() => f.dispose());
            await definition.setup?.(f);
        }
    };
}
