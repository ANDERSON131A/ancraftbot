// store.mjs — 宿主服務 store:插件的狀態儲存(JSON 文件,零依賴)
// 內核只管訊息與話題,不管插件的設定與記錄 —— 那是插件自己的事,但插件需要一個放它的地方。
// 本服務以 createKernel({ services, publicServices }) 註冊(內核明文允許的擴充點),
// 插件經 ctx.services.get('store') 取得;內核對文件的內容零認知。
//
// 模型:一份文件 = (集合, id) 一個 JSON 檔:<根目錄>/<集合>/<id>.json
//   集合可以是多層路徑(例:guilds/<伺服器 id>),id 是檔名(例:rules)。
//   每份文件帶 version(建立時 1,每次寫入 +1)、createdAt、updatedAt —— 由本服務維護,呼叫端只讀。
// 並行模型:同一集合的寫入依呼叫先後序列化;讀取一律來自記憶體,所以是同步的。
//   update 的 mutate 拿到的是草稿複本:在草稿上比對 version 後拋 CONFLICT,就是樂觀並發
//   (兩位管理員互不覆蓋);拋錯即放棄本次寫入,原文件不動。
// 落盤:沿用內核的 atomicWrite(同目錄暫存 → fsync → rename,任何時刻磁碟上只有完整的新版或舊版)。
//   一般文件寫穿;lazy: true 的更新只改記憶體、延遲落盤(高頻計數用,當機最多失去最後一個區間)。
// 唯讀:存入的文件深層凍結 —— 讀到的人改不動,只能經 update 改。
// 單一行程:沒有跨行程的鎖,同一份資料目錄同時只能有一個行程(見 host/lock.mjs)

import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../../core/index.mjs';
import { fail } from '../../shared/errors.mjs';

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;

// 深層凍結:文件存入後任何人改不動(模組是嚴格模式,誤改會當場拋錯)
function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value)) deepFreeze(child);
    }
    return value;
}

// 集合與 id 的形狀:路徑上的每一段都只能是英數、底線、連字號 —— 集合與 id 不得夾帶路徑分隔字元
function checkedCollection(collection) {
    const parts = String(collection ?? '').split('/');
    if (parts.length === 0 || parts.length > 4 || parts.some(part => !SEGMENT.test(part))) {
        throw fail('VALIDATION', `store:集合名稱不合法(${collection})`);
    }
    return parts.join('/');
}

function checkedId(id) {
    if (!SEGMENT.test(String(id ?? ''))) throw fail('VALIDATION', `store:文件 id 不合法(${id})`);
    return String(id);
}

export function createStore({ dir, flushDelayMs = 2000, log = console.error, now = Date.now } = {}) {
    if (!dir) throw new Error('createStore:必須提供 dir(資料目錄)');
    const docs = new Map();        // "<集合>/<id>" → 文件(深層凍結)
    const chains = new Map();      // 集合 → 該集合寫入序列鏈的尾端
    const dirty = new Map();       // "<集合>/<id>" → 排程中的延遲落盤
    const claims = new Map();      // 冪等鍵 → 到期時間

    const fileOf = key => path.join(dir, ...key.split('/')) + '.json';
    const keyOf = (collection, id) => `${checkedCollection(collection)}/${checkedId(id)}`;

    async function write(key, doc) {
        try {
            await atomicWrite(fileOf(key), JSON.stringify(doc, null, 2));
        } catch (error) {
            log(`[store] 落盤失敗 ${key}:${error?.message ?? error}`);
            throw fail('IO', `store:落盤失敗(${key})`, { cause: error });
        }
    }

    // 延遲落盤:同一份文件在區間內被更新多次,只寫最後一次的內容
    function schedule(key) {
        if (dirty.has(key)) clearTimeout(dirty.get(key));
        const timer = setTimeout(() => {
            dirty.delete(key);
            write(key, docs.get(key)).catch(() => { /* 已記錄;下次 flush 會再試 */ });
        }, flushDelayMs);
        timer.unref?.();
        dirty.set(key, timer);
    }

    function cancel(key) {
        if (!dirty.has(key)) return;
        clearTimeout(dirty.get(key));
        dirty.delete(key);
    }

    const store = {
        // 啟動:載入既有文件。內容損壞的檔案隔離為 .corrupt-<時間> 並視為不存在 ——
        // 一份壞文件不該讓整個服務起不來,但也不該被下一次寫入無聲地覆蓋
        async load() {
            if (!fs.existsSync(dir)) return;
            const walk = directory => {
                for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
                    const full = path.join(directory, entry.name);
                    if (entry.isDirectory()) { walk(full); continue; }
                    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                    const id = entry.name.slice(0, -'.json'.length);
                    try {
                        if (!SEGMENT.test(id)) throw new Error('文件 id 不合法');
                        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
                        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('內容不是物件');
                        const key = `${path.relative(dir, directory).split(path.sep).join('/')}/${id}`;
                        docs.set(key, deepFreeze(parsed));
                    } catch (error) {
                        const quarantined = `${full}.corrupt-${now()}`;
                        fs.renameSync(full, quarantined);
                        log(`[store] 文件損壞已隔離 ${full}(${error?.message ?? error})→ ${path.basename(quarantined)}`);
                    }
                }
            };
            walk(dir);
        },

        // 讀取:文件不存在回 null;回傳的是凍結的原件
        read(collection, id) {
            return docs.get(keyOf(collection, id)) ?? null;
        },

        has(collection, id) {
            return docs.has(keyOf(collection, id));
        },

        // 某集合之下的文件 id(已排序)
        ids(collection) {
            const prefix = `${checkedCollection(collection)}/`;
            const depth = prefix.split('/').length;
            return [...docs.keys()]
                .filter(key => key.startsWith(prefix) && key.split('/').length === depth)
                .map(key => key.slice(prefix.length))
                .sort();
        },

        // 目前的集合(已排序、去重)
        collections() {
            return [...new Set([...docs.keys()].map(key => key.slice(0, key.lastIndexOf('/'))))].sort();
        },

        // 更新:mutate(草稿, 現行文件) 回傳要存的新內容;回傳 undefined = 不寫入。
        // create: false 時文件必須已存在(NOT_FOUND)。
        // lazy: true 只改記憶體,延遲落盤(高頻計數用);flush() 立即寫回全部髒文件
        update(collection, id, mutate, { create = true, lazy = false } = {}) {
            if (typeof mutate !== 'function') throw fail('VALIDATION', 'store.update:必須提供 mutate 函數');
            const key = keyOf(collection, id);
            const prev = chains.get(collection) ?? Promise.resolve();
            const run = prev.catch(() => {}).then(async () => {
                const current = docs.get(key) ?? null;
                if (!current && !create) throw fail('NOT_FOUND', `store:文件不存在(${key})`);
                const draft = current ? structuredClone(current) : {};
                const next = await mutate(draft, current);
                if (next === undefined) return { doc: current, version: current?.version ?? 0, created: false, changed: false };
                if (!next || typeof next !== 'object' || Array.isArray(next)) {
                    throw fail('VALIDATION', `store.update(${key}):mutate 必須回傳物件或 undefined`);
                }
                // version 與時間戳由本服務維護:呼叫端在草稿上改了也不算
                const doc = deepFreeze({ ...next, version: (current?.version ?? 0) + 1, createdAt: current?.createdAt ?? now(), updatedAt: now() });
                docs.set(key, doc);
                if (lazy) schedule(key);
                else { cancel(key); await write(key, doc); }
                return { doc, version: doc.version, created: current === null, changed: true };
            });
            chains.set(collection, run);
            return run;
        },

        // 刪除文件(記憶體與磁碟);回傳是否原本存在
        async remove(collection, id) {
            const key = keyOf(collection, id);
            cancel(key);
            if (!docs.delete(key)) return false;
            await fs.promises.rm(fileOf(key), { force: true });
            return true;
        },

        // 等待某集合排隊中的寫入全部完成
        async settle(collection) {
            await (chains.get(collection) ?? Promise.resolve());
        },

        // 立即寫回所有延遲落盤的文件;回傳寫回的份數
        async flush() {
            const keys = [...dirty.keys()];
            const jobs = keys.map(key => {
                cancel(key);
                return write(key, docs.get(key));
            });
            const results = await Promise.allSettled(jobs);
            return { flushed: results.filter(r => r.status === 'fulfilled').length, failed: results.filter(r => r.status === 'rejected').length };
        },

        // 冪等:同一個鍵在時效內只成立一次(Discord 重送的互動、重試的排程工作)
        claim(key, ttlMs = 24 * 60 * 60 * 1000) {
            const at = now();
            for (const [k, expires] of claims) if (expires <= at) claims.delete(k);
            if (claims.has(key)) return false;
            claims.set(key, at + ttlMs);
            return true;
        },

        // 觀測用:文件數、待落盤數
        stats() {
            return { documents: docs.size, dirty: dirty.size, claims: claims.size };
        }
    };
    return store;
}

// 內核服務的形狀:啟動時載入、關機時(插件卸載之後)寫回延遲落盤的文件
export function storeService(options) {
    const store = createStore(options);
    return { instance: store, start: () => store.load(), dispose: () => store.flush() };
}
