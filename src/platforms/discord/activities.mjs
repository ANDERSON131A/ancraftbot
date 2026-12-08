// activities.mjs — Discord 活動表:平台事件 → 內核的活動事件(kind = 'activity')
// 活動不是誰說的話,卻是話題的上下文:釘選、成員加入、離開、通過會員審核、語音進出。內核把它歸檔為上下文、
// 對歸屬靜默,只派給訂閱活動的端點(插件的功能各取所需:歡迎訊息聽 join、等級聽訊息、臨時語音房聽 voice)。
// 動詞沿用內核示範接入層(MockCliCatch)的詞彙:join、pin;其餘是它們的對應詞與延伸。
//
// 平台事件的現況(對照已安裝的 discord.js 14.28.1 原始碼):
//   channelPinsUpdate(channel, time)      釘選清單有變動。事件只帶頻道與最後的釘選時間(time;最後的釘選
//                                         被解除時為 null),不帶「哪則訊息、誰釘的」——
//                                         訊息要另外查釘選清單,動作者無從得知
//   guildMemberAdd / guildMemberRemove    成員加入、離開。需要 Server Members Intent(特權):
//                                         開發者門戶沒開就要求它,整個登入會被閘道拒絕
//   guildMemberUpdate(old, new)           成員資料更新;pending 由 true 變 false 的那一次是「通過會員審核」
//                                         (同樣需要 Server Members Intent)
//   voiceStateUpdate(old, new)            語音狀態變動;換了頻道才是活動(離開舊頻道、進入新頻道)
//
// 落點頻道(活動歸進哪個頻道的話題):
//   釘選 → 事件自己的頻道;成員加入、離開、通過審核 → 伺服器的系統頻道(平台張貼成員動態的地方);
//   語音進出 → 該語音頻道。
//   落點不在讀取範圍內、或伺服器沒有系統頻道的活動不進管線,只留一行紀錄

export const ACTIVITIES = Object.freeze(['pin', 'unpin', 'join', 'leave', 'verify', 'voice']);
// 預設全部啟用:功能插件各自認領需要的活動,不必為了開一個功能回頭改環境變數。
// 代價是預設要求兩個特權 intent —— 門戶不能開時,以 DISCORD_ACTIVITIES 明確列出要啟用的活動
export const DEFAULT_ACTIVITIES = Object.freeze([...ACTIVITIES]);

// 動詞 → 平台事件,以及它需要的 intent 名稱(只有成員活動需要特權 intent)
export const ACTIVITY_TABLE = Object.freeze({
    pin: Object.freeze({ event: 'channelPinsUpdate', intent: null }),
    unpin: Object.freeze({ event: 'channelPinsUpdate', intent: null }),
    join: Object.freeze({ event: 'guildMemberAdd', intent: 'GuildMembers' }),
    leave: Object.freeze({ event: 'guildMemberRemove', intent: 'GuildMembers' }),
    verify: Object.freeze({ event: 'guildMemberUpdate', intent: 'GuildMembers' }),
    voice: Object.freeze({ event: 'voiceStateUpdate', intent: 'GuildVoiceStates' })
});

// 'pin, join' → ['pin', 'join'](依 ACTIVITIES 的順序去重);空字串 = 預設的全部活動。
// 未登記的名稱明確失敗:拼錯的設定在啟動階段就看得到
export function parseActivities(raw) {
    const wanted = new Set(String(raw ?? '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean));
    for (const name of wanted) {
        if (!ACTIVITIES.includes(name)) {
            throw Object.assign(
                new Error(`未登記的活動「${name}」(可用:${ACTIVITIES.join(', ')})`),
                { code: 'UNKNOWN_ACTIVITY' }
            );
        }
    }
    return wanted.size === 0 ? [...DEFAULT_ACTIVITIES] : ACTIVITIES.filter(name => wanted.has(name));
}

// 已啟用活動需要的 intent 名稱(已去重)
export function extraIntents(activities) {
    return [...new Set(activities.map(name => ACTIVITY_TABLE[name].intent).filter(Boolean))];
}
