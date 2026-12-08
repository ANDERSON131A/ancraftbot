// limits.mjs — Discord 平台的限制(純常數;動作表據此在送出前擋下一定被平台拒絕的內容)
// 來源:平台的官方文件與已安裝的平台函式庫(@discordjs/builders 的驗證器)。
// 更長的文字(規則全文、表單輸入)走表單或主控台,不經指令選項

export const LIMITS = Object.freeze({
    content: 2000,             // 單則訊息的文字上限
    embedTitle: 256,
    embedDescription: 4096,
    embedTotal: 6000,          // 內嵌的標題 + 說明 + 欄位 + 頁腳 + 作者合計
    embedFields: 25,
    embedFieldName: 256,
    embedFieldValue: 1024,
    rows: 5,                   // 每則訊息的元件列數
    buttonsPerRow: 5,
    buttonLabel: 80,
    selectOptions: 25,
    selectLabel: 100,
    customId: 100,
    inputLength: 4000,         // 表單文字輸入
    modalTitle: 45,
    modalFields: 5,
    stringOption: 600,         // 指令的字串選項
    threadName: 100,           // 討論串名稱
    voiceName: 100,            // 語音頻道名稱
    userLimit: 99,             // 語音頻道的人數上限(0 = 不限)
    timeoutMinutes: 28 * 24 * 60,
    bulkDelete: 100
});
