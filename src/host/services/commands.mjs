// commands.mjs — 宿主服務 commands:插件的指令宣告(平台無關的資料)
// 插件要提供「/規則」這樣的指令,卻不該知道 Discord 的指令長什麼樣 —— 那是接入層的事。
// 插件在這裡宣告「我有一個叫什麼、帶哪些選項的指令」,宿主把宣告推送給各平台:
// Discord 接入層把它註冊成斜線指令,並據此決定哪些互動要進管線(沒有宣告的指令不進)。
// 本服務以 createKernel({ services, publicServices }) 註冊,插件經 ctx.services.get('commands') 取得。
//
// 範圍:scope = null 是全域(所有伺服器都可見);scope = <伺服器 id> 是該伺服器專屬。
// 同一個範圍內名稱不得重複;伺服器專屬的也不得與全域的同名(在該伺服器裡兩者都會出現)。
// 宣告是純資料:插件只能經宣告表達指令,實際的註冊與互動的處理都不在這裡

import { fail } from '../../shared/errors.mjs';

// Discord 的指令與選項名稱規則:1–32 字,小寫字母、數字、底線、連字號(任何文字的字母都算,
// 所以「規則」是合法的名稱);有大小的文字必須是小寫
const NAME = /^[-_\p{L}\p{N}]{1,32}$/u;
export const OPTION_TYPES = Object.freeze(['string', 'integer', 'number', 'boolean', 'user', 'channel', 'role', 'mentionable', 'attachment', 'subcommand']);

const scopeKey = scope => (scope == null ? '*' : String(scope));
const badName = name => typeof name !== 'string' || !NAME.test(name) || name !== name.toLowerCase();

// 宣告的形狀:名稱、說明、可見性與選項。深的限制(選項上限、長度)由接入層的平台函式庫把關,
// 這裡只擋下「一定註冊不了」與「會互相蓋掉」的宣告
export function validateDeclaration(decl, where = '指令') {
    if (!decl || typeof decl !== 'object' || Array.isArray(decl)) throw fail('VALIDATION', `${where}:必須是物件`);
    if (badName(decl.name)) throw fail('VALIDATION', `${where}:名稱不合法(${decl.name})`);
    if (typeof decl.description !== 'string' || decl.description.trim().length === 0 || decl.description.length > 100) {
        throw fail('VALIDATION', `${where}(${decl.name}):說明必須是 1–100 字`);
    }
    if (decl.visibility != null && decl.visibility !== 'ephemeral' && decl.visibility !== 'public') {
        throw fail('VALIDATION', `${where}(${decl.name}):visibility 只能是 ephemeral 或 public`);
    }
    if (decl.permissions != null && (!Array.isArray(decl.permissions) || decl.permissions.some(p => typeof p !== 'string'))) {
        throw fail('VALIDATION', `${where}(${decl.name}):permissions 必須是權限名稱陣列`);
    }
    const check = (options, label, depth) => {
        if (options == null) return;
        if (!Array.isArray(options) || options.length === 0 || options.length > 25) {
            throw fail('VALIDATION', `${where}(${label}):選項必須是 1–25 個`);
        }
        const seen = new Set();
        for (const option of options) {
            if (!option || typeof option !== 'object' || !OPTION_TYPES.includes(option.type)) throw fail('VALIDATION', `${where}(${label}):選項的型別不合法`);
            if (badName(option.name)) throw fail('VALIDATION', `${where}(${label}):選項名稱不合法(${option.name})`);
            if (seen.has(option.name)) throw fail('VALIDATION', `${where}(${label}):選項名稱重複(${option.name})`);
            seen.add(option.name);
            if (typeof option.description !== 'string' || option.description.trim().length === 0 || option.description.length > 100) {
                throw fail('VALIDATION', `${where}(${label}):選項說明必須是 1–100 字(${option.name})`);
            }
            if (option.type === 'subcommand') {
                if (depth > 0) throw fail('VALIDATION', `${where}(${label}):子指令裡不能再有子指令`);
                check(option.options, `${label} ${option.name}`, depth + 1);
            }
        }
    };
    check(decl.options, decl.name, 0);
    return decl;
}

export function createCommands({ log = console.error } = {}) {
    const declared = new Map();     // 插件 id → Map(範圍鍵 → [宣告])
    const listeners = new Set();

    const notify = (scope, pluginId) => {
        for (const fn of listeners) {
            try { fn({ scope: scope ?? null, pluginId }); }
            catch (error) { log(`[commands] 變更通知失敗:${error?.message ?? error}`); }
        }
    };

    // 某範圍現有的名稱(不含即將被取代的插件)
    const takenNames = (scope, exceptPlugin) => {
        const names = new Set();
        for (const [pluginId, scopes] of declared) {
            if (pluginId === exceptPlugin) continue;
            for (const list of scopes.values()) for (const decl of list) names.add(decl.name);
        }
        // 伺服器專屬的名稱要與全域的錯開:在該伺服器裡兩者都會出現
        if (scope != null) {
            for (const list of (declared.get(exceptPlugin)?.get('*') ?? [])) names.add(list.name);
        }
        return names;
    };

    const commands = {
        // 宣告(整組取代該插件在該範圍的宣告)
        declare(pluginId, scope, list) {
            if (typeof pluginId !== 'string' || pluginId.length === 0) throw fail('VALIDATION', 'commands.declare:必須提供插件 id');
            if (scope != null && !/^[0-9]{1,20}$/.test(String(scope))) throw fail('VALIDATION', `commands.declare:範圍必須是伺服器 id(${scope})`);
            if (!Array.isArray(list)) throw fail('VALIDATION', 'commands.declare:必須提供宣告陣列');
            const decls = list.map(decl => validateDeclaration(decl, `插件 ${pluginId} 的指令`));
            const mine = new Set();
            for (const decl of decls) {
                if (mine.has(decl.name)) throw fail('VALIDATION', `插件 ${pluginId} 的指令名稱重複(${decl.name})`);
                mine.add(decl.name);
            }
            const others = takenNames(scope, pluginId);
            for (const decl of decls) {
                if (others.has(decl.name)) throw fail('CONFLICT', `指令名稱已被使用(${decl.name})`);
            }
            if (!declared.has(pluginId)) declared.set(pluginId, new Map());
            declared.get(pluginId).set(scopeKey(scope), decls);
            notify(scope, pluginId);
            return decls.length;
        },

        // 撤回該插件在該範圍的宣告
        undeclare(pluginId, scope) {
            const scopes = declared.get(pluginId);
            if (!scopes?.delete(scopeKey(scope))) return false;
            if (scopes.size === 0) declared.delete(pluginId);
            notify(scope, pluginId);
            return true;
        },

        // 插件卸載:撤回它的全部宣告
        unregisterPlugin(pluginId) {
            const scopes = declared.get(pluginId);
            if (!scopes) return false;
            declared.delete(pluginId);
            for (const key of scopes.keys()) notify(key === '*' ? null : key, pluginId);
            return true;
        },

        // 只看登記在該範圍的宣告(不含全域的)。宿主推送給平台註冊時,伺服器專屬的只註冊自己這一份
        owned(scope = null) {
            const out = [];
            for (const scopes of declared.values()) {
                for (const decl of scopes.get(scopeKey(scope)) ?? []) out.push({ ...decl, scope: scope == null ? null : String(scope) });
            }
            return out;
        },

        // 某範圍看得到的宣告:全域的在前、該伺服器專屬的在後
        list(scope = null) {
            return [...commands.owned(), ...(scope == null ? [] : commands.owned(scope))];
        },

        // 依名稱找宣告(該範圍看得到的)
        find(scope, name) {
            return commands.list(scope).find(decl => decl.name === name) ?? null;
        },

        // 某個名稱在該範圍是不是已經被「別的插件」用掉(與 declare 的衝突檢查同一套規則)。
        // 功能在把資料存下來之前先問一聲,不必等到宣告時才發現衝突
        taken(scope, exceptPlugin, name) {
            return typeof name === 'string' && takenNames(scope, exceptPlugin).has(name);
        },

        // 各範圍的專屬宣告數(宿主據此知道要同步哪些伺服器)
        guildScopes() {
            const scopes = new Set();
            for (const scopesOfPlugin of declared.values()) {
                for (const key of scopesOfPlugin.keys()) if (key !== '*') scopes.add(key);
            }
            return [...scopes].sort();
        },

        // 宣告有變動時呼叫(宿主據此推送給各平台);回傳取消訂閱的函數
        onChange(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        }
    };
    return commands;
}

// 內核服務的形狀:純記憶體,沒有啟動與收尾
export function commandsService(options) {
    return { instance: createCommands(options) };
}
