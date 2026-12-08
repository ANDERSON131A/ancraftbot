// api.js — 主控台前端的 API 層:同源請求、工作階段、CSRF token、錯誤的統一形狀
// 本檔不碰 DOM:Node 的測試可以直接 import(以假的 fetch 驅動)

let csrf = null;

// 伺服器回 401(工作階段失效)時對外廣播的事件名稱:外殼據此回到登入頁
export const SESSION_EXPIRED = 'bot:session-expired';
const SESSION_PATHS = /\/api\/(?:login|session)$/;

// 伺服器回的錯誤:status 是 HTTP 狀態、code 是 fail 的碼(頁面據此分支,例如 CONFLICT 保留草稿)
export class ApiError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
        Object.assign(this, extra);
    }
}

async function request(method, pathname, body) {
    let response;
    try {
        response = await fetch(pathname, {
            method,
            credentials: 'same-origin',
            headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    } catch {
        throw new ApiError(0, 'NETWORK', '無法連上主控台');
    }
    const payload = (response.headers.get('content-type') ?? '').includes('application/json') ? await response.json().catch(() => null) : null;
    if (!response.ok) {
        const error = payload?.error ?? {};
        // 工作階段失效:通知外殼回到登入頁。登入與查詢工作階段這兩個端點的 401 由呼叫端自己處理
        if (response.status === 401 && !SESSION_PATHS.test(pathname) && typeof globalThis.dispatchEvent === 'function') {
            globalThis.dispatchEvent(new Event(SESSION_EXPIRED));
        }
        throw new ApiError(response.status, error.code ?? 'HTTP', error.message ?? `HTTP ${response.status}`, error);
    }
    if (payload?.csrf) csrf = payload.csrf;
    return payload;
}

// 篩選條件 → 網址參數:空字串與 null 不進網址(伺服器端空字串也視同沒給)
export const queryOf = filter => new URLSearchParams(Object.entries(filter).filter(([, value]) => value != null && value !== ''));

export const api = {
    get: pathname => request('GET', pathname),
    post: (pathname, body = {}) => request('POST', pathname, body),
    put: (pathname, body = {}) => request('PUT', pathname, body),
    delete: pathname => request('DELETE', pathname),

    // 查詢工作階段(頁面載入時):已登入就順便記下 CSRF token
    session: async () => { const result = await request('GET', '/api/session'); csrf = result.csrf ?? null; return result; },
    login: async password => { const result = await request('POST', '/api/login', { password }); csrf = result.csrf; return result; },
    logout: async () => { await request('POST', '/api/logout', {}); csrf = null; },

    // 整份下載用的網址:瀏覽器以同源的 GET 帶著 cookie 前往
    csvUrl: (guildId, query) => {
        const params = queryOf(query).toString();
        return `/api/guilds/${guildId}/events.csv${params ? `?${params}` : ''}`;
    }
};

export const guildPath = (guildId, rest = '') => `/api/guilds/${guildId}${rest}`;
export const modulePath = (guildId, moduleId, rest = '') => guildPath(guildId, `/modules/${moduleId}${rest}`);
