// engine.mjs — 節點流程的純邏輯:驗證、執行、版面、範本。
// 同一份程式碼同時給 Node 的插件(flows.mjs)與瀏覽器裡的編輯器使用,所以本檔不 import 任何東西、不碰 DOM。
//
// 流程 = { name, title, description, nodes }
// 節點:
//   trigger    { id, type: 'trigger', next }                         整個流程的起點,剛好一個
//   condition  { id, type: 'condition', mode, value, trueNext, falseNext }  比對輸入文字,兩個分支都要接
//   reply      { id, type: 'reply', text }                           回覆的文字,流程的終點
// x、y 是節點在畫布上的位置(編輯器用);沒有就由 layoutNodes 排

export const LIMITS = Object.freeze({
    nodesMin: 2, nodesMax: 30, nameMax: 32, titleMax: 40, descriptionMax: 200,
    valueMax: 200, textMax: 1500, perGuild: 100, inputMax: 600
});
export const MODES = Object.freeze([
    Object.freeze({ value: 'contains', label: '包含' }),
    Object.freeze({ value: 'equals', label: '完全相符' }),
    Object.freeze({ value: 'starts_with', label: '開頭是' })
]);
export const NODE_TYPES = Object.freeze(['trigger', 'condition', 'reply']);
export const PORTS = Object.freeze({
    trigger: Object.freeze([Object.freeze(['next', '接著'])]),
    condition: Object.freeze([Object.freeze(['trueNext', '是']), Object.freeze(['falseNext', '否'])]),
    reply: Object.freeze([])
});

const NAME = /^[-_\p{L}\p{N}]{1,32}$/u;
const NODE_ID = /^[A-Za-z0-9_-]{1,16}$/;
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const clip = (value, max) => String(value ?? '').slice(0, max);
const position = value => (Number.isFinite(value) ? Math.round(value) : null);

// ── 驗證 ─────────────────────────────────────────────────────
// 回傳 { ok: true, flow }(正規化後的流程)或 { ok: false, problems: […] }(給人看的問題清單,一次列全)
export function checkFlow(input) {
    const problems = [];
    const name = String(input?.name ?? '').trim();
    if (!NAME.test(name) || name !== name.toLowerCase()) problems.push('名稱必須是 1–32 字的小寫英數、底線、連字號或中文');
    const title = String(input?.title ?? '').trim();
    if (title.length > LIMITS.titleMax) problems.push(`標題最多 ${LIMITS.titleMax} 字`);
    const description = String(input?.description ?? '').trim();
    if (description.length > LIMITS.descriptionMax) problems.push(`說明最多 ${LIMITS.descriptionMax} 字`);

    const nodes = Array.isArray(input?.nodes) ? input.nodes : [];
    if (nodes.length < LIMITS.nodesMin || nodes.length > LIMITS.nodesMax) {
        problems.push(`節點數必須是 ${LIMITS.nodesMin}–${LIMITS.nodesMax}(目前 ${nodes.length})`);
    }
    const ids = new Set();
    for (const node of nodes) {
        if (!isObject(node)) { problems.push('節點必須是物件'); continue; }
        const id = String(node.id ?? '');
        if (!NODE_ID.test(id)) { problems.push(`節點的 id 不合法(${id || '沒有 id'})`); continue; }
        if (ids.has(id)) problems.push(`節點的 id 重複(${id})`);
        ids.add(id);
        if (!NODE_TYPES.includes(node.type)) { problems.push(`${id}:不認得的節點類型(${node.type})`); continue; }
        if (node.type === 'condition') {
            if (!MODES.some(mode => mode.value === node.mode)) problems.push(`${id}:比對方式不合法`);
            const value = String(node.value ?? '').trim();
            if (value.length === 0 || value.length > LIMITS.valueMax) problems.push(`${id}:比對文字必須是 1–${LIMITS.valueMax} 字`);
        }
        if (node.type === 'reply') {
            const text = String(node.text ?? '').trim();
            if (text.length === 0 || text.length > LIMITS.textMax) problems.push(`${id}:回覆必須是 1–${LIMITS.textMax} 字`);
        }
    }

    // 接線:觸發接著一個節點;條件的兩個分支都要接;回覆是終點
    const triggers = nodes.filter(node => node?.type === 'trigger');
    if (triggers.length !== 1) problems.push(`必須剛好有一個「觸發」節點(目前 ${triggers.length} 個)`);
    const broken = [];
    const link = (from, port, label) => {
        if (!ids.has(String(from[port] ?? ''))) broken.push(`${from.id}:「${label}」還沒接到節點`);
    };
    for (const node of nodes) {
        if (!ids.has(String(node?.id ?? ''))) continue;
        if (node.type === 'trigger') link(node, 'next', '接著');
        if (node.type === 'condition') { link(node, 'trueNext', '是'); link(node, 'falseNext', '否'); }
    }
    problems.push(...broken);

    // 沒有環、每個節點都走得到:接線都完整才檢查
    if (broken.length === 0 && triggers.length === 1) {
        const state = new Map();          // id → 1(走訪中)| 2(走完)
        const reachable = new Set();
        let cyclic = false;
        const visit = id => {
            if (state.get(id) === 1) { cyclic = true; return; }
            if (state.get(id) === 2) return;
            state.set(id, 1);
            reachable.add(id);
            for (const next of successors(nodes.find(node => node.id === id) ?? {})) visit(next);
            state.set(id, 2);
        };
        visit(String(triggers[0].next));
        if (cyclic) problems.push('流程不能有環:順著箭頭走必須能走到回覆');
        const orphans = nodes.filter(node => node.type !== 'trigger' && !reachable.has(String(node.id)));
        if (orphans.length > 0) problems.push(`有 ${orphans.length} 個節點沒有接進流程裡(${orphans.map(node => node.id).join('、')})`);
    }

    if (problems.length > 0) return { ok: false, problems };
    return {
        ok: true,
        flow: {
            name, title: title || name, description,
            nodes: nodes.map(node => ({
                id: String(node.id), type: node.type,
                ...(node.type === 'trigger' ? { next: String(node.next) } : {}),
                ...(node.type === 'condition' ? { mode: node.mode, value: String(node.value).trim(), trueNext: String(node.trueNext), falseNext: String(node.falseNext) } : {}),
                ...(node.type === 'reply' ? { text: String(node.text).trim() } : {}),
                ...(Number.isFinite(node.x) ? { x: position(node.x) } : {}),
                ...(Number.isFinite(node.y) ? { y: position(node.y) } : {})
            }))
        }
    };
}

// 某個節點往後接的節點 id
export function successors(node) {
    if (node?.type === 'trigger') return [node.next];
    if (node?.type === 'condition') return [node.trueNext, node.falseNext];
    return [];
}

// ── 執行 ─────────────────────────────────────────────────────
// 比對不分大小寫。回傳 { reply, path }(path = 走過的節點 id,給預覽標示路徑)
export function matches(condition, input) {
    const needle = String(condition.value ?? '').toLowerCase();
    const haystack = String(input ?? '').toLowerCase();
    if (condition.mode === 'equals') return haystack.trim() === needle.trim();
    if (condition.mode === 'starts_with') return haystack.trimStart().startsWith(needle);
    return haystack.includes(needle);
}

export function runFlow(flow, input) {
    const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
    const byId = new Map(nodes.map(node => [String(node?.id), node]));
    const trigger = nodes.find(node => node?.type === 'trigger');
    const path = [];
    let node = trigger ? byId.get(String(trigger.next)) : null;
    // 流程已驗證就不會有環;上限是保險
    for (let step = 0; node && step <= LIMITS.nodesMax; step++) {
        path.push(String(node.id));
        if (node.type !== 'condition') break;
        node = byId.get(String(matches(node, input) ? node.trueNext : node.falseNext));
    }
    return { reply: node?.type === 'reply' ? String(node.text) : '', path };
}

// ── 版面 ─────────────────────────────────────────────────────
// 沒有位置(或位置不是數字)的節點自動排:橫向依「離觸發節點最遠幾步」(多個分支都接到的節點排在最遠的下游);
// 縱向依深度優先的順序 —— 回覆依序各佔一列,條件節點對齊第一個分支(「是」直走、「否」往下),同一欄撞位時往下挪。
// 已經有位置的節點不動
export function layoutNodes(nodes) {
    const list = nodes.map(node => ({ ...node }));
    const byId = new Map(list.map(node => [String(node?.id), node]));
    const trigger = list.find(node => node?.type === 'trigger');
    if (!trigger) return list;
    const idOf = node => String(node.id);
    const depth = new Map([[idOf(trigger), 0]]);
    const queue = [trigger];
    for (let index = 0; index < queue.length && index < LIMITS.nodesMax * 2; index++) {
        for (const next of successors(queue[index])) {
            if (next == null || !byId.has(String(next))) continue;
            const far = depth.get(idOf(queue[index])) + 1;
            if ((depth.get(String(next)) ?? -1) < far) { depth.set(String(next), far); queue.push(byId.get(String(next))); }
        }
    }
    const row = new Map();
    let used = 0;
    const walk = id => {
        if (row.has(id)) return row.get(id);
        row.set(id, 0);                                   // 先佔位:流程有環時不會無限往下
        const nexts = successors(byId.get(id)).filter(next => byId.has(String(next))).map(String);
        const mine = nexts.length === 0 ? used++ : walk(nexts[0]);
        for (const next of nexts.slice(1)) walk(next);
        row.set(id, mine);
        return mine;
    };
    walk(idOf(trigger));
    const taken = new Map();                              // 欄 → 已經佔用的列
    for (const node of list) {
        if (Number.isFinite(node.x) && Number.isFinite(node.y)) continue;
        if (!row.has(idOf(node))) row.set(idOf(node), used++);   // 沒接進流程的節點排在最後
        const column = depth.get(idOf(node)) ?? 0;
        const rows = taken.get(column) ?? new Set();
        while (rows.has(row.get(idOf(node)))) row.set(idOf(node), row.get(idOf(node)) + 1);
        rows.add(row.get(idOf(node)));
        taken.set(column, rows);
        node.x = 40 + column * 280;
        node.y = 40 + row.get(idOf(node)) * 150;
    }
    return list;
}

// 新流程的起點:觸發 → 一個回覆
export function draftFlow(name, { title = '', description = '' } = {}) {
    return {
        name: String(name ?? '').trim(), title: String(title ?? '').trim(), description: String(description ?? ''),
        nodes: layoutNodes([
            { id: 'start', type: 'trigger', next: 'reply-1' },
            { id: 'reply-1', type: 'reply', text: '在這裡輸入回覆的內容' }
        ])
    };
}

// ── 範本 ─────────────────────────────────────────────────────
export const PRESETS = Object.freeze([
    Object.freeze({
        id: 'faq', label: '常見問答',
        description: '輸入的文字包含關鍵字就回覆對應的答案,否則回覆預設答案。',
        build: name => ({
            name, title: '常見問答', description: '輸入的文字包含關鍵字就回覆對應的答案,否則回覆預設答案。',
            nodes: layoutNodes([
                { id: 'start', type: 'trigger', next: 'ask-price' },
                { id: 'ask-price', type: 'condition', mode: 'contains', value: '價格', trueNext: 'price', falseNext: 'fallback' },
                { id: 'price', type: 'reply', text: '價目表請看 #公告。' },
                { id: 'fallback', type: 'reply', text: '不好意思,我不太確定你的問題:請到 #客服 詢問。' }
            ])
        })
    }),
    Object.freeze({
        id: 'router', label: '關鍵字路由',
        description: '依序比對兩個關鍵字,分別回覆;都不符合時回覆預設答案。',
        build: name => ({
            name, title: '關鍵字路由', description: '依序比對兩個關鍵字,分別回覆;都不符合時回覆預設答案。',
            nodes: layoutNodes([
                { id: 'start', type: 'trigger', next: 'ask-event' },
                { id: 'ask-event', type: 'condition', mode: 'contains', value: '活動', trueNext: 'event', falseNext: 'ask-join' },
                { id: 'event', type: 'reply', text: '最近的活動在 #活動公告。' },
                { id: 'ask-join', type: 'condition', mode: 'contains', value: '加入', trueNext: 'join', falseNext: 'fallback' },
                { id: 'join', type: 'reply', text: '加入的方法:先看 #新手教學。' },
                { id: 'fallback', type: 'reply', text: '可以的話,請換個說法再問一次。' }
            ])
        })
    })
]);

// 匯出用的包裝:帶著格式名稱與版號,將來改格式時認得出舊的
export const EXPORT_FORMAT = 'anc-flow';
export function packFlow(flow) {
    return { format: EXPORT_FORMAT, version: 1, name: flow.name, title: flow.title, description: flow.description ?? '', nodes: flow.nodes };
}
// 匯入:接受包裝過的,或直接的流程物件。名稱可以改(匯入到同名的流程已存在時)。回傳 checkFlow 的結果
export function unpackFlow(text, { name } = {}) {
    let data;
    try { data = JSON.parse(String(text)); } catch { return { ok: false, problems: ['不是合法的 JSON'] }; }
    if (data?.format != null && data.format !== EXPORT_FORMAT) return { ok: false, problems: [`不認得的格式(${data.format})`] };
    const flow = isObject(data) ? (data.nodes ? data : null) : null;
    if (!flow) return { ok: false, problems: ['裡面沒有流程(需要 name 與 nodes)'] };
    return checkFlow({ ...flow, ...(name != null ? { name } : {}) });
}
