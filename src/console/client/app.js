// app.js — 主控台外殼:登入、伺服器選擇、總覽、功能總覽、事件記錄、系統頁,以及依規格渲染的通用模組頁
// 單頁應用,以 # 後面的路徑導覽(主控台只有一個 HTML)。功能插件不必知道自己會被怎麼渲染 ——
// 它們只向主控台登記規格(欄位、狀態、轉移、動作),這裡的通用頁面據此組出介面;
// 外殼渲染不了的頁面(節點編輯器、圖表)由功能自帶腳本,在「自訂」頁籤掛載。
// 來自伺服器的內容一律經 el() 以 textContent 呈現(見 ui.js)

import { api, guildPath, modulePath, queryOf, SESSION_EXPIRED } from './api.js';
import {
    ADMIN_LABELS, LANGUAGE_LABELS, badge, clear, confirmDialog, displayValue, el, fieldLabeled, formDialog, formValues,
    formatTime, formatUptime, groupModules, permissionLabel, recordTitle, statCards, textDialog, titleField, toast
} from './ui.js';

const app = document.getElementById('app');
const nav = document.getElementById('nav');
const picker = document.getElementById('guild-picker');
const state = { session: null, guildId: null, guild: null, modules: [] };
let visit = 0;                 // 每次導覽遞增:還沒收尾的上一頁渲染就此作廢
let teardowns = [];            // 頁面離開時要收掉的東西(自訂頁籤的腳本、計時器)

// ── 導覽 ─────────────────────────────────────────────────────
const ROUTES = [
    [/^\/$/, (match, query, mine) => homePage(mine)],
    [/^\/g\/([0-9]{1,20})$/, ([, guildId], query, mine) => overviewPage(guildId, mine)],
    [/^\/g\/([0-9]{1,20})\/modules$/, ([, guildId], query, mine) => modulesPage(guildId, mine)],
    [/^\/g\/([0-9]{1,20})\/events$/, ([, guildId], query, mine) => eventsPage(guildId, query, mine)],
    [/^\/g\/([0-9]{1,20})\/system$/, ([, guildId], query, mine) => systemPage(guildId, mine)],
    [/^\/g\/([0-9]{1,20})\/m\/([a-z][a-z0-9-]{0,39})$/, ([, guildId, moduleId], query, mine) => modulePage(guildId, moduleId, query, mine)]
];

async function navigate() {
    const mine = ++visit;
    for (const teardown of teardowns.splice(0)) { try { teardown(); } catch { /* 上一頁的收尾失敗不影響這一頁 */ } }
    const hash = location.hash.replace(/^#/, '') || '/';
    const at = hash.indexOf('?');
    const path = at === -1 ? hash : hash.slice(0, at);
    const query = new URLSearchParams(at === -1 ? '' : hash.slice(at + 1));
    clear(nav);
    picker.replaceChildren();
    try {
        if (!state.session) state.session = await api.session();
        document.getElementById('logout').hidden = !state.session.authenticated;
        if (!state.session.authenticated) return loginView();
        const route = ROUTES.find(([pattern]) => pattern.test(path));
        if (!route) { location.hash = '#/'; return; }   // 不認得的路徑:回首頁
        await route[1](route[0].exec(path), query, mine);
    } catch (error) {
        if (mine !== visit) return;
        if (error.status === 401) return sessionExpired();
        errorView(error);
    }
}

// 工作階段失效:回到登入頁,網址上的路徑留著(重新登入後回到原本的頁面)。
// 頁面裡各個自行載入資料的區塊(清單、設定表單)攔不到這裡,所以 API 層也會廣播同一件事
function sessionExpired() {
    if (state.session?.authenticated === false) return;
    state.session = { authenticated: false };
    visit += 1;
    document.getElementById('logout').hidden = true;
    loginView('工作階段已到期,請重新登入。');
}
window.addEventListener(SESSION_EXPIRED, sessionExpired);

const page = (...children) => { clear(app).append(...children); return app; };

// 頂端導覽掛上某個伺服器的四個頁面
function guildFrame(guildId, active) {
    state.guildId = guildId;
    const items = [['', '總覽'], ['/modules', '功能總覽'], ['/events', '事件記錄'], ['/system', '系統']];
    nav.append(...items.map(([suffix, label]) => el('a', { href: `#/g/${guildId}${suffix}`, class: `nav-link${suffix === active ? ' active' : ''}` }, label)));
    picker.append(el('a', { href: '#/', class: 'link' }, '切換伺服器'));
}

// 伺服器的頻道與身分組(表單的頻道、身分組欄位要用的真正資料)、已登記的模組(管理權限的對照表要用的對象);順帶備妥模組清單
async function guildContext(guildId) {
    if (state.guildId !== guildId || !state.guild) {
        const data = await api.get(guildPath(guildId));
        if (state.guildId !== guildId) return { channels: [], roles: [], modules: [] };      // 使用者已經換頁
        state.guild = data.guild ?? { channels: [], roles: [] };
        state.modules = data.modules;
    }
    return { channels: state.guild.channels ?? [], roles: state.guild.roles ?? [], modules: state.modules };
}
const moduleName = id => state.modules.find(module => module.pluginId === id)?.title ?? id;

// ── 登入、選擇伺服器 ─────────────────────────────────────────
function loginView(message = '') {
    const input = el('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true, autofocus: true, 'aria-label': '通關密語' });
    const error = el('p', { class: 'banner', hidden: message === '', text: message });
    const form = el('form', { class: 'form' },
        el('label', { class: 'field' }, el('span', { class: 'field-label', text: '通關密語' }), input),
        error,
        el('button', { type: 'submit', class: 'btn btn-primary btn-wide' }, '登入'));
    form.addEventListener('submit', async event => {
        event.preventDefault();
        input.disabled = true;
        try {
            await api.login(input.value);
            state.session = { authenticated: true };
            document.getElementById('logout').hidden = false;
            navigate();               // 網址上原本的路徑留著:直接回到要去的頁面(首頁、伺服器選擇,或到期前正在看的頁面)
        } catch (problem) {
            // 暫拒期間伺服器會告知還要等多久
            const wait = Number(problem.retryAfterMs) > 0 ? `${problem.message}(約 ${Math.ceil(problem.retryAfterMs / 1000)} 秒後可以再試)` : problem.message;
            error.hidden = false;
            error.textContent = wait;
            input.value = '';
            input.disabled = false;
            input.focus();
        }
    });
    page(el('div', { class: 'login' }, el('div', { class: 'card login-card' },
        el('h1', { text: '社群機器人 主控台' }),
        el('p', { class: 'muted', text: '以 .env 裡的 CONSOLE_PASSWORD 登入。' }),
        form)));
}

function errorView(error) {
    page(el('div', { class: 'stack' }, el('div', { class: 'page-head' }, el('h1', { text: '出了點問題' })),
        el('p', { class: 'banner', text: error.message ?? String(error) }),
        el('a', { class: 'btn', href: '#/' }, '回到首頁')));
}

async function homePage(mine) {
    const { guilds } = await api.get('/api/guilds');
    if (mine !== visit) return;
    state.guildId = null;
    const list = el('div', { class: 'grid' }, guilds.map(guild => el('a', { class: 'card guild', href: `#/g/${guild.id}` },
        el('strong', { text: guild.name ?? `伺服器 ${guild.id}` }),
        el('span', { class: 'muted', text: guild.online ? `${guild.memberCount ?? '—'} 位成員` : '機器人目前不在這個伺服器裡(或尚未連線)' }))));
    if (guilds.length === 0) {
        list.append(el('p', { class: 'muted', text: '還沒有任何伺服器:把機器人加進伺服器後,這裡就會出現。' }));
        try {
            const { url } = await api.get('/api/invite');
            if (mine !== visit) return;
            list.append(el('a', { class: 'btn btn-primary', href: url, target: '_blank', rel: 'noopener noreferrer' }, '邀請機器人(基本權限)'));
        } catch (error) { toast(error.message, 'err'); }
    }
    page(el('div', { class: 'page-head' }, el('h1', { text: '選擇伺服器' }),
        el('p', { class: 'muted', text: '設定、功能與事件記錄都以伺服器為單位。' })), list);
}

// ── 模組方格(總覽與功能總覽共用)─────────────────────────────────
function switchFor(module, guildId, onChanged = null) {
    const input = el('input', { type: 'checkbox', class: 'switch', checked: module.enabled, 'aria-label': `啟用${module.title}` });
    const text = el('span', { 'aria-hidden': 'true', text: module.enabled ? '啟用中' : '已停用' });
    input.addEventListener('change', async () => {
        input.disabled = true;
        try {
            await api.put(modulePath(guildId, module.pluginId), { enabled: input.checked });
            module.enabled = input.checked;
            text.textContent = module.enabled ? '啟用中' : '已停用';
            input.closest('.module')?.classList.toggle('is-off', !module.enabled);
            toast(module.enabled ? `已啟用「${module.title}」` : `已停用「${module.title}」`, 'ok');
            onChanged?.(module.enabled);
        } catch (error) {
            input.checked = module.enabled;
            toast(error.message, 'err');
        }
        input.disabled = false;
    });
    return el('label', { class: 'switch-wrap' }, input, text);
}

function moduleGrid(modules, guildId) {
    return el('div', { class: 'groups' }, groupModules(modules).map(group => el('section', { class: 'group' },
        el('h3', { text: group.group }),
        el('div', { class: 'grid' }, group.modules.map(module => el('div', { class: `module${module.enabled ? '' : ' is-off'}` },
            el('a', { class: 'module-link', href: `#/g/${guildId}/m/${module.pluginId}` },
                el('strong', { text: module.title }),
                module.description ? el('span', { class: 'muted', text: module.description }) : null),
            el('div', { class: 'module-side' }, module.locked ? badge('必備') : switchFor(module, guildId))))))));
}

async function overviewPage(guildId, mine) {
    guildFrame(guildId, '');
    const [data, context] = await Promise.all([api.get(guildPath(guildId)), guildContext(guildId)]);
    if (mine !== visit) return;
    state.guildId = guildId;
    state.guild = data.guild ?? state.guild;
    state.modules = data.modules;
    const settings = data.settings;
    const channelName = id => (context.channels.find(channel => String(channel.id) === String(id))?.name ?? `頻道 ${id}`);
    const enabled = data.modules.filter(module => module.enabled).length;
    page(
        el('section', { class: 'page-head' },
            el('h1', { text: data.guild?.name ?? `伺服器 ${guildId}` }),
            el('p', { class: 'muted', text: data.guild
                ? `${data.guild.memberCount ?? '—'} 位成員 · ${LANGUAGE_LABELS[settings.language] ?? settings.language} · 時區 ${settings.timezone}`
                : '機器人目前不在這個伺服器裡(或尚未連線):仍可編輯設定,功能要在機器人加入後才會生效。' })),
        statCards([
            ['啟用的功能', `${enabled} / ${data.modules.length}`],
            ['管理模式', ADMIN_LABELS[settings.adminMode] ?? settings.adminMode],
            ['管理通知頻道', settings.notifyChannel ? channelName(settings.notifyChannel) : '未設定'],
            ['伺服器設定', `第 ${data.version} 版`]
        ]),
        el('section', { class: 'card' }, el('a', { class: 'link', href: `#/g/${guildId}/m/settings` }, '語言、時區、管理模式與各模組的管理權限 → 伺服器設定')),
        el('section', { class: 'card' }, el('h2', { text: '功能' }), moduleGrid(data.modules, guildId)),
        el('section', { class: 'card' },
            el('div', { class: 'card-head' }, el('h2', { text: '近期事件' }), el('a', { class: 'link', href: `#/g/${guildId}/events` }, '全部 →')),
            el('div', { class: 'table-wrap' }, eventsTable(data.recent))));
}

async function modulesPage(guildId, mine) {
    guildFrame(guildId, '/modules');
    const { modules } = await api.get(guildPath(guildId, '/modules'));
    if (mine !== visit) return;
    state.modules = modules;
    page(el('section', { class: 'page-head' }, el('h1', { text: '功能總覽' }),
        el('p', { class: 'muted', text: '點功能進入它的頁面;右側的開關決定這個功能在伺服器裡啟不啟用。' })), moduleGrid(modules, guildId));
}

// ── 事件記錄(獨立頁與模組頁共用)────────────────────────────────
function eventsTable(events) {
    if (events.length === 0) return el('p', { class: 'muted', text: '沒有符合的事件。' });
    return el('table', {},
        el('thead', {}, el('tr', {}, ['#', '時間', '模組', '種類', '標題', '細節', '操作者'].map(label => el('th', { text: label })))),
        el('tbody', {}, events.map(event => el('tr', {},
            el('td', { class: 'muted', text: `#${event.id}` }),
            el('td', { class: 'nowrap', text: formatTime(event.at, { seconds: true }) }),
            el('td', { text: moduleName(event.module) }),
            el('td', { class: 'muted', text: event.kind }),
            el('td', {}, el('span', { class: 'cell-title', text: event.title })),
            el('td', { class: 'muted detail', text: event.detail || '—' }),
            el('td', { class: 'muted', text: event.actorId ?? '系統' })))));
}

function eventBrowser(container, guildId, { fixedModule = '', mine, initialQuery = '' } = {}) {
    const filter = { module: fixedModule, q: initialQuery };
    const rows = [];
    const table = el('div', { class: 'table-wrap' });
    const moreButton = el('button', { type: 'button', class: 'btn', hidden: true, onclick: () => load(false) }, '載入更多');
    const search = el('input', { type: 'search', value: initialQuery, placeholder: '搜尋標題或細節…', 'aria-label': '搜尋事件' });
    let timer = null;
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { filter.q = search.value.trim(); load(true); }, 250); });
    const exportLink = el('a', { class: 'btn', download: 'events.csv' }, '匯出 CSV');
    const toolbar = el('div', { class: 'toolbar' });
    let select = null;
    if (!fixedModule) {
        select = el('select', { 'aria-label': '依模組篩選' }, el('option', { value: '' }, '全部模組'),
            ...state.modules.map(module => el('option', { value: module.pluginId }, module.title)));
        select.addEventListener('change', () => { filter.module = select.value; load(true); });
        toolbar.append(select);
    }
    toolbar.append(search, exportLink);
    container.append(toolbar, table, el('div', { class: 'more' }, moreButton));
    // 事件可能來自已經不在模組清單裡的來源(移除的插件、內部服務):出現了就補一個選項,讓它篩選得到
    const ensureOption = moduleId => {
        if (!select || moduleId == null || [...select.options].some(option => option.value === moduleId)) return;
        select.append(el('option', { value: moduleId }, moduleName(moduleId)));
    };

    let more = false;
    const render = () => {
        moreButton.hidden = !(rows.length > 0 && more);
        clear(table).append(eventsTable(rows));
    };
    const load = async reset => {
        const params = queryOf({ limit: '25', ...filter, ...(!reset && rows.length > 0 ? { before: rows.at(-1).id } : {}) });
        exportLink.href = api.csvUrl(guildId, filter);
        try {
            const data = await api.get(`${guildPath(guildId, '/events')}?${params}`);
            if (mine !== visit) return;
            if (reset) rows.length = 0;
            rows.push(...data.events);
            for (const event of data.events) ensureOption(event.module);
            more = data.more;
            render();
        } catch (error) { if (mine === visit) toast(error.message, 'err'); }
    };
    load(true);
    return container;
}

async function eventsPage(guildId, query, mine) {
    guildFrame(guildId, '/events');
    await guildContext(guildId);
    if (mine !== visit) return;
    page(el('section', { class: 'page-head' }, el('h1', { text: '事件記錄' }),
        el('p', { class: 'muted', text: '設定變更、管理操作、平台動作的結果:發生過的事查得到,誰做的也留得住。每個伺服器保留最近 500 則。' })),
        eventBrowser(el('section', { class: 'card' }), guildId, { mine, initialQuery: query.get('q') ?? '' }));
}

// ── 通用模組頁 ───────────────────────────────────────────────
async function runAction(guildId, module, action, context) {
    let values = {};
    if (action.fields.length > 0) {
        values = await formDialog({ title: action.label, fields: action.fields, context, submit: '下一步' });
        if (!values) return;
    }
    if (action.confirm && !(await confirmDialog({ title: action.label, message: action.confirm, confirm: action.label, danger: true }))) return;
    try {
        const result = await api.post(modulePath(guildId, module.pluginId, `/actions/${action.key}`), { values });
        toast(result?.message ?? '已完成', 'ok');
    } catch (error) { toast(error.message, 'err'); }
}

// 版本不符(409):保留使用者的草稿,讓他選擇載入伺服器上的版本,或以草稿覆蓋
function conflictBanner(serverVersion, { loadServer, overwrite }) {
    const banner = el('div', { class: 'banner warn' });
    banner.append(
        el('p', {}, '這份資料剛被別人改過(', el('strong', { text: `伺服器上是第 ${serverVersion} 版` }), ')。你的內容還在,請選擇:'),
        el('div', { class: 'btn-row' },
            el('button', { type: 'button', class: 'btn', onclick: loadServer }, '載入伺服器上的版本'),
            el('button', { type: 'button', class: 'btn btn-danger', onclick: overwrite }, '以我的內容覆蓋')));
    return banner;
}

const PANELS = {
    async overview(panel, guildId, module, mine) {
        const [{ stats }, context] = await Promise.all([api.get(modulePath(guildId, module.pluginId, '/stats')), guildContext(guildId)]);
        if (mine !== visit) return;
        if (stats.length > 0) panel.append(statCards(stats.map(item => [item.label, String(item.value)])));
        if (module.actions.length > 0) {
            panel.append(el('section', { class: 'card' },
                el('h2', { text: '動作' }),
                el('p', { class: 'muted', text: '按鈕會真的對伺服器生效;需要參數的動作會先跳出表單。' }),
                el('div', { class: 'btn-row' }, module.actions.map(action => el('button', {
                    type: 'button', class: 'btn', onclick: () => runAction(guildId, module, action, context) }, action.label)))));
        }
        if (stats.length === 0 && module.actions.length === 0) panel.append(el('p', { class: 'muted', text: '這個模組沒有概覽內容,請看其他頁籤。' }));
    },

    async records(panel, guildId, module, mine) {
        const spec = module.records;
        const context = await guildContext(guildId);
        if (mine !== visit) return;
        const rows = [];
        let more = false;
        const table = el('div', { class: 'table-wrap' });
        const moreButton = el('button', { type: 'button', class: 'btn', hidden: true, onclick: () => load(false) }, '載入更多');
        const filter = { status: '', q: '' };
        const statusSelect = el('select', { 'aria-label': '依狀態篩選' }, el('option', { value: '' }, '全部狀態'),
            ...spec.statuses.map(status => el('option', { value: status }, status)));
        statusSelect.addEventListener('change', () => { filter.status = statusSelect.value; load(true); });
        const search = el('input', { type: 'search', placeholder: '搜尋…', 'aria-label': `搜尋${spec.name}` });
        let timer = null;
        search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { filter.q = search.value.trim(); load(true); }, 250); });
        const create = el('button', { type: 'button', class: 'btn btn-primary', onclick: () => edit(null) }, `新增${spec.name}`);
        panel.append(el('div', { class: 'toolbar' }, statusSelect, search, create), table, el('div', { class: 'more' }, moreButton));
        // 第一欄已經是記錄的標題:標題欄位不再重複一欄
        const title = titleField(spec.fields);
        const columns = spec.fields.filter(field => field !== title);

        const rowOf = record => {
            const steps = spec.transitions.filter(step => step.from === record.status)
                .map(step => el('button', { type: 'button', class: 'btn btn-small', onclick: () => transition(record, step) }, step.label));
            return el('tr', {},
                el('td', {}, el('span', { class: 'cell-title', text: recordTitle(record, spec.fields) }), el('div', { class: 'muted small', text: `#${record.id}` })),
                ...columns.map(field => el('td', {}, displayValue(field, record[field.key], context))),
                el('td', {}, badge(record.status)),
                el('td', { class: 'muted nowrap', text: formatTime(record.updatedAt) }),
                el('td', { class: 'row-actions' }, ...steps,
                    el('button', { type: 'button', class: 'btn btn-small', onclick: () => edit(record) }, '編輯'),
                    el('button', { type: 'button', class: 'btn btn-small btn-ghost', onclick: () => remove(record) }, '刪除')));
        };
        const render = () => {
            moreButton.hidden = !(rows.length > 0 && more);
            clear(table).append(rows.length === 0 ? el('p', { class: 'muted', text: '沒有符合的記錄。' }) : el('table', {},
                el('thead', {}, el('tr', {}, [spec.name, ...columns.map(field => field.label), '狀態', '最後更新', '操作'].map(label => el('th', { text: label })))),
                el('tbody', {}, rows.map(rowOf))));
        };
        const load = async reset => {
            try {
                // 空的篩選條件不進網址
                const params = queryOf({ ...filter, ...(!reset && rows.length > 0 ? { before: rows.at(-1).id } : {}) });
                const data = await api.get(`${modulePath(guildId, module.pluginId, '/records')}?${params}`);
                if (mine !== visit) return;
                if (reset) rows.length = 0;
                rows.push(...data.records);
                more = data.more;
                render();
            } catch (error) { if (mine === visit) toast(error.message, 'err'); }
        };
        const refresh = () => load(true);
        async function transition(record, step) {
            const title = recordTitle(record, spec.fields);
            if (!(await confirmDialog({ title: `${step.label}:${title}`, message: `狀態會從「${record.status}」變為「${step.to}」。`, confirm: step.label }))) return;
            try {
                await api.post(modulePath(guildId, module.pluginId, `/records/${encodeURIComponent(record.id)}/transition`), { to: step.to, version: record.version });
                toast(`${step.label}完成`, 'ok');
            } catch (error) { toast(error.message, 'err'); }
            refresh();
        }
        async function edit(record) {
            const values = await formDialog({
                title: record ? `編輯:${recordTitle(record, spec.fields)}` : `新增:${spec.name}`, fields: spec.fields, values: record ?? {}, context, submit: record ? '儲存' : '建立'
            });
            if (!values) return;
            try {
                await api.post(modulePath(guildId, module.pluginId, '/records'), { record: { ...values, ...(record ? { id: record.id } : {}) }, version: record?.version ?? null });
                toast('已儲存', 'ok');
            } catch (error) {
                // 版本不符:草稿不被覆蓋。資料已重新載入,使用者可以重新編輯
                toast(error.code === 'CONFLICT' ? '這筆資料剛被別人改過:已重新載入最新版本,請重新編輯' : error.message, 'err');
            }
            refresh();
        }
        async function remove(record) {
            if (!(await confirmDialog({ title: `刪除:${recordTitle(record, spec.fields)}`, message: '刪除後無法復原。', confirm: '刪除', danger: true }))) return;
            try {
                await api.delete(modulePath(guildId, module.pluginId, `/records/${encodeURIComponent(record.id)}`));
                toast('已刪除', 'ok');
            } catch (error) { toast(error.message, 'err'); }
            refresh();
        }
        await load(true);
    },

    async settings(panel, guildId, module, mine) {
        const fields = module.settings.fields;
        const [data, context] = await Promise.all([api.get(modulePath(guildId, module.pluginId, '/settings')), guildContext(guildId)]);
        if (mine !== visit) return;
        const path = modulePath(guildId, module.pluginId, '/settings');
        let base = data.version;                      // 送出時帶的版本:儲存成功後跟著前進
        const form = el('form', { class: 'form' });
        const notices = el('div');                 // 版本不符的說明與選項(表單本身保留:草稿不動)
        const fill = current => {
            clear(notices);
            clear(form).append(...fields.map(field => fieldLabeled(field, current.values[field.key], context)),
                el('div', { class: 'form-actions' }, el('button', { type: 'submit', class: 'btn btn-primary' }, '儲存')));
            base = current.version;
        };
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const draft = formValues(form, fields);
            try {
                const saved = await api.put(path, { values: draft, version: base });
                fill(saved);
                toast('已儲存', 'ok');
            } catch (error) {
                if (error.code !== 'CONFLICT') return toast(error.message, 'err');
                clear(notices).append(conflictBanner(error.version, {
                    loadServer: async () => { fill(await api.get(path)); toast('已載入伺服器上的版本', 'info'); },
                    overwrite: () => { base = error.version; form.requestSubmit(); }
                }));
            }
        });
        fill(data);
        panel.append(notices, el('section', { class: 'card' }, el('p', { class: 'muted', text: '儲存時會比對版本:兩個人同時修改時,後者不會覆蓋前者。' }), form));
    },

    async events(panel, guildId, module, mine) {
        await guildContext(guildId);
        if (mine !== visit) return;
        panel.append(eventBrowser(el('section', { class: 'card' }), guildId, { fixedModule: module.pluginId, mine }));
    },

    // 外殼渲染不了的頁面:功能自帶的腳本(ES 模組)在這裡掛載。
    // 給頁面腳本的工具:API、外殼的元素建立與對話框(確認、表單、文字),以及提示訊息
    async custom(panel, guildId, module, mine) {
        try {
            const script = await import(module.custom.script);
            if (mine !== visit) return;
            const view = await script.mount?.(panel, {
                api, guildId, moduleId: module.pluginId, el, toast,
                confirm: confirmDialog, form: formDialog, text: textDialog
            });
            if (typeof script.unmount === 'function') teardowns.push(() => script.unmount(view));
        } catch (error) {
            panel.append(el('p', { class: 'banner', text: `這個頁面的腳本載入失敗:${error.message}` }));
        }
    }
};

async function modulePage(guildId, moduleId, query, mine) {
    const { module } = await api.get(modulePath(guildId, moduleId));
    if (mine !== visit) return;
    guildFrame(guildId, '/modules');
    const tabs = [['overview', '概覽']];
    if (module.records) tabs.push(['records', `管理:${module.records.name}`]);
    if (module.settings) tabs.push(['settings', '設定']);
    tabs.push(['events', '事件記錄']);
    if (module.custom) tabs.push(['custom', module.custom.tab]);
    const active = tabs.some(([key]) => key === query.get('tab')) ? query.get('tab') : 'overview';
    const panel = el('div', { class: 'stack panel' });
    const offNote = el('p', { class: 'banner warn', hidden: module.enabled },
        '這個功能目前已停用:成員在 Discord 裡使用它的指令只會得到「尚未啟用」的回覆,自動處理與排程也不會執行。這裡的設定與記錄仍可編輯,打開開關就會生效。');
    const power = module.locked ? badge('必備:不能關掉') : switchFor(module, guildId, enabled => { offNote.hidden = enabled; });
    page(
        el('div', { class: 'page-head' },
            el('a', { class: 'link', href: `#/g/${guildId}/modules` }, '← 功能總覽'),
            el('h1', { text: module.title }),
            module.description ? el('p', { class: 'muted', text: module.description }) : null),
        el('div', { class: 'module-bar' }, power),
        offNote,
        el('nav', { class: 'tabs', 'aria-label': '頁籤' }, tabs.map(([key, label]) => el('a', {
            class: `tab${key === active ? ' active' : ''}`, href: `#/g/${guildId}/m/${moduleId}?tab=${key}` }, label))),
        panel);
    await PANELS[active](panel, guildId, module, mine);
}

// ── 系統頁 ───────────────────────────────────────────────────
const card = (title, ...body) => el('section', { class: 'card' }, el('h2', { text: title }), ...body);
const dl = entries => el('dl', { class: 'kv' }, entries.flatMap(([term, value]) => [el('dt', { text: term }), el('dd', {}, value instanceof Node ? value : String(value))]));

async function systemPage(guildId, mine) {
    guildFrame(guildId, '/system');
    const [info, check] = await Promise.all([api.get('/api/system'), api.get(`${guildPath(guildId)}/permissions`), guildContext(guildId)]);
    if (mine !== visit) return;
    const build = info.kernel.build;
    const body = el('div', { class: 'stack' });
    page(el('section', { class: 'page-head' }, el('h1', { text: '系統' }),
        el('p', { class: 'muted', text: '核心版本、已載入的插件、機器人在這個伺服器缺什麼權限,以及邀請連結。' })), body);

    body.append(
        card('核心與執行環境', dl([
            ['內核', build ? `up70 ${build.version}(打包自 commit ${String(build.sha).slice(0, 8)}${build.dirty ? ',含未提交的變更' : ''};${build.packedAt})` : 'up70'],
            ['Node.js', info.node],
            ['運行時間', formatUptime(info.uptime)],
            ['模式', info.dryRun ? 'dry run:對平台只讀,回覆與動作只印在終端機' : '真送'],
            ['平台', info.platforms.join('、') || '(無)'],
            ['儲存文件', `${info.store.documents} 份(待落盤 ${info.store.dirty} 份)`],
            ['主控台', info.remote ? '允許從別的機器連線' : '僅本機']
        ])),
        card('已載入的插件', info.plugins.length === 0 ? el('p', { class: 'muted', text: '(沒有核心的資訊)' }) : el('table', {},
            el('thead', {}, el('tr', {}, ['插件', '版本', '說明', '端點', '閘門'].map(label => el('th', { text: label })))),
            el('tbody', {}, info.plugins.map(plugin => el('tr', {},
                el('td', { text: plugin.id }), el('td', { class: 'muted', text: `${plugin.version}(ancp ${plugin.ancp})` }),
                el('td', { class: 'muted', text: plugin.description || '—' }), el('td', { text: String(plugin.endpoints) }), el('td', { text: String(plugin.gates) })))))));

    // 權限體檢
    body.append(card('權限體檢',
        check.guild.name ? el('p', { class: 'muted', text: `${check.guild.name}:機器人目前具備 ${check.bot.length} 項權限,已啟用的功能需要 ${check.required.length} 項。` })
            : el('p', { class: 'banner warn', text: '機器人目前不在這個伺服器裡(或尚未連線):無法檢查權限。' }),
        el('ul', { class: 'checks-list' }, check.required.map(name => el('li', { class: check.missing.includes(name) ? 'missing' : 'ok' },
            `${check.missing.includes(name) ? '✗ 缺 ' : '✓ '}${permissionLabel(name)}`))),
        check.missing.length > 0 ? el('p', { class: 'hint', text: '缺少的權限:重新以邀請連結邀請機器人,或在伺服器設定裡調整機器人身分組的權限。要管理身分組時,機器人的身分組必須排在被管理的身分組之上。' }) : null,
        check.intents.length > 0 ? el('p', { class: 'hint', text: `這些功能需要在 Discord Developer Portal → Bot 開啟特權 intent:${check.intents.join('、')}。` }) : null));

    // 邀請連結:依勾選的功能計算權限
    const link = el('a', { class: 'invite-url', target: '_blank', rel: 'noopener noreferrer', hidden: true });
    const copy = el('button', { type: 'button', class: 'btn', hidden: true, onclick: async () => {
        try { await navigator.clipboard.writeText(link.href); toast('已複製邀請連結', 'ok'); }
        catch { toast('無法存取剪貼簿:請手動選取連結複製', 'err'); }
    } }, '複製連結');
    const chosen = () => state.modules.filter(module => module.enabled && boxes.querySelector(`input[value="${module.pluginId}"]`)?.checked).map(module => module.pluginId);
    const boxes = el('div', { class: 'checks' }, state.modules.map(module => el('label', { class: 'check' },
        el('input', { type: 'checkbox', value: module.pluginId, checked: module.enabled }), `${module.title}${module.enabled ? '' : '(未啟用)'}`)));
    const update = async () => {
        try {
            const { url } = await api.get(`/api/invite?modules=${chosen().join(',')}`);
            link.href = url;
            link.textContent = url;
            link.hidden = false;
            copy.hidden = false;
        } catch (error) { toast(error.message, 'err'); }
    };
    boxes.addEventListener('change', update);
    body.append(card('邀請連結',
        el('p', { class: 'muted', text: '把機器人加進伺服器的連結,權限依勾選的功能計算。請先用它加進「測試伺服器」。' }),
        boxes, el('div', { class: 'btn-row' }, link, copy)));
    update();
}

// ── 啟動 ─────────────────────────────────────────────────────
document.getElementById('logout').addEventListener('click', async () => {
    try { await api.logout(); } catch { /* 工作階段已失效也算登出 */ }
    state.session = { authenticated: false };
    navigate();
});
window.addEventListener('hashchange', () => void navigate());
void navigate();
