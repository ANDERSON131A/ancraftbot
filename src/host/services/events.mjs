// events.mjs — 宿主服務 events:各伺服器的事件記錄(主控台「事件記錄」的資料來源)
// 設定變更、管理操作、審核命中、系統事件 —— 發生過的事要查得到,誰做的也要留得住。
// 事件存在 store(文件 guilds/<伺服器 id>/events),每個伺服器保留最近 limit 則;
// 寫入延遲落盤(事件不是帳本,當機失去最後兩秒可以接受)。
// 本服務以 createKernel({ services, publicServices }) 註冊,插件經 ctx.services.get('events') 取得

import { fail } from '../../shared/errors.mjs';

const GUILD = /^[0-9]{1,20}$/;
const scopeOf = guildId => {
    if (!GUILD.test(String(guildId ?? ''))) throw fail('VALIDATION', `events:伺服器 id 不合法(${guildId})`);
    return `guilds/${guildId}`;
};

export function createEvents({ store, limit = 500, now = Date.now } = {}) {
    if (!store) throw new Error('createEvents:必須提供 store');
    return {
        // 記一筆:module = 發生的模組(插件 id)、kind = 事件種類、title / detail 給人看、
        // actorId = 誰造成的(平台上的成員;系統事件省略)、targetId = 對象(記錄的 id)
        async add(guildId, { module, kind, title, detail = '', actorId = null, targetId = null, link = null } = {}) {
            if (typeof module !== 'string' || module.length === 0) throw fail('VALIDATION', 'events.add:必須提供 module');
            if (typeof kind !== 'string' || kind.trim().length === 0) throw fail('VALIDATION', 'events.add:必須提供 kind');
            if (typeof title !== 'string' || title.trim().length === 0 || title.length > 200) throw fail('VALIDATION', 'events.add:title 必須是 1–200 字');
            if (typeof detail !== 'string' || detail.length > 1000) throw fail('VALIDATION', 'events.add:detail 最多 1000 字');
            const scope = scopeOf(guildId);
            const { doc } = await store.update(scope, 'events', draft => {
                const list = Array.isArray(draft.list) ? draft.list : [];
                const seq = (Number.isSafeInteger(draft.seq) ? draft.seq : 0) + 1;
                list.push({ id: seq, at: now(), module, kind, title, detail, actorId, targetId, link });
                if (list.length > limit) list.splice(0, list.length - limit);
                return { seq, list };
            }, { lazy: true });
            return doc.list[doc.list.length - 1];
        },

        // 查詢:新 → 舊。module 依模組篩選、q 比對標題與細節、before = 游標(只取 id 小於它的)、limit 一頁幾筆
        query(guildId, { module = null, q = null, before = null, limit: size = 25 } = {}) {
            let rows = [...(store.read(scopeOf(guildId), 'events')?.list ?? [])].reverse();
            if (module) rows = rows.filter(event => event.module === module);
            if (q) rows = rows.filter(event => event.title.includes(q) || String(event.detail ?? '').includes(q));
            if (before != null) {
                const cursor = Number(before);
                if (!Number.isSafeInteger(cursor) || cursor < 1) throw fail('VALIDATION', 'events.query:游標不合法');
                rows = rows.filter(event => event.id < cursor);
            }
            const page = Math.max(1, Math.min(100, Number(size) || 25));
            return { events: rows.slice(0, page).map(event => ({ ...event })), more: rows.length > page };
        },

        // 全部事件(新 → 舊,最多 limit 則):主控台整份匯出用
        all(guildId) {
            return [...(store.read(scopeOf(guildId), 'events')?.list ?? [])].reverse().map(event => ({ ...event }));
        }
    };
}

// 內核服務的形狀:純記憶體 + store,沒有啟動與收尾
export function eventsService(options) {
    return { instance: createEvents(options) };
}
