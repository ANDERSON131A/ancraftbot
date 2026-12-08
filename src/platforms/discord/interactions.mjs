// interactions.mjs — Discord 互動 → 內核的兩種形狀,以及「等待回覆的互動表」
// 成員在平台上輸入文字的方式有三種:斜線指令、自動完成、表單送出 —— 它們是「成員說的話」,
// 進管線的形狀是訊息,由插件的閘門認領、以 ctx.reply 回覆。
// 按鈕與下拉選單不是話,是「平台上發生的事」:進管線的形狀是活動事件,由訂閱活動的端點處理。
//
// 平台要求互動在 3 秒內有回應,插件不該為此趕時間:
//   指令送進管線之後,期限內沒有回覆就先向平台「延期」(平台上顯示思考中),回覆稍後以編輯送達;
//   再過一段時間還是沒有回覆,以備用文字收尾(之後真的回覆了,會取代備用文字)。
// 回覆的可見性來自指令的宣告(預設只有執行者看得到):ctx.reply 不帶 meta,決定權因此不在回覆的那一行。
// 只有已宣告的指令會進管線;插件宣告了指令,就須以閘門認領它的全部互動。
// 本模組不碰平台函式庫:互動已由 client 薄封裝轉成純資料的形狀,回覆經 client 的能力方法送出
//
// 互動的純資料形狀(client 薄封裝提供):
//   kind       'command' | 'autocomplete' | 'modal' | 'button' | 'select'
//   id         互動 id(平台保證唯一)
//   raw        平台原生物件(只有 client 薄封裝碰它)
//   guildId    伺服器 id;私訊裡沒有;guildName、ownerId 伺服器名稱與擁有者
//   channelId / channelName / guildName
//   userId / username / isBot / roleNames / roles(身分組 id) / pending(尚未通過會員審核)
//   permissions 平台的權限名(camelCase)
//   name       指令名稱;options [{ name, type, value, focused }](實體型選項的 value 已是 id)
//   customId   表單、按鈕、下拉的 custom_id;values 下拉的選取值;messageId 按鈕所在的訊息
//   fields     表單欄位 [{ customId, value }]

import { StandardMessage, ACTIVITY_KIND } from '../../core/index.mjs';
import { fail } from '../../shared/errors.mjs';
import { toKernelPermission } from './permissions.mjs';
import { splitContent } from './text.mjs';

export const INTERACTION_ID = 'ix:';          // 訊息 id 的前綴:回覆以此認出「這是對互動的回覆」
export const OPTION_TYPE = Object.freeze({ SUBCOMMAND: 1, STRING: 3, INTEGER: 4, BOOLEAN: 5, USER: 6, CHANNEL: 7, ROLE: 8 });

export const REPLY_DEADLINE_MS = 2500;        // 平台要求 3 秒內回應:留餘裕,逾期前先延期
export const FALLBACK_DEADLINE_MS = 6000;     // 延期之後再沒有回覆,以備用文字收尾
export const TOKEN_LIFETIME_MS = 15 * 60 * 1000;   // 互動的憑證時效:過期就再也不能回覆

// 接入層自己給的回覆(插件沒有機會回答的情形)
export const DEFAULT_MESSAGES = Object.freeze({
    guildOnly: '這些功能要在伺服器裡使用。',
    unavailable: '這個指令目前無法使用。',
    fallback: '處理時間比預期長,請稍候再試一次。'
});

// 已宣告的指令登記表:宿主推送的快照(全域 + 各伺服器專屬)。據此決定哪些互動要進管線
export function createCommandRegistry() {
    let global = [];
    const guilds = new Map();
    return {
        set(snapshot = {}) {
            global = Array.isArray(snapshot.global) ? snapshot.global : [];
            guilds.clear();
            for (const [guildId, list] of Object.entries(snapshot.guilds ?? {})) guilds.set(String(guildId), Array.isArray(list) ? list : []);
        },
        // 某伺服器看得到的宣告:專屬的優先,其次全域
        find(guildId, name) {
            return (guilds.get(String(guildId)) ?? []).find(decl => decl.name === name)
                ?? global.find(decl => decl.name === name) ?? null;
        },
        size() { return global.length + [...guilds.values()].reduce((sum, list) => sum + list.length, 0); }
    };
}

// 指令的文字形與參數:「/規則」「/flow run name:faq input:你好」。子指令展開在第二段;
// 參數以「名稱:值」接在後面(過長的值截斷,完整的值在 meta)。內容是純資料,日誌與話題裡看到的就是它。
// focused = 自動完成時正在輸入的欄位(子指令裡的也算)
export function commandParts(shape) {
    let options = Array.isArray(shape.options) ? shape.options : [];
    const parts = [`/${shape.name}`];
    const sub = options.find(option => option.type === OPTION_TYPE.SUBCOMMAND);
    if (sub) {
        parts.push(sub.name);
        options = Array.isArray(sub.options) ? sub.options : [];
    }
    const args = {};
    let focused = null;
    for (const option of options) {
        if (option.focused) focused = option.name;
        if (option?.value === undefined) continue;
        const value = String(option.value);
        args[option.name] = option.value;
        parts.push(`${option.name}:${value.length > 200 ? `${value.slice(0, 200)}…` : value}`);
    }
    return { text: parts.join(' '), subcommand: sub?.name ?? null, args, focused };
}

// 閘門回給自動完成的文字 → 選項:一行一個「值|名稱」(沒有 | 時值與名稱相同);最多 25 個
export function parseChoices(text) {
    return String(text ?? '')
        .split('\n').map(line => line.trim()).filter(Boolean).slice(0, 25)
        .map(line => {
            const bar = line.indexOf('|');
            const value = (bar === -1 ? line : line.slice(0, bar)).trim().slice(0, 100);
            const label = (bar === -1 ? line : line.slice(bar + 1)).trim().slice(0, 100);
            return { name: label || value, value };
        })
        .filter(choice => choice.value.length > 0);
}

const ids = list => (Array.isArray(list) ? list.map(String) : []);

export function createInteractions({
    emit,
    client,
    commands = createCommandRegistry(),
    accept = () => true,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    log = console.error,
    replyDeadlineMs = REPLY_DEADLINE_MS,
    fallbackDeadlineMs = FALLBACK_DEADLINE_MS,
    tokenLifetimeMs = TOKEN_LIFETIME_MS,
    messages = {}
} = {}) {
    const text = { ...DEFAULT_MESSAGES, ...messages };
    const pending = new Map();        // 互動 id → { shape, kind, visibility, deferred, fallback, answered, timers }
    const platform = 'discord';

    // 對平台的呼叫保證不丟出例外:回覆失敗只留紀錄,管線照常運作
    const safe = async (label, fn) => {
        try { await fn(); return true; }
        catch (error) { log(`[discord-adapter] 互動${label}失敗:${error?.message ?? error}`); return false; }
    };

    const forget = entry => {
        for (const timer of entry.timers) clearTimer(timer);
        pending.delete(String(entry.shape.id));
    };
    // 計時器不撐住行程:行程的壽命由平台連線決定,不由等待中的互動決定
    const later = (entry, delay, fn) => {
        const timer = setTimer(() => fn(entry), delay);
        timer?.unref?.();
        entry.timers.push(timer);
    };
    // 互動已有歸宿(回覆送達、表單跳出):期限與備用回覆的計時器不再需要,只留憑證到期的清理
    const settle = entry => {
        entry.answered = true;
        stopWaiting(entry);
    };
    const stopWaiting = entry => {
        for (const timer of entry.timers.splice(0)) clearTimer(timer);
        later(entry, tokenLifetimeMs, stale => forget(stale));      // 憑證時效內仍可追加回覆
    };

    const authorOf = shape => ({
        id: String(shape.userId),
        tag: shape.username ?? String(shape.userId),
        isBot: Boolean(shape.isBot),
        permissions: (shape.permissions ?? []).map(toKernelPermission),
        roles: Array.isArray(shape.roleNames) ? shape.roleNames : []
    });
    const channelOf = shape => ({ id: String(shape.channelId), name: shape.channelName ?? String(shape.channelId) });
    // 所屬伺服器:插件據此取該伺服器的設定;擁有者是「僅擁有者」管理模式的依據
    const guildMeta = shape => ({
        guildId: String(shape.guildId),
        ...(shape.guildName ? { guildName: shape.guildName } : {}),
        ...(shape.ownerId != null ? { guildOwnerId: String(shape.ownerId) } : {})
    });

    // 指令、自動完成、表單送出 → 訊息。登記為等待回覆,排定延期、備用回覆與憑證到期
    const handleInput = shape => {
        const id = String(shape.id);
        // 可見性來自指令的宣告:子指令可以另外宣告(例:/rules 公開、/rules set 只有執行者看得到)。
        // 表單送出一定只有執行者看得到:表單是某位成員私下填的,它的結果(已儲存、驗證失敗)不該公開
        const decl = shape.kind === 'modal' ? {} : (commands.find(shape.guildId, shape.name) ?? {});
        // (宿主的宣告以名稱表示型別,平台的形狀以數字:兩種都認)
        const sub = shape.kind === 'modal' ? null : (decl.options ?? []).find(option => (option.type === OPTION_TYPE.SUBCOMMAND || option.type === 'subcommand') && option.name === commandParts(shape).subcommand);
        const visibility = (sub?.visibility ?? decl.visibility) === 'public' ? 'public' : 'ephemeral';
        const entry = { shape, kind: shape.kind, visibility, deferred: false, fallback: false, answered: false, timers: [] };
        pending.set(id, entry);
        later(entry, Math.max(0, replyDeadlineMs - (now() - (shape.createdAt ?? now()))), current => {
            if (current.answered) return;
            if (current.kind === 'autocomplete') {
                current.answered = true;
                void safe('回應', () => client.respondChoices(current.shape, []));
                return;
            }
            current.deferred = true;
            void safe('延期', () => client.deferInteraction(current.shape, { ephemeral: current.visibility === 'ephemeral' }));
        });
        later(entry, Math.max(0, fallbackDeadlineMs - (now() - (shape.createdAt ?? now()))), current => {
            if (current.answered || current.kind === 'autocomplete') return;
            current.fallback = true;
            void safe('備用回覆', () => (current.deferred
                ? client.editOriginal(current.shape, { content: text.fallback })
                : client.replyInteraction(current.shape, { content: text.fallback, ephemeral: true })));
        });
        later(entry, tokenLifetimeMs, stale => forget(stale));

        const base = { id: `${INTERACTION_ID}${id}`, platform, author: authorOf(shape), channel: channelOf(shape), timestamp: now(), raw: shape.raw ?? null };
        if (shape.kind === 'modal') {
            const fields = {};
            for (const field of shape.fields ?? []) fields[field.customId] = String(field.value ?? '');
            const message = new StandardMessage({
                ...base,
                content: Object.values(fields).filter(value => value.trim().length > 0).join('\n') || '(空表單)',
                meta: { ...guildMeta(shape), interaction: { id, type: 'modal', customId: shape.customId ?? null, fields, memberRoles: ids(shape.roles), pending: shape.pending === true } }
            });
            emit(message);
            return message;
        }
        const { text: content, subcommand, args, focused } = commandParts(shape);
        const message = new StandardMessage({
            ...base,
            content,
            meta: {
                ...guildMeta(shape),
                interaction: {
                    id, type: shape.kind, name: shape.name, subcommand, args, focused,
                    memberRoles: ids(shape.roles), pending: shape.pending === true
                }
            }
        });
        emit(message);
        return message;
    };

    // 按鈕、下拉 → 先向平台確認互動(平台上就不會顯示「互動失敗」),再以活動事件進管線
    const handleComponent = async shape => {
        const id = String(shape.id);
        await safe('確認', () => client.deferUpdate(shape));
        const entry = { shape, kind: shape.kind, visibility: 'ephemeral', deferred: false, fallback: false, answered: true, timers: [] };
        pending.set(id, entry);
        later(entry, tokenLifetimeMs, stale => forget(stale));
        const customId = String(shape.customId ?? '');
        const values = ids(shape.values);
        const message = new StandardMessage({
            id: `${INTERACTION_ID}${id}`,
            platform,
            author: authorOf(shape),
            channel: channelOf(shape),
            content: [shape.kind, customId, values.join(', ')].filter(Boolean).join(' '),
            timestamp: now(),
            kind: ACTIVITY_KIND,
            activity: shape.kind,
            target: shape.messageId == null ? null : String(shape.messageId),
            // 按鈕、下拉的 entry 沒有 author 物件:誰按的、能不能管理,端點只能從 meta 判斷 —— 身分組與權限都帶上
            meta: { ...guildMeta(shape), component: { customId, values, interactionId: id, memberRoles: ids(shape.roles), permissions: (shape.permissions ?? []).map(toKernelPermission) } },
            raw: null
        });
        emit(message);
        return message;
    };

    // 把一則文字送到互動:尚未回覆 → 回覆(自動完成 → 選項;已延期 → 編輯);回覆過了 → 追加。
    // 對平台的呼叫保證不丟出例外,回傳是否送出
    async function deliver(entry, content) {
        if (entry.answered) return safe('追加回覆', () => client.followUp(entry.shape, { content, ephemeral: entry.visibility === 'ephemeral' }));
        if (entry.kind === 'autocomplete') return safe('回應', () => client.respondChoices(entry.shape, parseChoices(content)));
        if (entry.deferred || entry.fallback) return safe('回覆', () => client.editOriginal(entry.shape, { content }));
        return safe('回覆', () => client.replyInteraction(entry.shape, { content, ephemeral: entry.visibility === 'ephemeral' }));
    }

    const interactions = {
        commands,

        // 互動抵達。回傳送進管線的訊息;沒有進管線(未宣告的指令、私訊、讀取範圍外)回 null。
        // 保證不丟出例外:一則互動處理失敗,不影響後續的互動
        async receive(shape) {
            try {
                if (!shape?.id || !shape.kind) return null;
                const component = shape.kind === 'button' || shape.kind === 'select';
                if (!component && !['command', 'autocomplete', 'modal'].includes(shape.kind)) return null;
                if (!accept(shape)) return null;
                if (component) return await handleComponent(shape);
                if (shape.guildId == null) {
                    await safe('回覆', () => client.replyInteraction(shape, { content: text.guildOnly, ephemeral: true }));
                    return null;
                }
                if (shape.kind !== 'modal' && !commands.find(shape.guildId, shape.name)) {
                    await safe('回覆', () => client.replyInteraction(shape, { content: text.unavailable, ephemeral: true }));
                    return null;
                }
                return handleInput(shape);
            } catch (error) {
                log(`[discord-adapter] 互動處理異常(${shape?.kind ?? '?'}):${error?.message ?? error}`);
                return null;
            }
        },

        // 閘門的回覆送到了:回答該互動。回傳是否送出(互動不存在或已過期 = false)。
        // 尚未回答 → 直接回覆(可見性依宣告);已延期 → 以編輯送達;已經回覆過 → 追加一則。
        // 超過平台單則上限的內容:第一塊是回覆,其餘追加(一樣只有執行者看得到)
        async answer(interactionId, content) {
            const entry = pending.get(String(interactionId ?? '').replace(INTERACTION_ID, ''));
            if (!entry) return false;
            let sent = true;
            for (const chunk of splitContent(String(content))) {
                sent = (await deliver(entry, chunk)) && sent;
                settle(entry);
            }
            return sent;
        },

        // 動作表用(respond 動作):對互動送出一則回應,可見性以指定為準。互動還沒被回覆過時,
        // 這則就是它的回覆(已延期則以編輯送達);回覆過了就追加一則。
        // components = 元件列(按鈕、下拉):給成員接著點選的面板。錯誤原樣丟出 —— 動作表據此回報 action.failed 給插件
        async respond(shape, { content, ephemeral = true, components = [] }) {
            const entry = pending.get(String(shape?.id));
            if (!entry) throw fail('NOT_FOUND', 'respond:互動已過期或不存在');
            const text = String(content);
            const extra = Array.isArray(components) && components.length > 0 ? { components } : {};
            const result = entry.answered
                ? await client.followUp(entry.shape, { content: text, ephemeral, ...extra })
                : entry.deferred || entry.fallback
                    ? await client.editOriginal(entry.shape, { content: text, ...extra })
                    : await client.replyInteraction(entry.shape, { content: text, ephemeral, ...extra });
            settle(entry);
            return result;
        },

        // 動作表用(modal 動作):對互動跳出表單。必須在互動被延期之前 —— 延期過的互動跳不出表單,
        // 平台會拒絕(錯誤原樣丟出)。表單跳出之後期限計時器不再備用回覆
        async showModal(shape, spec) {
            const entry = pending.get(String(shape?.id));
            if (!entry) throw fail('NOT_FOUND', 'modal:互動已過期或不存在');
            const result = await client.showModal(entry.shape, spec);
            settle(entry);
            return result;
        },

        // 動作表用:還能回覆的互動(respond / modal 的對象)
        shapeOf(interactionId) {
            return pending.get(String(interactionId ?? ''))?.shape ?? null;
        },

        isInteraction(id) {
            return typeof id === 'string' && id.startsWith(INTERACTION_ID);
        },

        // 觀測用:等待回覆的互動數
        size() {
            return pending.size;
        },

        // 關閉:清掉全部計時器與待回覆的互動
        close() {
            for (const entry of [...pending.values()]) forget(entry);
        }
    };
    return interactions;
}
