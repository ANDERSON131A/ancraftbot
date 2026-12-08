// editing.mjs — 流程編輯器的純操作(不碰 DOM):新增與刪除節點、接線與拆線、連線的幾何、畫布的大小。
// 給瀏覽器裡的編輯器(editor.js)使用;Node 的測試直接 import。流程的規則(驗證、執行)在 engine.mjs

import { LIMITS, MODES, PORTS, matches } from './engine.mjs';

export const NODE_META = Object.freeze({
    trigger: Object.freeze({ label: '觸發' }),
    condition: Object.freeze({ label: '條件' }),
    reply: Object.freeze({ label: '回覆' })
});

// 卡片的大小(畫布至少要容納它們)
export const CARD = Object.freeze({ width: 232, height: 96, margin: 160 });

// 節點在卡片上顯示的一行摘要
export function nodeSummary(node) {
    if (node?.type === 'trigger') return '成員執行 /flow run 時從這裡開始';
    if (node?.type === 'condition') {
        const mode = MODES.find(item => item.value === node.mode)?.label ?? '比對';
        const value = String(node.value ?? '').trim();
        return `${mode}「${value || '…'}」`;
    }
    return String(node?.text ?? '').trim() || '(還沒有內容)';
}

// 出口的語氣(決定圓點與連線的顏色)
export const toneOf = port => ({ next: 'trigger', trueNext: 'true', falseNext: 'false' }[port] ?? '');

// 還沒被用掉的節點 id:condition-1、condition-2…;reply-1、reply-2…
export function freshId(nodes, type) {
    const used = new Set(nodes.map(node => String(node.id)));
    let index = 1;
    while (used.has(`${type}-${index}`)) index++;
    return `${type}-${index}`;
}

// 新增一個還沒接線的節點(條件或回覆)。流程的節點已經滿了就拋出 Error(訊息給使用者看)
export function addNode(flow, type, { x, y }) {
    if (type !== 'condition' && type !== 'reply') throw new Error('只能新增條件與回覆節點');
    if (flow.nodes.length >= LIMITS.nodesMax) throw new Error(`每個流程最多 ${LIMITS.nodesMax} 個節點`);
    const id = freshId(flow.nodes, type);
    const node = type === 'condition'
        ? { id, type, mode: 'contains', value: '', trueNext: null, falseNext: null, x: Math.round(x), y: Math.round(y) }
        : { id, type, text: '', x: Math.round(x), y: Math.round(y) };
    flow.nodes.push(node);
    return node;
}

// 刪除節點(觸發是起點,不能刪),接到它的連線一併拆掉。回傳被刪除的節點;刪不了時回傳 null
export function removeNode(flow, id) {
    const index = flow.nodes.findIndex(node => String(node.id) === String(id));
    if (index === -1 || flow.nodes[index].type === 'trigger') return null;
    const [removed] = flow.nodes.splice(index, 1);
    for (const node of flow.nodes) {
        for (const [port] of PORTS[node.type] ?? []) if (String(node[port]) === String(id)) node[port] = null;
    }
    return removed;
}

// 接線:from 的某個出口接到 to。成功回傳 null,否則回傳給使用者看的原因
export function connect(flow, from, port, to) {
    if (String(from) === String(to)) return '節點不能接回自己';
    const source = flow.nodes.find(node => String(node.id) === String(from));
    const target = flow.nodes.find(node => String(node.id) === String(to));
    if (!source || !target || !(PORTS[source.type] ?? []).some(([name]) => name === port)) return '這條線接不上';
    source[port] = String(to);
    return null;
}

// 拆線:清掉 from 某個出口的目標
export function disconnect(flow, from, port) {
    const source = flow.nodes.find(node => String(node.id) === String(from));
    if (!source || !(PORTS[source.type] ?? []).some(([name]) => name === port)) return false;
    const had = source[port] != null && source[port] !== '';
    source[port] = null;
    return had;
}

// 某段輸入文字會走過哪些連線:依序是「起點.出口」(例:start.next、ask.trueNext)。
// 流程沒接完時就走到斷掉為止(不丟出例外)
export function pathEdges(nodes, input) {
    const byId = new Map(nodes.map(node => [String(node?.id), node]));
    let node = nodes.find(item => item?.type === 'trigger') ?? null;
    const edges = [];
    for (let step = 0; node && step <= LIMITS.nodesMax; step++) {
        const port = node.type === 'trigger' ? 'next' : node.type === 'condition' ? (matches(node, input) ? 'trueNext' : 'falseNext') : null;
        if (!port) break;
        edges.push(`${node.id}.${port}`);
        node = byId.get(String(node[port])) ?? null;
    }
    return edges;
}

// 連線的路徑:從出口的中心到目標卡片左側的中心,水平的貝茲曲線(目標在左邊時也彎得回來)
export function edgePath(x1, y1, x2, y2) {
    const bend = Math.max(48, Math.abs(x2 - x1) / 2);
    return `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(x1 + bend)} ${Math.round(y1)}, ${Math.round(x2 - bend)} ${Math.round(y2)}, ${Math.round(x2)} ${Math.round(y2)}`;
}

// 畫布的大小:至少容納畫布的可視範圍與所有節點,四周再留一段空白
export function worldSize(nodes, visible = { width: 0, height: 0 }) {
    const right = Math.max(0, ...nodes.map(node => (Number(node.x) || 0) + CARD.width));
    const bottom = Math.max(0, ...nodes.map(node => (Number(node.y) || 0) + CARD.height));
    return {
        width: Math.ceil(Math.max(Number(visible.width) || 0, right + CARD.margin)),
        height: Math.ceil(Math.max(Number(visible.height) || 0, bottom + CARD.margin))
    };
}

// 放新節點的位置:從 (x, y) 開始,會壓到別的卡片就往右下挪(往下挪一個卡片的高度,一步就讓開)
export function freeSpot(nodes, x, y) {
    const overlaps = (left, top) => nodes.some(node => {
        const ox = Number(node.x) || 0, oy = Number(node.y) || 0;
        return left < ox + CARD.width + 16 && ox < left + CARD.width + 16 && top < oy + CARD.height + 16 && oy < top + CARD.height + 16;
    });
    let left = Math.round(x), top = Math.round(y);
    for (let tries = 0; overlaps(left, top) && tries < 40; tries++) { left += 40; top += CARD.height + 24; }
    return { x: left, y: top };
}

// 還沒被用掉的名稱:faq、faq-2、faq-3…(範本與匯入時取名用)
export function uniqueName(base, taken) {
    const used = new Set(taken.map(name => String(name).toLowerCase()));
    const root = String(base ?? '') || 'flow';
    if (!used.has(root.toLowerCase())) return root;
    for (let index = 2; ; index++) if (!used.has(`${root}-${index}`.toLowerCase())) return `${root}-${index}`;
}
