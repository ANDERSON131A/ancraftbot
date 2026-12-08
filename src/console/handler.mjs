// handler.mjs — 主控台的 HTTP 處理:純函式 handle(Request) → Response(server.mjs 只負責接上 node:http)
// 主控台是通用外殼:這裡不認識任何功能,只做四件事 ——
//   登入與工作階段(auth.mjs)、靜態檔案(外殼與功能自帶的腳本)、
//   伺服器層級的資料(伺服器清單、模組開關、事件記錄、系統資訊、權限體檢)、
//   把模組頁的請求轉給功能登記在 console 服務裡的規格(設定、記錄、動作、統計)。
// 規則:
//   /api/ 一律回 JSON、不快取;除了登入與查詢工作階段,都要有效的 cookie
//   寫入(POST / PUT / DELETE)另需同源:Origin 必須就是本主控台,並帶著自己工作階段的 CSRF token
//   只綁本機時,Host 也必須是本機位址(擋 DNS 重新綁定)
//   錯誤帶碼回用戶端(fail 的碼 → HTTP 狀態);不是 fail 造出的錯誤一律 500,訊息不外流
// 所有回應帶安全表頭(CSP 禁止內嵌腳本 —— 外殼的程式都在 .js 檔案裡)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_STATUS, errorCode, fail } from '../shared/errors.mjs';
import { SERVER_MODULE, knownGuilds, moduleEnabled, serverSettings, setModuleEnabled } from '../shared/server-settings.mjs';
import { requiredIntents, requiredPermissions } from '../host/requirements.mjs';
import { coreBuild } from '../host/paths.mjs';
import { SESSION_COOKIE, parseCookies } from './auth.mjs';

const CLIENT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'client');
// 請求本文的上限。流程最多 30 個節點、每個回覆 1500 字(中文一個字 3 位元組),最大的流程約 80 KB;
// 上限放在 256 KB,給之後的模組留餘地。server.mjs 的上限要跟這裡一致
const MAX_BODY = 256 * 1024;
const MANAGED = ['version', 'createdAt', 'updatedAt'];

const SECURITY_HEADERS = Object.freeze({
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY'
});
const TYPES = Object.freeze({
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
});

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers }
});
const publicOf = doc => Object.fromEntries(Object.entries(doc ?? {}).filter(([key]) => !MANAGED.includes(key)));
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const parseJson = value => { try { return JSON.parse(value); } catch { return null; } };

// 路由:方法、路徑的規則、處理函式(路徑裡的群組成為引數)
const ROUTES = Object.freeze([
    ['GET', /^\/api\/session$/, 'session'],
    ['POST', /^\/api\/login$/, 'login'],
    ['POST', /^\/api\/logout$/, 'logout'],
    ['GET', /^\/api\/guilds$/, 'guilds'],
    ['GET', /^\/api\/system$/, 'system'],
    ['GET', /^\/api\/invite$/, 'invite'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})$/, 'overview'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/modules$/, 'modules'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/events$/, 'events'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/events\.csv$/, 'eventsCsv'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/permissions$/, 'permissions'],
    ['PUT', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})$/, 'setModule'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})$/, 'module'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/settings$/, 'settingsGet'],
    ['PUT', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/settings$/, 'settingsSet'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/records$/, 'recordsList'],
    ['POST', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/records$/, 'recordsSave'],
    ['DELETE', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/records\/([^/]+)$/, 'recordsRemove'],
    ['POST', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/records\/([^/]+)\/transition$/, 'recordsTransition'],
    ['POST', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/actions\/([A-Za-z][A-Za-z0-9_]{0,39})$/, 'action'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/stats$/, 'stats'],
    ['GET', /^\/api\/guilds\/([0-9]{1,20})\/modules\/([a-z][a-z0-9-]{0,39})\/data$/, 'moduleData']
]);

// CSV 的一格:前後加引號、引號加倍;以 = + - @ 或定位字元開頭的內容前面加 '(試算表不會把它當公式執行)
const csvCell = value => {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
};

/**
 * @param {object} options
 * @param {object}   options.auth        createAuth() 的登入管理器
 * @param {object}   options.store       宿主服務 store
 * @param {object}   options.events      宿主服務 events
 * @param {object}   options.registry    宿主服務 console(模組規格的登記處)
 * @param {object[]} [options.adapters]  接入層(伺服器清單、伺服器描述、邀請連結)
 * @param {object}   [options.kernel]    內核(系統頁的插件清冊)
 * @param {string}   [options.featuresDir] 功能插件目錄(功能自帶的頁面腳本由此提供)
 * @param {boolean}  [options.remote]    允許從別的機器連線(預設只綁本機:Host 必須是本機位址)
 * @param {string[]} [options.groups]    模組清單的群組順序
 * @param {boolean}  [options.dryRun]    目前是否為 dry run(系統頁顯示)
 * @param {number}   [options.startedAt] 啟動時刻(系統頁的運行時間)
 * @param {Function} [options.log]       錯誤日誌
 * @returns {(request: Request) => Promise<Response>}
 */
export function createConsoleHandler({
    auth, store, events, registry, adapters = [], kernel = null, featuresDir = null,
    remote = false, groups = [], dryRun = false, startedAt = Date.now(), log = console.error
} = {}) {
    if (!auth || !store || !registry) throw new Error('createConsoleHandler:必須提供 auth、store、registry');

    // ── 工作階段與同源 ────────────────────────────────────────
    const sessionOf = request => auth.verify(parseCookies(request.headers.get('cookie'))[SESSION_COOKIE]);

    // 寫入請求的同源檢查:Origin 必須就是這個主控台自己的來源(http 或 https 的 Host);
    // 只綁本機時,Host 也必須是本機位址 —— 別的網域把網址解析到 127.0.0.1,帶來的 Host 就不是本機
    const requireSameOrigin = request => {
        const host = new URL(request.url).host;
        if (!remote && !/^(\[::1\]|127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(host)) throw fail('FORBIDDEN', '這個位址不是主控台的本機位址');
        const origin = request.headers.get('origin');
        if (origin !== `http://${host}` && origin !== `https://${host}`) throw fail('FORBIDDEN', '請求不是來自主控台頁面(Origin 不符)');
    };

    // 讀取 JSON 本文:空本文視為 {}、上限 64K 字元、必須是物件
    const readBody = async request => {
        if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) throw fail('VALIDATION', '請求內容超過上限');
        const text = await request.text();
        if (text.length > MAX_BODY) throw fail('VALIDATION', '請求內容超過上限');
        if (text.trim().length === 0) return {};
        const body = parseJson(text);
        if (!isObject(body)) throw fail('VALIDATION', '請求內容必須是 JSON 物件');
        return body;
    };
    const optionalVersion = body => (body.version == null ? null : Number(body.version));

    // 寫入請求的前置:有效的 cookie、同源、CSRF token
    const writeContext = async request => {
        const session = sessionOf(request);
        if (!session) throw fail('UNAUTHORIZED', '請先登入');
        requireSameOrigin(request);
        if (!auth.checkCsrf(session.token, request.headers.get('x-csrf-token'))) throw fail('FORBIDDEN', 'CSRF token 不符,請重新整理頁面後再試');
        return session;
    };
    const envOf = guildId => ({ guildId, actorId: 'console' });

    // ── 伺服器與模組 ──────────────────────────────────────────
    const describeGuild = async guildId => {
        for (const adapter of adapters) {
            if (typeof adapter.describeGuild !== 'function') continue;
            try { const info = await adapter.describeGuild(guildId); if (info) return info; }
            catch { /* 這個接入層不認得這個伺服器:問下一個 */ }
        }
        return null;
    };
    const modulesOf = guildId => {
        const settings = serverSettings(store, guildId);
        return registry.list({ groups }).map(module => ({ ...module, enabled: moduleEnabled(settings, module.pluginId), locked: module.pluginId === SERVER_MODULE }));
    };
    const specOf = moduleId => {
        const spec = registry.get(moduleId);
        if (!spec) throw fail('NOT_FOUND', `沒有「${moduleId}」這個模組`);
        return spec;
    };
    const recordIdOf = raw => {
        let id = raw;
        try { id = decodeURIComponent(raw); } catch { /* 保留原字串,交給下面的形狀檢查 */ }
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw fail('VALIDATION', '記錄的 id 不合法');
        return id;
    };
    const queryInt = (value, fallback, min, max) => {
        if (value == null || value === '') return fallback;
        const number = Number(value);
        if (!Number.isSafeInteger(number) || number < min || number > max) throw fail('VALIDATION', `參數超出範圍(${value})`);
        return number;
    };
    // 篩選條件:空字串等同沒給
    const queryText = (params, name) => params.get(name) || null;

    // ── 各路由 ────────────────────────────────────────────────
    const actions = {
        async session(request) {
            const session = sessionOf(request);
            return json({ authenticated: Boolean(session), csrf: session?.csrf ?? null, expiresAt: session?.expiresAt ?? null });
        },

        async login(request) {
            requireSameOrigin(request);
            const body = await readBody(request);
            const result = auth.login(body.password);
            if (!result.ok) {
                const locked = result.reason === 'locked';
                return json({ error: { code: locked ? 'RATE_LIMITED' : 'UNAUTHORIZED', message: locked ? '登入失敗次數過多,請稍後再試' : '通關密語不正確', retryAfterMs: result.retryAfterMs } },
                    locked ? 429 : 401, locked ? { 'Retry-After': String(Math.ceil(result.retryAfterMs / 1000)) } : {});
            }
            return json({ ok: true, csrf: result.csrf, expiresAt: result.expiresAt }, 200, { 'Set-Cookie': auth.cookie(result.token) });
        },

        async logout(request) {
            const session = await writeContext(request);
            auth.logout(session.token);
            return json({ ok: true }, 200, { 'Set-Cookie': auth.clearCookie() });
        },

        async guilds(request) {
            await readGuard(request);
            const seen = new Map();
            for (const adapter of adapters) {
                for (const guild of adapter.listGuilds?.() ?? []) {
                    seen.set(String(guild.id), { id: String(guild.id), name: guild.name ?? null, memberCount: guild.memberCount ?? null, online: true });
                }
            }
            for (const id of knownGuilds(store)) {
                if (!seen.has(id)) seen.set(id, { id, name: null, memberCount: null, online: false });
            }
            return json({ guilds: [...seen.values()] });
        },

        async overview(request, guildId) {
            await readGuard(request);
            const [guild, settings] = [await describeGuild(guildId), serverSettings(store, guildId)];
            return json({
                guild,
                settings: publicOf(settings),
                version: settings.version ?? 0,
                modules: modulesOf(guildId),
                recent: events.query(guildId, { limit: 8 }).events
            });
        },

        async modules(request, guildId) {
            await readGuard(request);
            return json({ modules: modulesOf(guildId) });
        },

        async setModule(request, guildId, moduleId) {
            await writeContext(request);
            const { enabled } = await readBody(request);
            if (typeof enabled !== 'boolean') throw fail('VALIDATION', 'enabled 必須是 true 或 false');
            specOf(moduleId);
            if (moduleId === SERVER_MODULE) throw fail('VALIDATION', '伺服器設定不能關掉');
            await setModuleEnabled(store, guildId, moduleId, enabled);
            await events.add(guildId, { module: SERVER_MODULE, kind: enabled ? 'module.enabled' : 'module.disabled', title: `${enabled ? '啟用' : '停用'}模組:${registry.get(moduleId).title}`, actorId: 'console' });
            return json({ ok: true, enabled });
        },

        // 模組頁需要的規格資料(處理函式不外流:只留外殼渲染要用的純資料)
        async module(request, guildId, moduleId) {
            await readGuard(request);
            const spec = specOf(moduleId);
            return json({
                module: {
                    pluginId: spec.pluginId, title: spec.title, group: spec.group, description: spec.description ?? '',
                    enabled: moduleEnabled(serverSettings(store, guildId), moduleId), locked: moduleId === SERVER_MODULE,
                    settings: spec.settings ? { fields: spec.settings.fields } : null,
                    records: spec.records ? { name: spec.records.name, description: spec.records.description, fields: spec.records.fields, statuses: spec.records.statuses, transitions: spec.records.transitions } : null,
                    actions: Object.entries(spec.actions).map(([key, action]) => ({ key, label: action.label, confirm: action.confirm, fields: action.fields })),
                    custom: spec.custom,
                    hasStats: spec.stats !== null
                }
            });
        },

        async settingsGet(request, guildId, moduleId) {
            await readGuard(request);
            const { settings } = specOf(moduleId);
            if (!settings) throw fail('NOT_FOUND', '這個模組沒有設定頁');
            return json(await settings.get(envOf(guildId)));
        },

        async settingsSet(request, guildId, moduleId) {
            await writeContext(request);
            const { settings } = specOf(moduleId);
            if (!settings?.set) throw fail('NOT_FOUND', '這個模組沒有設定頁');
            const body = await readBody(request);
            if (!isObject(body.values)) throw fail('VALIDATION', 'values 必須是物件');
            return json(await settings.set(envOf(guildId), body.values, { version: optionalVersion(body) }));
        },

        async recordsList(request, guildId, moduleId) {
            await readGuard(request);
            const url = new URL(request.url);
            const { records } = specOf(moduleId);
            if (!records) throw fail('NOT_FOUND', '這個模組沒有管理頁');
            const status = queryText(url.searchParams, 'status');
            if (status != null && !records.statuses.includes(status)) throw fail('VALIDATION', '狀態不存在');
            return json(await records.list(envOf(guildId), {
                status, q: queryText(url.searchParams, 'q'), before: queryText(url.searchParams, 'before'), limit: queryInt(url.searchParams.get('limit'), 50, 1, 100)
            }));
        },

        async recordsSave(request, guildId, moduleId) {
            await writeContext(request);
            const { records } = specOf(moduleId);
            if (!records?.save) throw fail('NOT_FOUND', '這個模組沒有管理頁');
            const body = await readBody(request);
            if (!isObject(body.record)) throw fail('VALIDATION', 'record 必須是物件');
            return json(await records.save(envOf(guildId), body.record, { version: optionalVersion(body) }));
        },

        async recordsRemove(request, guildId, moduleId, raw) {
            await writeContext(request);
            const { records } = specOf(moduleId);
            if (!records?.remove) throw fail('NOT_FOUND', '這個模組沒有管理頁');
            return json(await records.remove(envOf(guildId), recordIdOf(raw)));
        },

        async recordsTransition(request, guildId, moduleId, raw) {
            await writeContext(request);
            const { records } = specOf(moduleId);
            if (!records?.transition) throw fail('NOT_FOUND', '這個模組沒有管理頁');
            const body = await readBody(request);
            if (typeof body.to !== 'string') throw fail('VALIDATION', 'to 必須是狀態名稱');
            return json(await records.transition(envOf(guildId), recordIdOf(raw), body.to, { version: optionalVersion(body) }));
        },

        async action(request, guildId, moduleId, key) {
            await writeContext(request);
            const action = specOf(moduleId).actions[key];
            if (!action) throw fail('NOT_FOUND', '沒有這個動作');
            const body = await readBody(request);
            const result = await action.run(envOf(guildId), isObject(body.values) ? body.values : {});
            return json(result ?? { ok: true });
        },

        async stats(request, guildId, moduleId) {
            await readGuard(request);
            const spec = specOf(moduleId);
            return json({ stats: spec.stats ? await spec.stats(envOf(guildId)) : [] });
        },

        // 功能自帶的唯讀資料(例:分析的每日計數,給趨勢圖的腳本畫圖)
        async moduleData(request, guildId, moduleId) {
            await readGuard(request);
            const spec = specOf(moduleId);
            if (typeof spec.data !== 'function') throw fail('NOT_FOUND', '這個功能沒有提供資料');
            return json({ data: await spec.data(envOf(guildId)) });
        },

        async events(request, guildId) {
            await readGuard(request);
            const params = new URL(request.url).searchParams;
            return json(events.query(guildId, {
                module: queryText(params, 'module'), q: queryText(params, 'q'), before: queryText(params, 'before'), limit: queryInt(params.get('limit'), 25, 1, 100)
            }));
        },

        async eventsCsv(request, guildId) {
            await readGuard(request);
            const params = new URL(request.url).searchParams;
            const module = params.get('module');
            const q = params.get('q');
            let rows = events.all(guildId);
            if (module) rows = rows.filter(event => event.module === module);
            if (q) rows = rows.filter(event => event.title.includes(q) || String(event.detail ?? '').includes(q));
            const time = at => new Date(at).toISOString();
            const lines = [['#', '時間', '模組', '種類', '標題', '細節', '操作者', '對象'].map(csvCell).join(',')];
            for (const event of rows) lines.push([event.id, time(event.at), event.module, event.kind, event.title, event.detail, event.actorId, event.targetId].map(csvCell).join(','));
            // BOM:試算表軟體才會以 UTF-8 開啟
            return new Response('\uFEFF' + lines.join('\r\n'), { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="events.csv"', 'Cache-Control': 'no-store', ...SECURITY_HEADERS } });
        },

        // 權限體檢:已啟用的模組需要哪些權限與特權 intent、機器人目前缺什麼
        async permissions(request, guildId) {
            await readGuard(request);
            const enabled = modulesOf(guildId).filter(item => item.enabled).map(item => item.pluginId);
            const guild = await describeGuild(guildId);
            const bot = guild?.permissions ?? [];
            const required = requiredPermissions(enabled);
            return json({
                guild: guild ? { id: guild.id, name: guild.name } : { id: guildId, name: null },
                bot: [...bot], required,
                missing: required.filter(name => !bot.includes(name)),
                intents: requiredIntents(enabled)
            });
        },

        async invite(request) {
            await readGuard(request);
            const wanted = String(new URL(request.url).searchParams.get('modules') ?? '').split(',').filter(Boolean);
            const adapter = adapters.find(item => typeof item.inviteUrl === 'function');
            if (!adapter) throw fail('UNAVAILABLE', '沒有支援邀請連結的平台');
            const permissions = requiredPermissions(wanted);
            return json({ url: await adapter.inviteUrl(permissions), permissions });
        },

        async system(request) {
            await readGuard(request);
            return json({
                kernel: { build: coreBuild() },
                node: process.version, platform: process.platform, uptime: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
                dryRun, remote,
                plugins: kernel?.plugins.list().map(({ id, ancp, version, description, endpoints, gates }) => ({ id, ancp, version, description, endpoints: endpoints.length, gates: gates.length })) ?? [],
                platforms: adapters.map(adapter => adapter.platform),
                store: store.stats(), sessions: auth.size()
            });
        }
    };
    // 讀取也要登入(主控台的資料都是管理用的);讀取不改變任何東西,所以不要求 Origin 與 CSRF
    const readGuard = async request => {
        if (!sessionOf(request)) throw fail('UNAUTHORIZED', '請先登入');
    };

    // ── 靜態檔案 ──────────────────────────────────────────────
    const sendFile = (file, type) => {
        let body;
        try { body = fs.readFileSync(file); } catch { throw fail('NOT_FOUND', '沒有這個檔案'); }
        return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SECURITY_HEADERS } });
    };
    // target 必須在 base 之下(擋 ../ 的路徑穿越)
    const inside = (base, target) => {
        const relative = path.relative(base, target);
        return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    };
    const staticGet = (method, pathname) => {
        if (method !== 'GET' && method !== 'HEAD') throw fail('NOT_FOUND', '沒有這個路徑');
        let decoded = pathname;
        try { decoded = decodeURIComponent(pathname); } catch { throw fail('NOT_FOUND', '路徑不合法'); }
        if (decoded === '/' || decoded === '/index.html') return sendFile(path.join(CLIENT_DIR, 'index.html'), TYPES['.html']);
        const asset = /^\/(?:assets\/)?([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(decoded);
        if (asset) {
            const file = path.join(CLIENT_DIR, asset[1]);
            const type = TYPES[path.extname(asset[1])];
            if (type && inside(CLIENT_DIR, file)) return sendFile(file, type);
        }
        // 功能自帶的頁面腳本:/features/<模組>/<檔名>.js(或 .mjs)→ 功能插件目錄裡該模組的資料夾。
        // .mjs 讓同一份純邏輯(例:流程的驗證與執行)同時給 Node 的插件與瀏覽器裡的頁面使用
        const custom = /^\/features\/([a-z][a-z0-9-]{0,39})\/([A-Za-z0-9][A-Za-z0-9._-]{0,63}\.m?js)$/.exec(decoded);
        if (custom && featuresDir) {
            const file = path.join(featuresDir, custom[1], custom[2]);
            if (inside(path.join(featuresDir, custom[1]), file)) return sendFile(file, TYPES['.js']);
        }
        throw fail('NOT_FOUND', '沒有這個檔案');
    };

    const errorResponse = error => {
        const code = errorCode(error);
        if (code === 'INTERNAL') log(`[console] 處理失敗:${error?.stack ?? error}`);
        const message = code === 'INTERNAL' ? '主控台處理時發生錯誤(詳見終端機日誌)' : error.message;
        return json({ error: { code, message, ...(code === 'CONFLICT' && Number.isSafeInteger(error.version) ? { version: error.version } : {}) } }, ERROR_STATUS[code] ?? 500);
    };

    return async function handle(request) {
        try {
            const url = new URL(request.url);
            const method = String(request.method ?? 'GET').toUpperCase();
            if (!url.pathname.startsWith('/api/')) return staticGet(method, url.pathname);
            for (const [verb, pattern, name] of ROUTES) {
                if (verb !== method) continue;
                const match = url.pathname.match(pattern);
                if (!match) continue;
                return await actions[name](request, ...match.slice(1));
            }
            throw fail('NOT_FOUND', '沒有這個路徑');
        } catch (error) {
            return errorResponse(error);
        }
    };
}
