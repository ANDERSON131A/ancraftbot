// ui.js — 主控台前端的介面工具:DOM 的建立、依欄位定義產生的表單元件、對話框與提示
// 原則:來自伺服器或成員的內容一律以 textContent 呈現,不以 innerHTML 拼字串(CSP 也禁止內嵌腳本)。
// 檔案前段是不碰 DOM 的純函式(時間、數值與名稱的呈現),Node 的測試可以直接 import 本檔

// ── 純函式 ───────────────────────────────────────────────────
const pad = value => String(value).padStart(2, '0');

// 時間戳 → 本地時間「2026/12/07 14:03」;seconds 指定時另外帶秒。
// 各地區的日期與時間之間可能是窄空格或不換行空格:一律換成一般空格(頁面上看起來一致)
export function formatTime(at, { seconds = false } = {}) {
    if (at == null || !Number.isFinite(new Date(at).getTime())) return '—';
    return new Intl.DateTimeFormat('zh-TW', {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hour12: false
    }).format(new Date(at)).replace(/[\u202f\u2009]/g, ' ');
}

// 運行秒數 → 「3 小時 12 分」
export function formatUptime(total) {
    const seconds = Math.max(0, Math.floor(Number(total) || 0));
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (days > 0) return `${days} 天 ${hours} 小時`;
    if (hours > 0) return `${hours} 小時 ${minutes} 分`;
    return `${Math.max(1, minutes)} 分`;
}

// 時間戳 ↔ <input type="datetime-local"> 的本地時間字串
export function toLocalInput(at) {
    if (at == null) return '';
    const date = new Date(at);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
export function fromLocalInput(text) {
    if (typeof text !== 'string' || text === '') return null;
    const at = new Date(text).getTime();
    return Number.isNaN(at) ? null : at;
}

const NAME_LISTS = { channel: 'channels', voice: 'channels', role: 'roles', roles: 'roles' };
// 某個值在頁面上的樣子:身分組與頻道以名稱呈現、開關是開/關、下拉以選項名稱、空值以 —
export function displayValue(field, value, context = {}) {
    if (value == null || value === '' || (Array.isArray(value) && value.length === 0)) return '—';
    const nameOf = id => {
        const list = NAME_LISTS[field.type];
        if (!list) return null;
        return (context[list] ?? []).find(item => String(item.id) === String(id))?.name ?? null;
    };
    if (field.type === 'toggle') return value ? '開' : '關';
    if (field.type === 'grants') {
        const count = Object.values(value).filter(list => Array.isArray(list) && list.length > 0).length;
        return count === 0 ? '—' : `${count} 個${field.unit ?? '對象'}`;
    }
    if (Array.isArray(value)) return value.map(item => nameOf(item) ?? String(item)).join('、');
    if (field.type === 'datetime') return formatTime(value);
    if (field.type === 'select') return (field.choices ?? []).find(choice => String(choice.value) === String(value))?.label ?? String(value);
    return nameOf(value) ?? String(value);
}

// 記錄的標題:第一個文字類欄位的值;沒有就以 id 呈現
const TEXT_TYPES = new Set(['text', 'textarea', 'number']);
export const titleField = (fields = []) => fields.find(item => TEXT_TYPES.has(item.type)) ?? null;
export function recordTitle(record, fields = []) {
    const field = fields.find(item => TEXT_TYPES.has(item.type) && record[item.key] != null && record[item.key] !== '');
    return field ? String(record[field.key]) : String(record.id ?? '—');
}

// 模組清單(已依群組排序)→ 依群組分節
export function groupModules(modules) {
    const groups = [];
    for (const module of modules) {
        let group = groups.find(item => item.group === module.group);
        if (!group) { group = { group: module.group, modules: [] }; groups.push(group); }
        group.modules.push(module);
    }
    return groups;
}

const PERMISSION_LABELS = {
    VIEW_CHANNEL: '查看頻道', SEND_MESSAGES: '傳送訊息', READ_MESSAGE_HISTORY: '讀取訊息歷史', EMBED_LINKS: '嵌入連結',
    MANAGE_ROLES: '管理身分組', MANAGE_MESSAGES: '管理訊息', MODERATE_MEMBERS: '隔離成員(禁言)', CREATE_PRIVATE_THREADS: '建立私人討論串',
    MANAGE_THREADS: '管理討論串', SEND_MESSAGES_IN_THREADS: '在討論串傳送訊息', MANAGE_CHANNELS: '管理頻道', MOVE_MEMBERS: '移動成員', CONNECT: '連接語音頻道'
};
export const permissionLabel = name => PERMISSION_LABELS[name] ?? name;

export const LANGUAGE_LABELS = { 'zh-TW': '繁體中文', en: 'English', ja: '日本語' };
export const ADMIN_LABELS = { admins: '管理員', admins_volunteers: '管理員與志工', owner: '僅擁有者' };

// ── DOM ──────────────────────────────────────────────────────
// 建立元素:el(標籤, 屬性, …子節點)。class / text / dataset 有專屬處理,on* 是事件,false 與 null 的屬性不加
export function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
        if (value == null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else if (value === true) node.setAttribute(key, '');
        else node.setAttribute(key, String(value));
    }
    append(node, children);
    return node;
}
function append(node, children) {
    for (const child of children.flat(Infinity)) {
        if (child == null || child === false) continue;
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
}
export const clear = node => { node.replaceChildren(); return node; };

const option = (value, label, current) => el('option', { value: value ?? '', selected: String(value ?? '') === String(current ?? '') }, label);
const pickControl = (name, items, current, { empty = '(未設定)', required = false } = {}) => el('select', { name, required },
    ...(required ? [] : [option('', empty, current)]), ...items.map(item => option(item.id, item.name, current)));

// 依欄位定義產生一個輸入元件。context = { channels, roles }:頻道、身分組以真正的伺服器資料呈現
export function fieldControl(field, value, context = {}) {
    const name = field.key;
    // @everyone 不列為可勾選的對象:勾了它等於對全伺服器開放,那應該是刻意的設定,不是勾一下就發生的事
    const roles = (context.roles ?? []).filter(role => !role.everyone);
    switch (field.type) {
        case 'textarea': return el('textarea', { name, rows: 4, maxlength: field.max ?? 2000, required: field.required }, value ?? '');
        case 'number': return el('input', { type: 'number', name, value: value ?? '', min: field.min, max: field.max, step: field.step ?? 'any', required: field.required });
        case 'select': return el('select', { name, required: field.required }, ...(field.required ? [] : [option('', '(未設定)', value)]), ...(field.choices ?? []).map(choice => option(choice.value, choice.label, value)));
        case 'toggle': return el('input', { type: 'checkbox', name, class: 'switch', checked: value === true });
        case 'datetime': return el('input', { type: 'datetime-local', name, value: toLocalInput(value), required: field.required });
        case 'channel': return pickControl(name, (context.channels ?? []).filter(item => item.type === 'text'), value, { required: field.required });
        case 'voice': return pickControl(name, (context.channels ?? []).filter(item => item.type === 'voice'), value, { required: field.required });
        case 'role': return pickControl(name, roles, value, { required: field.required });
        case 'roles': return el('div', { class: 'checks' },
            ...roles.map(role => el('label', { class: 'check' },
                el('input', { type: 'checkbox', name, value: role.id, checked: Array.isArray(value) && value.map(String).includes(String(role.id)) }), role.name)),
            ...(roles.length === 0 ? [el('span', { class: 'muted', text: '(機器人連上伺服器後才看得到身分組)' })] : []));
        case 'member': return el('input', { type: 'text', name, value: value ?? '', maxlength: field.max ?? 500, required: field.required, placeholder: field.placeholder ?? '使用者 id' });
        case 'grants': return el('div', { class: 'grants' }, ...grantRows(field, value, context));
        default: return el('input', { type: 'text', name, value: value ?? '', maxlength: field.max ?? 500, required: field.required, placeholder: field.placeholder || undefined });
    }
}

// grants 欄位(每個對象開放給哪些身分組):一列一個對象,右邊是身分組的核取方塊。
// 核取方塊的 name 是「<key>:<對象>」,formValues 據此組回 { 對象: [身分組 id] }。
// @everyone 不列(勾了它等於對全伺服器開放,那應該是刻意的設定,不是勾一下就發生的事)
function grantRows(field, value, context) {
    const targets = (context.modules ?? []).filter(module => !(field.skip ?? []).includes(module.pluginId));
    const roles = (context.roles ?? []).filter(role => !role.everyone);
    if (targets.length === 0) return [el('span', { class: 'muted', text: '(還沒有可以開放的對象)' })];
    if (roles.length === 0) return [el('span', { class: 'muted', text: '(機器人連上伺服器後才看得到身分組)' })];
    return targets.map(module => el('div', { class: 'grant-row' },
        el('span', { class: 'grant-name', text: module.title }),
        el('div', { class: 'checks' }, ...roles.map(role => el('label', { class: 'check' },
            el('input', {
                type: 'checkbox', name: `${field.key}:${module.pluginId}`, value: role.id,
                checked: (value?.[module.pluginId] ?? []).map(String).includes(String(role.id))
            }), role.name)))));
}

// 欄位連同標籤與提示
export function fieldLabeled(field, value, context) {
    // 多選身分組與管理權限的對照表裡面本身就是一組 label:外層改用 div(label 不能巢狀)
    return el(['roles', 'grants'].includes(field.type) ? 'div' : 'label', { class: 'field' },
        el('span', { class: 'field-label', text: field.label + (field.required ? ' *' : '') }),
        fieldControl(field, value, context),
        field.hint ? el('span', { class: 'hint', text: field.hint }) : null);
}

// 讀出表單裡各欄位的值(型別依欄位定義:開關是布林、數字是數值、其餘空字串視為 null)
export function formValues(form, fields) {
    const values = {};
    for (const field of fields) {
        if (field.type === 'roles') {
            values[field.key] = [...form.querySelectorAll(`input[name="${field.key}"]:checked`)].map(input => input.value);
            continue;
        }
        if (field.type === 'grants') {
            // 只留下有勾選的對象:沒勾任何身分組的對象就是「沒有開放」
            values[field.key] = {};
            for (const input of form.querySelectorAll(`input[name^="${field.key}:"]:checked`)) {
                (values[field.key][input.name.slice(field.key.length + 1)] ??= []).push(input.value);
            }
            continue;
        }
        const control = form.elements.namedItem(field.key);
        if (!control) continue;
        values[field.key] = field.type === 'toggle' ? control.checked
            : field.type === 'number' ? (control.value === '' ? null : Number(control.value))
                : field.type === 'datetime' ? fromLocalInput(control.value)
                    : (control.value === '' ? null : control.value);
    }
    return values;
}

export function statCards(items) {
    return el('div', { class: 'stats' }, items.map(([label, value]) => el('div', { class: 'stat' }, el('span', { class: 'stat-label', text: label }), el('strong', { class: 'stat-value', text: value }))));
}

export const badge = (text, kind = '') => el('span', { class: `badge ${kind}`.trim(), text });

// 對話框共用一個 <dialog>:關閉時以 returnValue 解析
function withDialog(content, setup) {
    const dialog = document.getElementById('dialog');
    clear(dialog).append(content);
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => {
        let settled = false;
        // 關閉事件是非同步派發的:上一個對話框殘留的 close 可能在下一個對話框開啟後才抵達,對話框還開著就不算取消
        const onClose = () => { if (!settled && !dialog.open) done(null); };
        const done = value => {
            if (settled) return;
            settled = true;
            dialog.removeEventListener('close', onClose);
            resolve(value);
        };
        setup(done, () => dialog.close());
        dialog.addEventListener('close', onClose);
    });
}

// 確認對話框:回傳 true(確定)或 null(取消)
export function confirmDialog({ title = '確認', message, confirm = '確定', danger = false }) {
    const buttons = el('div', { class: 'dialog-actions' });
    const dialog = withDialog(el('div', {}, el('h2', { text: title }), el('p', { text: message }), buttons), (done, close) => {
        buttons.append(
            el('button', { type: 'button', class: 'btn', onclick: close }, '取消'),
            el('button', { type: 'button', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, onclick: () => { close(); done(true); } }, confirm));
    });
    return dialog;
}

// 表單對話框:回傳填好的值,或 null(取消)
export function formDialog({ title, fields, values = {}, context = {}, submit = '儲存', description = '' }) {
    const form = el('form', { class: 'form' });
    return withDialog(el('div', {}, el('h2', { text: title }), description ? el('p', { class: 'muted', text: description }) : null, form), (done, close) => {
        form.append(...fields.map(field => fieldLabeled(field, values[field.key], context)),
            el('div', { class: 'dialog-actions' },
                el('button', { type: 'button', class: 'btn', onclick: close }, '取消'),
                el('button', { type: 'submit', class: 'btn btn-primary' }, submit)));
        form.addEventListener('submit', event => {
            event.preventDefault();
            const filled = formValues(form, fields);
            close();
            done(filled);
        });
    });
}

// 文字對話框:顯示一段可以選取複製的文字(匯出的內容、連結)。回傳 true(關閉)或 null
export function textDialog({ title, text, submit = '關閉', hint = '' }) {
    const area = el('textarea', { readonly: true, rows: 14, spellcheck: false, 'aria-label': title, class: 'text-dialog-area' });
    area.value = String(text ?? '');
    const buttons = el('div', { class: 'dialog-actions' });
    const dialog = withDialog(el('div', {}, el('h2', { text: title }), hint ? el('p', { class: 'muted', text: hint }) : null, area, buttons), (done, close) => {
        buttons.append(
            el('button', {
                type: 'button', class: 'btn',
                onclick: async () => {
                    const copied = await copyText(area);
                    toast(copied ? '已複製到剪貼簿' : '無法自動複製:內容已經選取,請按 Ctrl+C(⌘C)複製', copied ? 'ok' : 'err');
                }
            }, '全選並複製'),
            el('button', { type: 'button', class: 'btn btn-primary', onclick: () => { close(); done(true); } }, submit));
    });
    return dialog;
}

// 複製某個文字方塊裡的內容:非安全連線(例如從別的機器以 http 連進來)沒有剪貼簿 API,退回選取後執行複製
// 回傳是否複製成功
async function copyText(area) {
    area.focus();
    area.select();
    try {
        await navigator.clipboard.writeText(area.value);
        return true;
    } catch {
        try { return document.execCommand('copy'); } catch { return false; }
    }
}

let toastTimer = null;
// 提示訊息:幾秒後消失。kind:ok / err / info
export function toast(message, kind = 'info') {
    const node = document.getElementById('toast');
    node.className = `toast ${kind}`;
    node.textContent = String(message);
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.hidden = true; }, kind === 'err' ? 7000 : 3500);
}
