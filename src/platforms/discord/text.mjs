// text.mjs — 平台單則訊息的長度上限與切塊(純函式,零依賴)
// 指令的回覆、話題裡的回覆、備用文字都經過這裡:超過上限的內容在換行或空格處斷開,再不行就硬切

export const MAX_CONTENT = 2000;

export function splitContent(text) {
    const out = [];
    let rest = String(text ?? '');
    while (rest.length > 0) {
        if (rest.length <= MAX_CONTENT) { out.push(rest); break; }
        const window = rest.slice(0, MAX_CONTENT);
        const newline = window.lastIndexOf('\n');
        const space = window.lastIndexOf(' ');
        const cut = newline > 0 ? newline + 1 : space > 0 ? space + 1 : MAX_CONTENT;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    return out;
}
