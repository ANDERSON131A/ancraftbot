// console.mjs — 宿主服務 console:功能插件向主控台登記自己的頁面
// 主控台是通用外殼,不認識任何功能:功能以宣告描述「我的設定有哪些欄位、記錄有哪些狀態、
// 有哪些查詢與動作」,外殼據此渲染。插件因此不必知道 HTTP,主控台也不必知道插件在做什麼。
// 本服務以 createKernel({ services, publicServices }) 註冊,插件經 ctx.services.get('console') 取得。
//
// 規格的完整形狀與驗證在 console/spec.mjs(外殼與插件共用同一份定義,兩邊對「什麼是合格的規格」
// 才有完全相同的答案);這裡只負責登記、查詢與變動通知

export function createConsoleRegistry({ validate, log = console.error } = {}) {
    const modules = new Map();      // 插件 id → 規格(已驗證)
    const listeners = new Set();

    const notify = pluginId => {
        for (const fn of listeners) {
            try { fn({ pluginId }); }
            catch (error) { log(`[console] 變更通知失敗:${error?.message ?? error}`); }
        }
    };

    return {
        // 登記(同一個插件重複登記即取代)
        module(pluginId, spec) {
            if (typeof pluginId !== 'string' || pluginId.length === 0) throw new Error('console.module:必須提供插件 id');
            modules.set(pluginId, validate ? validate(pluginId, spec) : { pluginId, ...spec });
            notify(pluginId);
            return modules.get(pluginId);
        },

        unregister(pluginId) {
            if (!modules.delete(pluginId)) return false;
            notify(pluginId);
            return true;
        },

        get(pluginId) {
            return modules.get(pluginId) ?? null;
        },

        // 已登記的模組:依群組順序(groups:主控台的導覽順序;不在表上的群組排在最後)、同群組依標題
        list({ groups = [] } = {}) {
            const rank = group => {
                const index = groups.indexOf(group);
                return index === -1 ? groups.length : index;
            };
            const byTitle = (a, b) => a.title.localeCompare(b.title, 'zh-Hant');
            return [...modules.values()]
                .map(spec => ({
                    pluginId: spec.pluginId, title: spec.title, group: spec.group,
                    description: spec.description ?? '', hasSettings: Boolean(spec.settings),
                    hasRecords: Boolean(spec.records), hasCustom: Boolean(spec.custom)
                }))
                .sort((a, b) => rank(a.group) - rank(b.group) || a.group.localeCompare(b.group, 'zh-Hant') || byTitle(a, b));
        },

        onChange(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        }
    };
}

// 內核服務的形狀:純記憶體,沒有啟動與收尾
export function consoleService(options) {
    return { instance: createConsoleRegistry(options) };
}
