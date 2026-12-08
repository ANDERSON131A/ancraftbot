// auth.mjs — 主控台的登入與工作階段(純邏輯,不碰 HTTP:handler.mjs 才讀 cookie 與表頭)
// 主控台的操作者就是 bot 的擁有者,以本機通關密語登入(沒有帳號系統、不需要對外連線):
//   密語以常數時間比較(回應時間不洩漏「對了幾個字」);
//   登入失敗每分鐘累積 5 次就暫拒到該分鐘結束(線上猜密語沒有用);
//   工作階段只存在記憶體:隨機 32 位元組的 token,12 小時到期,重啟即全數失效;
//   每個工作階段有自己的 CSRF token(以行程專屬的金鑰推導),寫入請求必須帶上它
// 本檔是葉節點(只依賴 node:crypto)

import crypto from 'node:crypto';

export const SESSION_COOKIE = 'bot_console';
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_MS = 60 * 1000;

const digest = text => crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest();

// 常數時間的相等比較(先雜湊,長度不同也不會提早返回)
const sameSecret = (a, b) => {
    const x = digest(a);
    const y = digest(b);
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

export function createAuth({ password, now = Date.now, ttlMs = SESSION_TTL_MS, maxFailures = MAX_FAILURES, windowMs = FAILURE_WINDOW_MS } = {}) {
    if (typeof password !== 'string' || password.length === 0) throw new Error('createAuth:必須提供通關密語');
    const secret = crypto.randomBytes(32);      // 行程專屬:CSRF token 由它推導,重啟後舊的一律失效
    const sessions = new Map();                 // token → { expiresAt, csrf }
    const failures = [];                        // 登入失敗的時刻(只在最近的時間窗內有意義)

    const purge = () => {
        const at = now();
        for (const [token, session] of sessions) if (session.expiresAt <= at) sessions.delete(token);
        while (failures.length > 0 && failures[0] <= at - windowMs) failures.shift();
    };
    const newToken = () => crypto.randomBytes(32).toString('base64url');
    const csrfOf = token => crypto.createHmac('sha256', secret).update(token).digest('base64url');

    return {
        // 登入:成功回 { ok: true, token, csrf, expiresAt };失敗回 { ok: false, reason, retryAfterMs }
        login(passphrase) {
            purge();
            const locked = failures.length >= maxFailures;
            const correct = sameSecret(passphrase, password);      // 不管有沒有被鎖都比較:回應時間一致
            if (!correct) failures.push(now());
            if (locked) return { ok: false, reason: 'locked', retryAfterMs: Math.max(1, failures[0] + windowMs - now()) };
            if (!correct) return { ok: false, reason: 'wrong', retryAfterMs: 0 };
            const token = newToken();
            const expiresAt = now() + ttlMs;
            sessions.set(token, { expiresAt, csrf: csrfOf(token) });
            return { ok: true, token, csrf: csrfOf(token), expiresAt };
        },

        // 工作階段是否有效:有效回 { token, expiresAt, csrf },否則 null
        verify(token) {
            if (typeof token !== 'string' || token.length === 0) return null;
            purge();
            const session = sessions.get(token);
            if (!session) return null;
            return { token, expiresAt: session.expiresAt, csrf: session.csrf };
        },

        logout(token) {
            return typeof token === 'string' && sessions.delete(token);
        },

        // 寫入請求的 CSRF 檢查:必須帶著自己工作階段的 token
        checkCsrf(token, presented) {
            const session = sessions.get(token);
            return Boolean(session) && typeof presented === 'string' && sameSecret(session.csrf, presented);
        },

        size() {
            purge();
            return sessions.size;
        },

        // 工作階段 cookie:HttpOnly(頁面上的腳本讀不到)、SameSite=Strict(別的網站帶不過來)、
        // 只走 Https 時才加 Secure —— 主控台預設只綁本機、走 http,加上反而送不出去
        cookie(token) {
            return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(ttlMs / 1000)}`;
        },
        clearCookie() {
            return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
        }
    };
}

// cookie 表頭 → 物件('a=1; b=2' → { a: '1', b: '2' });沒有 cookie 回空物件
export function parseCookies(header) {
    const out = {};
    for (const part of String(header ?? '').split(';')) {
        const at = part.indexOf('=');
        if (at === -1) continue;
        out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
    }
    return out;
}
