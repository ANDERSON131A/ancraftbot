// errors.mjs — 帶錯誤碼的錯誤(宿主服務、功能插件與主控台共用的詞彙)
// 任何一層拋出 fail(碼, 訊息):插件據此分支,主控台據此映射 HTTP 狀態。
// 碼是契約、訊息是給人看的 —— 呼叫端只比對碼

// 主控台映射到 HTTP 狀態的對照;不在表上的碼一律 500(內部錯誤,訊息不外流)
export const ERROR_STATUS = Object.freeze({
    VALIDATION: 400,
    UNAUTHORIZED: 401,
    FORBIDDEN: 403,
    NOT_FOUND: 404,
    CONFLICT: 409,
    RATE_LIMITED: 429,
    UNAVAILABLE: 503,
    UPSTREAM: 502
});

export function fail(code, message, extra = {}) {
    return Object.assign(new Error(message), { code, ...extra });
}

// 不是 fail() 造出的錯誤(例如插件自己拋的 TypeError):一律當成內部錯誤,訊息不外流
export function errorCode(error) {
    return typeof error?.code === 'string' && error.code in ERROR_STATUS ? error.code : 'INTERNAL';
}
