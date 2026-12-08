// detect.mjs — 審核偵測的純函式:內容判斷(閘門的 peek、歷史重播都會用)與速率判斷的決策核心。
// 本檔不 import 任何模組,不做任何 IO:peek 的契約要求純函數,測試也直接驅動這裡。
// 速率的狀態(誰在什麼時候說了什麼)由插件保存;這裡只回答「這樣的狀態算不算違規」。

// 可疑連結:別的伺服器的邀請(discord.gg/…、discord.com/invite/…、discordapp.com/invite/…)
const INVITE = /(?:discord\.gg|discord(?:app)?\.com\/invite)\/[\w-]+/i;

// 縮網址:看不出目的地才可疑;常見服務的主機名(結尾边界,不誤傷 mybit.ly 這種)
const SHORTENERS = ['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'cutt.ly', 'reurl.cc', 'ppt.cc', '0rz.tw', 'bit.do', 'shorturl.at', 'rb.gy'];
const SHORTENER = new RegExp(`(?:^|[^\\w.])(?:${SHORTENERS.map(escape).join('|')})/`, 'i');

function escape(text) {
    return text.replaceAll('.', '\\.');
}

// 一行一個關鍵字;空白行忽略。比對不分大小寫、去除前後空白
export function parseWords(raw) {
    return [...new Set(String(raw ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
}

export function keywordHit(content, words) {
    const text = String(content ?? '').toLowerCase();
    return (words ?? []).map(word => String(word).toLowerCase().trim()).filter(Boolean).find(word => text.includes(word)) ?? null;
}

export const inviteHit = content => (INVITE.test(String(content ?? '')) ? (INVITE.exec(String(content)) ?? [''])[0] : null);

export const shortenerHit = content => (SHORTENER.test(String(content ?? '')) ? (SHORTENER.exec(String(content)) ?? [''])[0].replace(/^[^\w]+/, '').trim() : null);

// 內容類的規則(keyword / invite / shortener)一次比對:回傳第一個命中的 { rule, hit } 或 null。
// rules 依建立先後(記錄的 list 已排序):先設定的規則先比
export function contentHit(rules, content) {
    for (const rule of rules) {
        if (rule.kind === 'keyword') {
            const word = keywordHit(content, rule.words);
            if (word != null) return { rule, hit: word };
        } else if (rule.kind === 'invite') {
            const link = inviteHit(content);
            if (link != null) return { rule, hit: link };
        } else if (rule.kind === 'shortener') {
            const link = shortenerHit(content);
            if (link != null) return { rule, hit: link };
        }
    }
    return null;
}

// 速率狀態:每位成員一筆 { last: { content, at, count }, stamps: [時間戳] }。
// 更新與判斷在同一個函式裡:先判斷(用更新前的狀態)再更新,回傳第一個命中的 { rule, hit } 或 null。
// rules 只看 repeat / flood 兩種;時鐘由呼叫端注入(now),測試得以控制時間
export function rateHit(rules, state, content, now, { maxStamps = 200 } = {}) {
    const text = String(content ?? '').trim();
    const hit = order => {
        for (const rule of order) {
            if (rule.kind === 'repeat') {
                const window = Math.max(1, Number(rule.seconds) || 1) * 1000;
                const need = Math.max(2, Number(rule.count) || 2);
                if (state?.last?.content === text && now - state.last.at <= window && state.last.count + 1 >= need) {
                    return { rule, hit: `${state.last.count + 1} 次重複` };
                }
            } else if (rule.kind === 'flood') {
                const window = Math.max(1, Number(rule.seconds) || 1) * 1000;
                const need = Math.max(3, Number(rule.count) || 3);
                const stamps = (state?.stamps ?? []).filter(at => now - at <= window);
                if (stamps.length + 1 >= need) return { rule, hit: `${stamps.length + 1} 則 / ${Math.round(window / 1000)} 秒` };
            }
        }
        return null;
    };
    const found = hit(rules);
    // 更新狀態:重複計數在內容相同且還在時間窗內時累加,否則歸 1;flood 的時間戳保留窗內的
    const windows = rules.filter(rule => rule.kind === 'repeat' || rule.kind === 'flood')
        .map(rule => Math.max(1, Number(rule.seconds) || 1) * 1000);
    const keep = windows.length > 0 ? Math.max(...windows) : 0;
    const last = state?.last ?? null;
    const repeated = last != null && last.content === text && now - last.at <= keep;
    const next = {
        last: { content: text, at: now, count: repeated ? last.count + 1 : 1 },
        stamps: [...(state?.stamps ?? []).filter(at => now - at <= keep), now].slice(-maxStamps)
    };
    return { hit: found, state: next };
}
