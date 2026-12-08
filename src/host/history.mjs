// history.mjs — 交給內核的歷史提供者(頻道沒有本地容器時,冷啟動重建話題結構的來源)
// 內核只收一個 historyProvider,契約是 fetchRecentMessages(channelId, limit) —— 不帶平台。
//   單一接入層:直接沿用它的提供者(與只接一個平台時完全相同的行為)
//   多個接入層:頻道的擁有者由本模組登記 —— 接入層每送出一則訊息就登記一次「頻道 → 接入層」,
//   內核隨後冷啟動該頻道時據此轉發。查不到擁有者的頻道(例如插件直接對一個沒人講過話的頻道入向)
//   回空陣列:沒有歷史就從空話題開始
// 接入層不需要知道這件事:登記靠的是接入層本來就會發出的 newMessage 事件

// 事件監聽依註冊順序觸發:本模組的登記必須排在內核的監聽之前 —— 呼叫端先組好提供者,再掛載接入層
export function composeHistory(adapters, { log = null } = {}) {
    const sources = adapters.filter(adapter => typeof adapter.getHistoryProvider === 'function');
    if (sources.length === 0) return null;
    if (sources.length === 1) return sources[0].getHistoryProvider();

    const owner = new Map();                       // channelId → 接入層
    for (const adapter of sources) {
        if (typeof adapter.on !== 'function') continue;    // 沒有事件契約的接入層無從登記頻道(內核同樣不掛載它的監聽)
        adapter.on('newMessage', message => owner.set(String(message.channel.id), adapter));
    }
    return {
        async fetchRecentMessages(channelId, limit = 100) {
            const adapter = owner.get(String(channelId));
            if (!adapter) {
                log?.(`頻道 ${channelId} 沒有已知的接入層,冷啟動從空話題開始`);
                return [];
            }
            return adapter.getHistoryProvider().fetchRecentMessages(channelId, limit);
        }
    };
}
