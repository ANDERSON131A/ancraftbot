// messages.mjs — 共用的多國字串與 t() 的規則
// 功能插件對成員說的話(回覆、通知)依伺服器設定的語言呈現:繁中、英文、日文。
// 字串表以語言分區:{ 'zh-TW': { 鍵: '…' }, en: { 鍵: '…' }, ja: { 鍵: '…' } } ——
// 每一種語言的字串 contiguous,交給母語者校稿時就是一整區。
// 主控台的介面文字不經過這裡(介面固定繁中):這裡的字都是 bot 在平台上「說出口」的話
// 本檔是葉節點(不 import 任何模組)

export const LANGUAGES = Object.freeze(['zh-TW', 'en', 'ja']);
export const DEFAULT_LANGUAGE = 'zh-TW';
// 各語言自己的名稱(設定頁的下拉選單、/config 的回覆)
export const LANGUAGE_LABELS = Object.freeze({ 'zh-TW': '繁體中文', en: 'English', ja: '日本語' });

// 各功能共用的一句話:沒有權限、功能沒有啟用、出錯了……鍵的名稱是參數名稱以外的慣例
export const COMMON = Object.freeze({
    'zh-TW': Object.freeze({
        disabled: '「{模組}」目前沒有啟用。',
        no_permission: '你沒有使用這項功能的權限。',
        unknown_command: '沒有這個指令。',
        guild_only: '這些功能要在伺服器裡使用。',
        error: '處理時發生錯誤,請稍後再試一次。',
        not_found: '找不到這筆資料。',
        conflict: '這筆資料剛被別人改過,請重新載入後再試一次。',
        nothing: '目前沒有任何資料。',
        pick_subcommand: '請選擇要做的項目:{子指令}'
    }),
    en: Object.freeze({
        disabled: '{模組} is currently disabled.',
        no_permission: "You don't have permission to use this.",
        unknown_command: 'That command does not exist.',
        guild_only: 'These features can only be used in a server.',
        error: 'Something went wrong. Please try again later.',
        not_found: 'That record could not be found.',
        conflict: 'This was just changed by someone else. Reload and try again.',
        nothing: 'There is nothing here yet.',
        pick_subcommand: 'Choose what to do: {子指令}'
    }),
    ja: Object.freeze({
        disabled: '「{模組}」は現在無効です。',
        no_permission: 'この機能を使う権限がありません。',
        unknown_command: 'そのコマンドはありません。',
        guild_only: 'この機能はサーバー内でのみ使えます。',
        error: '処理中にエラーが発生しました。しばらくしてからもう一度お試しください。',
        not_found: 'そのデータは見つかりませんでした。',
        conflict: '他の人によって変更されたばかりです。読み込み直してもう一度お試しください。',
        nothing: 'まだデータがありません。',
        pick_subcommand: '行う操作を選んでください:{子指令}'
    })
});

// {名稱} 插值;沒有提供的參數原樣留著(一眼看得出少了參數,而不是默默變成 undefined)
export function interpolate(text, params = {}) {
    return String(text).replace(/\{([^{}]+)\}/g, (match, name) => (Object.hasOwn(params, name) ? String(params[name] ?? '') : match));
}

// 字串表 → 某個語言的 t(鍵, 參數)。tables 依序查找(功能自己的字串在前、共用字串在後);
// 該語言缺字時退回繁中,再缺就回傳鍵本身(平台上看得到哪一句還沒翻)
export function translator(tables, language = DEFAULT_LANGUAGE) {
    const lang = LANGUAGES.includes(language) ? language : DEFAULT_LANGUAGE;
    const list = tables.filter(Boolean);
    return (key, params) => {
        let text = null;
        for (const table of list) { if (text == null) text = table[lang]?.[key] ?? null; }
        for (const table of list) { if (text == null) text = table[DEFAULT_LANGUAGE]?.[key] ?? null; }
        return interpolate(text ?? String(key), params);
    };
}
