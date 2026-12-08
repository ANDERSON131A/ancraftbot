// editor.js — 節點流程的拖曳編輯器:主控台「編輯器」頁籤的頁面腳本(在瀏覽器裡執行)
// 掛載契約(見 app.js 的自訂頁籤):mount(panel, { api, guildId, moduleId, el, toast, confirm, form, text }) → view;離開頁面時 unmount(view)
// 流程的驗證與執行來自 engine.mjs(與 Node 的插件是同一份);節點的操作與幾何來自 editing.mjs。
// 內容一律經 el() 以 textContent 呈現;位置經 CSSOM 設定(主控台的 CSP 禁止內嵌樣式)。
// 頂層只有定義:Node 可以直接 import(測試據此確認語法與掛載契約)

import { LIMITS, MODES, PORTS, PRESETS, checkFlow, layoutNodes, packFlow, runFlow, unpackFlow } from './engine.mjs';
import { CARD, NODE_META, addNode, connect, disconnect, edgePath, freeSpot, nodeSummary, pathEdges, removeNode, toneOf, uniqueName, worldSize } from './editing.mjs';

// 各狀態下那顆主要按鈕做的轉移:[目標狀態, 動詞]
const PUBLISH = { '草稿': ['啟用中', '發布'], '已停用': ['啟用中', '重新發布'], '啟用中': ['已停用', '停用'] };
const ON = '啟用中';
const FLOW_FIELDS = [
    { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.nameMax, hint: '/flow run 選單裡的識別名稱:小寫英數、底線、連字號,或中文' },
    { key: 'title', label: '標題', type: 'text', max: LIMITS.titleMax, hint: '選單上顯示的名稱;留空就用名稱' },
    { key: 'description', label: '說明', type: 'textarea', max: LIMITS.descriptionMax }
];
const SVG_NS = 'http://www.w3.org/2000/svg';

const svg = (tag, attrs = {}) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
};
const clone = value => JSON.parse(JSON.stringify(value));
const clear = node => { node.replaceChildren(); return node; };   // 回傳節點本身,可以接著 append

export function mount(panel, { api, guildId, moduleId, el, toast, confirm, form, text }) {
    const base = `/api/guilds/${guildId}/modules/${moduleId}`;
    const field = (label, control) => el('label', { class: 'field' }, el('span', { class: 'field-label', text: label }), control);
    let alive = true;                 // unmount 之後就不再碰 DOM(非同步的工作可能才剛回來)
    const flows = [];                 // 伺服器上的流程(左側清單)
    let current = null;               // 編輯中的流程;saved = 最後一次載入或儲存時的樣子(據此知道有沒有未儲存的變更)
    let selected = null;              // 選取的節點 id
    let linking = null;               // 接線中:{ id, port }
    let linkPoint = null;             // 接線中,游標在畫布上的位置
    let preview = null;               // 預覽結果:{ nodes, edges, reply, path }
    let previewText = '';             // 預覽的輸入文字(右欄重畫時留著)
    let conflict = null;              // 儲存時版本不符:{ version }
    const cards = new Map();          // 節點 id → 卡片元素

    // ── 骨架 ───────────────────────────────────────────────────
    const list = el('ul', { class: 'flow-list', 'aria-label': '流程清單' });
    const side = el('div', { class: 'flow-side' },
        el('button', { type: 'button', class: 'btn btn-primary btn-wide', onclick: newFlow }, '新增流程'), list);

    const edges = svg('svg', { class: 'flow-edges', 'aria-hidden': 'true' });
    const world = el('div', { class: 'flow-world' }, edges);
    const canvas = el('div', { class: 'flow-canvas', tabindex: '0', role: 'application', 'aria-label': '流程畫布' }, world);
    const inspector = el('aside', { class: 'flow-inspector', 'aria-label': '節點屬性' });

    const title = el('strong', { class: 'flow-title' });
    const status = el('span', { class: 'badge' });
    const saveState = el('span', { class: 'flow-save-state' });
    const renameButton = el('button', { type: 'button', class: 'btn', onclick: rename }, '名稱與說明');
    const publishButton = el('button', { type: 'button', class: 'btn btn-primary', onclick: togglePublish }, '發布');
    const head = el('div', { class: 'flow-head' },
        el('div', { class: 'flow-head-text' }, title, status, saveState),
        el('div', { class: 'btn-row' }, renameButton, publishButton));

    const presetSelect = el('select', { class: 'flow-presets', 'aria-label': '從範本新增流程' },
        el('option', { value: '' }, '從範本新增…'), ...PRESETS.map(preset => el('option', { value: preset.id }, preset.label)));
    presetSelect.addEventListener('change', () => {
        const preset = PRESETS.find(item => item.id === presetSelect.value);
        presetSelect.value = '';
        if (preset) fromPreset(preset);
    });
    const addCondition = el('button', { type: 'button', class: 'btn', onclick: () => add('condition') }, '＋ 條件');
    const addReply = el('button', { type: 'button', class: 'btn', onclick: () => add('reply') }, '＋ 回覆');
    const layoutButton = el('button', { type: 'button', class: 'btn', onclick: autoLayout }, '自動排版');
    const exportButton = el('button', { type: 'button', class: 'btn', onclick: exportFlow }, '匯出');
    const saveButton = el('button', { type: 'button', class: 'btn btn-primary', onclick: save }, '儲存');
    const revertButton = el('button', { type: 'button', class: 'btn', onclick: revert }, '捨棄變更');
    const toolbar = el('div', { class: 'flow-toolbar' },
        addCondition, addReply, layoutButton,
        el('span', { class: 'flow-sep', 'aria-hidden': 'true' }),
        presetSelect,
        el('button', { type: 'button', class: 'btn', onclick: importFlow }, '匯入'), exportButton,
        el('span', { class: 'flow-sep', 'aria-hidden': 'true' }),
        revertButton, saveButton);
    const notice = el('div', { class: 'flow-notice' });
    const check = el('div', { class: 'flow-check', 'aria-live': 'polite' });
    const root = el('section', { class: 'flow-editor', 'aria-label': '節點流程編輯器' },
        head, toolbar, notice, el('div', { class: 'flow-body' }, side, canvas, inspector), check);
    panel.append(root);

    // ── 狀態 ───────────────────────────────────────────────────
    const payloadOf = () => ({ name: current.name, title: current.title, description: current.description, nodes: current.nodes });
    const isDirty = () => current != null && JSON.stringify(payloadOf()) !== JSON.stringify({ name: current.saved.name, title: current.saved.title, description: current.saved.description, nodes: current.saved.nodes });

    // 載入一筆記錄到畫布上
    function adopt(record) {
        conflict = null; linking = null; linkPoint = null; preview = null;
        current = record ? { ...record, nodes: clone(record.nodes ?? []), saved: clone(record) } : null;
        root.classList.remove('linking');
    }

    // 清單上有東西變了(新增、儲存、狀態轉移):以伺服器上的為準
    async function loadList() {
        const data = await api.get(`${base}/records?limit=100`);
        if (!alive) return;
        flows.length = 0;
        flows.push(...data.records);
        renderList();
    }

    // 重新載入清單,並開啟指定的流程(畫布上未儲存的變更會被捨棄);沒指定就開最新的
    async function load(id = null) {
        await loadList();
        if (!alive) return;
        const wanted = id ?? flows[0]?.id ?? null;
        const record = wanted == null ? null : flows.find(item => String(item.id) === String(wanted)) ?? null;
        previewText = '';
        adopt(record);
        afterOpen();
    }

    function afterOpen() {
        renderList();                 // 清單上標示作用中的那一項
        select(null);
        changed({ rebuild: true });
    }

    // 畫面上的東西改了。rebuild = 結構變了(節點增減、接線、載入):畫布重畫
    function changed({ rebuild = false } = {}) {
        // 節點換成新的物件時(儲存、排版、載入),右欄也要重畫:輸入框才會綁到現在的節點
        if (rebuild) { renderCanvas(); renderInspector(); }
        renderHead();
        renderCheck();
    }

    // ── 左側清單 ───────────────────────────────────────────────
    function renderList() {
        clear(list);
        if (flows.length === 0) list.append(el('li', { class: 'muted flow-list-empty', text: '還沒有流程。按「新增流程」,或從右上角的範本建立。' }));
        for (const record of flows) {
            list.append(el('li', {}, el('button', {
                type: 'button', class: `flow-pick${current != null && String(current.id) === String(record.id) ? ' active' : ''}`,
                onclick: () => switchTo(record.id)
            },
                el('strong', { text: record.title || record.name }),
                el('span', { class: 'flow-pick-meta' },
                    el('span', { class: `badge${record.status === ON ? ' flow-badge-on' : ''}`, text: record.status }),
                    el('code', { text: `/${record.name}` })))));
        }
    }

    // 畫布上有未儲存的變更時先問過(換到別的流程、新增流程都一樣)
    async function mayLeave(verb) {
        if (!isDirty()) return true;
        return (await confirm({ title: '有尚未儲存的變更', message: `${verb}的話,畫布上這個流程還沒儲存的修改會消失。`, confirm: `捨棄並${verb}`, danger: true })) && alive;
    }

    async function switchTo(id) {
        if (current != null && String(current.id) === String(id)) return;
        if (!(await mayLeave('切換'))) return;
        if (!alive) return;
        const record = flows.find(item => String(item.id) === String(id)) ?? null;
        if (!record) return;
        previewText = '';
        adopt(record);
        afterOpen();
    }

    // ── 標題列 ─────────────────────────────────────────────────
    function renderHead() {
        const on = current?.status === ON;
        const dirty = isDirty();
        title.textContent = current ? (current.title || current.name) : '還沒有開啟流程';
        status.textContent = current?.status ?? '';
        status.className = `badge${on ? ' flow-badge-on' : ''}`;
        saveState.textContent = current ? (dirty ? '有尚未儲存的變更' : `已儲存 · 第 ${current.version} 版`) : '';
        saveState.classList.toggle('flow-dirty', dirty);
        saveButton.disabled = revertButton.disabled = current == null || !dirty;
        renameButton.disabled = publishButton.disabled = addCondition.disabled = addReply.disabled = layoutButton.disabled = exportButton.disabled = current == null;
        publishButton.textContent = current ? PUBLISH[current.status][1] : '發布';
        publishButton.classList.toggle('btn-primary', !on);
        head.hidden = check.hidden = current == null;
    }

    // ── 畫布 ───────────────────────────────────────────────────
    const place = (card, node) => {
        card.style.left = `${Math.round(Number(node.x) || 0)}px`;
        card.style.top = `${Math.round(Number(node.y) || 0)}px`;
    };

    // 某個元素的中心,以畫布原點為準(從實際的 DOM 量:滾動與卡片高度都不必另外算)
    function centerOf(target) {
        const origin = world.getBoundingClientRect();
        const rect = target.getBoundingClientRect();
        return { x: rect.left + rect.width / 2 - origin.left, y: rect.top + rect.height / 2 - origin.top };
    }

    function cardOf(node, problems) {
        const id = String(node.id);
        const card = el('div', {
            class: `flow-node ${node.type}${selected === id ? ' selected' : ''}${preview?.nodes.includes(id) ? ' is-path' : ''}${problems.some(text => text.startsWith(`${id}:`)) ? ' is-problem' : ''}`,
            role: 'button', tabindex: '0', 'aria-label': `${NODE_META[node.type].label}節點 ${id}`,
            dataset: { id },
            onclick: () => (linking ? finishLink(node) : select(node)),
            onkeydown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(node); } }
        },
            el('div', { class: 'flow-node-head', onpointerdown: event => drag(node, event) },
                el('span', { class: 'flow-node-kind', text: NODE_META[node.type].label }), el('span', { class: 'flow-node-id', text: id })),
            el('div', { class: 'flow-node-text', text: nodeSummary(node) }),
            el('span', { class: 'flow-port in', 'aria-hidden': 'true' }),
            ...(PORTS[node.type] ?? []).map(([port, label]) => el('div', { class: 'flow-port-row' },
                el('span', { text: label }),
                el('button', {
                    type: 'button', class: `flow-port out ${toneOf(port)}${linking?.id === id && linking.port === port ? ' active' : ''}`,
                    dataset: { port }, title: `「${label}」:點我,再點要接到的節點`, 'aria-label': `${id} 的「${label}」出口`,
                    onclick: event => { event.stopPropagation(); startLink(node, port); }
                }))));
        place(card, node);
        cards.set(id, card);
        return card;
    }

    function renderCanvas() {
        clear(world).append(edges);
        cards.clear();
        if (current) {
            const result = checkFlow(payloadOf());
            const problems = result.ok ? [] : result.problems;
            world.append(...current.nodes.map(node => cardOf(node, problems)));
        } else {
            world.append(el('p', { class: 'flow-empty', text: '從左側選一個流程,或按「新增流程」開始;也可以從範本建立。' }));
        }
        sizeWorld();
        drawEdges();
    }

    function sizeWorld() {
        const size = worldSize(current?.nodes ?? [], { width: canvas.clientWidth, height: canvas.clientHeight });
        world.style.width = `${size.width}px`;
        world.style.height = `${size.height}px`;
    }

    let temp = null;                  // 接線中的虛線
    function drawEdges() {
        clear(edges);
        temp = null;
        if (current) {
            for (const node of current.nodes) {
                for (const [port] of PORTS[node.type] ?? []) {
                    const from = cards.get(String(node.id))?.querySelector(`.flow-port[data-port="${port}"]`);
                    const target = node[port] == null ? null : cards.get(String(node[port]));
                    if (!from || !target) continue;
                    const a = centerOf(from), b = centerOf(target.querySelector('.flow-port.in'));
                    const d = edgePath(a.x, a.y, b.x, b.y);
                    const key = `${node.id}.${port}`;
                    const hit = svg('path', { class: 'flow-edge-hit', d });
                    hit.addEventListener('click', event => { event.stopPropagation(); breakLink(node, port); });
                    edges.append(hit, svg('path', { class: `flow-edge ${toneOf(port)}${preview?.edges.includes(key) ? ' is-path' : ''}`, d }));
                }
            }
        }
        if (linking && linkPoint) {
            const from = cards.get(linking.id)?.querySelector(`.flow-port[data-port="${linking.port}"]`);
            if (from) {
                const a = centerOf(from);
                temp = svg('path', { class: 'flow-edge-temp', d: edgePath(a.x, a.y, linkPoint.x, linkPoint.y) });
                edges.append(temp);
            }
        }
    }

    // 拖曳卡片(按住標題列)
    function drag(node, event) {
        if (event.button !== 0) return;
        select(node);
        event.preventDefault();
        const handle = event.currentTarget;
        const startX = Number(node.x) || 0, startY = Number(node.y) || 0;
        const { clientX: x0, clientY: y0 } = event;
        const card = cards.get(String(node.id));
        let moved = false;
        const onMove = move => {
            const dx = move.clientX - x0, dy = move.clientY - y0;
            if (!moved && Math.hypot(dx, dy) < 4) return;
            moved = true;
            node.x = Math.max(0, Math.round(startX + dx));
            node.y = Math.max(0, Math.round(startY + dy));
            place(card, node);
            drawEdges();
        };
        const onUp = () => {
            handle.removeEventListener('pointermove', onMove);
            handle.removeEventListener('pointerup', onUp);
            handle.removeEventListener('pointercancel', onUp);
            if (moved) changed();
        };
        handle.setPointerCapture(event.pointerId);
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
        handle.addEventListener('pointercancel', onUp);
    }

    function select(node) {
        selected = node ? String(node.id) : null;
        for (const [id, card] of cards) card.classList.toggle('selected', id === selected);
        renderInspector();
    }

    // ── 接線 ───────────────────────────────────────────────────
    function startLink(node, port) {
        const id = String(node.id);
        linking = linking?.id === id && linking.port === port ? null : { id, port };
        linkPoint = null;
        root.classList.toggle('linking', linking != null);
        for (const [cardId, card] of cards) {
            for (const button of card.querySelectorAll('.flow-port.out')) button.classList.toggle('active', linking?.id === cardId && linking.port === button.dataset.port);
        }
        drawEdges();
        toast(linking ? `點一下要讓「${id}」的「${PORTS[node.type].find(([name]) => name === port)[1]}」接到的節點(Esc 取消)` : '已取消接線', 'info');
    }

    function cancelLink() {
        linking = null; linkPoint = null;
        root.classList.remove('linking');
        for (const card of cards.values()) for (const button of card.querySelectorAll('.flow-port.out')) button.classList.remove('active');
        drawEdges();
    }

    function finishLink(node) {
        const { id, port } = linking;
        linking = null; linkPoint = null;
        root.classList.remove('linking');
        const problem = connect(current, id, port, String(node.id));
        if (problem) toast(problem, 'err');
        preview = null;
        select(current.nodes.find(item => String(item.id) === id) ?? null);
        changed({ rebuild: true });
    }

    function breakLink(node, port) {
        disconnect(current, String(node.id), port);
        preview = null;
        select(node);
        changed({ rebuild: true });
        toast(`已拆除「${node.id}」的連線(點出口再點目標就能接回去)`, 'info');
    }

    // 畫布:空白處拖曳 = 平移;接線中點空白處 = 取消
    canvas.addEventListener('pointerdown', event => {
        if (event.target.closest('.flow-node') || event.target.closest('.flow-edge-hit')) return;
        if (linking) { cancelLink(); select(null); return; }
        if (event.button !== 0 && event.button !== 1) return;
        const { scrollLeft, scrollTop } = canvas;
        const { clientX: x0, clientY: y0 } = event;
        let moved = false;
        canvas.classList.add('panning');
        canvas.setPointerCapture(event.pointerId);
        const onMove = move => {
            if (!moved && Math.hypot(move.clientX - x0, move.clientY - y0) < 4) return;
            moved = true;
            canvas.scrollLeft = scrollLeft - (move.clientX - x0);
            canvas.scrollTop = scrollTop - (move.clientY - y0);
        };
        const onUp = () => {
            canvas.classList.remove('panning');
            canvas.removeEventListener('pointermove', onMove);
            canvas.removeEventListener('pointerup', onUp);
            canvas.removeEventListener('pointercancel', onUp);
            if (!moved) select(null);
        };
        canvas.addEventListener('pointermove', onMove);
        canvas.addEventListener('pointerup', onUp);
        canvas.addEventListener('pointercancel', onUp);
    });
    canvas.addEventListener('pointermove', event => {
        if (!linking) return;
        const origin = world.getBoundingClientRect();
        linkPoint = { x: event.clientX - origin.left, y: event.clientY - origin.top };
        drawEdges();
    });

    // ── 右欄:預覽、節點屬性 ─────────────────────────────────────
    function previewCard() {
        const input = el('input', { type: 'text', maxlength: LIMITS.inputMax, value: previewText, placeholder: '例如:請問價格多少?', 'aria-label': '預覽用的輸入文字' });
        const output = el('div', { class: 'flow-preview-out', hidden: preview == null });
        const show = () => {
            output.hidden = preview == null;
            clear(output);
            if (preview) output.append(el('div', { class: 'flow-preview-reply', text: preview.reply || '(走不到任何回覆節點)' }), el('div', { class: 'muted small', text: `路徑:開始 → ${preview.path.join(' → ') || '(沒有起步)'}` }));
        };
        const run = () => {
            if (!current) return;
            previewText = input.value;
            const { reply, path } = runFlow(current, previewText);
            preview = { reply, path, nodes: path, edges: pathEdges(current.nodes, previewText) };
            show();
            renderCanvas();
        };
        input.addEventListener('input', () => { previewText = input.value; });
        input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); run(); } });
        show();
        return el('section', { class: 'flow-panel', hidden: current == null },
            el('h3', { text: '測試預覽' }),
            el('div', { class: 'flow-preview' }, input, el('button', { type: 'button', class: 'btn', onclick: run }, '執行')),
            el('p', { class: 'hint', text: '輸入成員會輸入的文字:畫布會亮出流程走的路,這裡顯示最後回覆的內容。不會送出任何訊息。' }),
            output);
    }

    // 右欄的輸入框一律寫進 current.nodes 裡「現在」的那個節點(節點物件會在儲存、排版之後被換掉)
    const liveNode = id => current?.nodes.find(item => String(item.id) === String(id)) ?? null;

    function nodeCard(node) {
        const section = el('section', { class: 'flow-panel' },
            el('h3', { text: `${NODE_META[node.type].label}節點` }), el('code', { class: 'flow-node-code', text: String(node.id) }));
        if (node.type === 'trigger') {
            section.append(el('p', { class: 'muted', text: '流程的起點:成員執行 /flow run 時從「接著」往下走。整個流程只有這一個觸發節點。' }));
        }
        if (node.type === 'condition') {
            const mode = el('select', { 'aria-label': '比對方式' }, ...MODES.map(item => el('option', { value: item.value, selected: item.value === node.mode }, item.label)));
            const value = el('input', { type: 'text', maxlength: LIMITS.valueMax, value: String(node.value ?? ''), 'aria-label': '比對文字', placeholder: '要比對的文字,例如:價格' });
            mode.addEventListener('change', () => { const live = liveNode(node.id); if (live) { live.mode = mode.value; afterEdit(live); } });
            value.addEventListener('input', () => { const live = liveNode(node.id); if (live) { live.value = value.value; afterEdit(live); } });
            section.append(field('比對方式', mode), field('比對文字', value),
                el('p', { class: 'hint', text: '成員輸入的文字符合時走「是」,不符合走「否」。比對不分大小寫。' }));
        }
        if (node.type === 'reply') {
            const area = el('textarea', { rows: 7, maxlength: LIMITS.textMax, 'aria-label': '回覆文字' }, String(node.text ?? ''));
            const count = el('span', { class: 'hint' });
            const show = () => { count.textContent = `${area.value.length} / ${LIMITS.textMax}`; };
            area.addEventListener('input', () => { const live = liveNode(node.id); if (live) { live.text = area.value; afterEdit(live); } show(); });
            show();
            section.append(field('回覆文字', area), count, el('p', { class: 'hint', text: '成員在 Discord 看到的內容。可以分行。' }));
        }
        // 每個出口一個選單:拉線之外的另一個接法(鍵盤也操作得到)
        for (const [port, label] of PORTS[node.type] ?? []) {
            const target = el('select', { 'aria-label': `「${label}」接到` },
                el('option', { value: '', selected: node[port] == null || node[port] === '' }, '(還沒接)'),
                ...current.nodes.filter(item => String(item.id) !== String(node.id)).map(item => el('option', {
                    value: String(item.id), selected: String(node[port] ?? '') === String(item.id)
                }, `${item.id} · ${NODE_META[item.type].label}`)));
            target.addEventListener('change', () => {
                const live = liveNode(node.id);
                if (!live) return;
                live[port] = target.value || null;
                preview = null;
                changed({ rebuild: true });
            });
            section.append(field(`「${label}」接到`, target));
        }
        if (node.type !== 'trigger') section.append(el('button', { type: 'button', class: 'btn btn-danger', onclick: () => remove(node) }, '刪除這個節點'));
        return section;
    }

    function flowCard() {
        const row = (term, value) => [el('dt', { text: term }), el('dd', { text: value })];
        return el('section', { class: 'flow-panel' },
            el('h3', { text: '流程資訊' }),
            el('dl', { class: 'kv' },
                ...row('名稱', current.name), ...row('標題', current.title || current.name), ...row('說明', current.description || '—'),
                ...row('節點', `${current.nodes.length} / ${LIMITS.nodesMax}`)),
            el('p', { class: 'hint', text: '操作:拖曳卡片移動;點卡片右側的出口(●),再點目標卡片,就接上一條線;點線可以拆除。點一張卡片,這裡會出現它的內容與接線選單。' }));
    }

    function renderInspector() {
        const node = current?.nodes.find(item => String(item.id) === selected) ?? null;
        clear(inspector).append(previewCard(), ...(current ? [node ? nodeCard(node) : flowCard()] : []));
    }

    // 內容改了:卡片上的一行摘要跟著換;位置與接線沒變,畫布不必重畫(重畫會讓正在輸入的欄位失焦)
    function afterEdit(node) {
        const text = cards.get(String(node.id))?.querySelector('.flow-node-text');
        if (text) text.textContent = nodeSummary(node);
        clearPreview();
        changed();
    }

    // 上一次預覽的路徑與結果不再對應現在的流程:收起來(不重畫畫布)
    function clearPreview() {
        if (!preview) return;
        preview = null;
        for (const card of cards.values()) card.classList.remove('is-path');
        for (const edge of edges.querySelectorAll('.flow-edge')) edge.classList.remove('is-path');
        const out = inspector.querySelector('.flow-preview-out');
        if (out) out.hidden = true;
    }

    // ── 檢查結果 ────────────────────────────────────────────────
    function renderCheck() {
        clear(check);
        clear(notice);
        if (!current) return;
        if (conflict) notice.append(el('div', { class: 'banner warn' },
            el('p', {}, '這個流程在編輯期間被改過(', el('strong', { text: `伺服器上是第 ${conflict.version} 版` }), '),可能是「管理」頁籤或另一個視窗。畫布上的內容還在:'),
            el('div', { class: 'btn-row' },
                el('button', { type: 'button', class: 'btn', onclick: () => load(current.id) }, '載入伺服器上的版本'),
                el('button', { type: 'button', class: 'btn btn-danger', onclick: () => { current.version = conflict.version; conflict = null; save(); } }, '以畫布上的內容覆蓋'))));
        const result = checkFlow(payloadOf());
        if (result.ok) {
            check.append(el('p', { class: 'flow-ok', text: `檢查通過:${current.nodes.length} 個節點,沒有問題。` }));
            return;
        }
        check.append(el('p', { class: 'flow-problems-head', text: `還有 ${result.problems.length} 個問題要處理(處理完才能儲存與發布):` }),
            el('ul', { class: 'flow-problems' }, result.problems.map(text => el('li', { text }))));
    }

    // ── 節點的增減 ─────────────────────────────────────────────
    function add(type) {
        if (!current) return;
        const spot = freeSpot(current.nodes,
            canvas.scrollLeft + canvas.clientWidth / 2 - CARD.width / 2,
            canvas.scrollTop + canvas.clientHeight / 2 - CARD.height / 2);
        let node;
        try { node = addNode(current, type, spot); } catch (error) { toast(error.message, 'err'); return; }
        preview = null;
        select(node);
        changed({ rebuild: true });
    }

    async function remove(node) {
        if (!(await confirm({ title: `刪除節點:${node.id}`, message: '接到這個節點的連線會一併拆除。', confirm: '刪除', danger: true })) || !alive || !current) return;
        removeNode(current, String(node.id));
        preview = null;
        select(null);
        changed({ rebuild: true });
    }

    async function autoLayout() {
        const mine = current;
        if (!mine || !(await confirm({ title: '自動排版', message: '所有卡片會依流程的順序重新排列;手動拖曳過的位置會被覆蓋。', confirm: '排版' })) || !alive || current !== mine) return;
        mine.nodes = layoutNodes(mine.nodes.map(({ x, y, ...node }) => node));
        changed({ rebuild: true });
    }

    async function rename() {
        const mine = current;
        const filled = await form({ title: '名稱與說明', fields: FLOW_FIELDS, values: { name: mine.name, title: mine.title, description: mine.description } });
        if (!filled || !alive || current !== mine) return;
        mine.name = filled.name?.trim() ?? '';
        mine.title = filled.title?.trim() ?? '';
        mine.description = filled.description ?? '';
        preview = null;
        changed();
        renderInspector();              // 右欄的「流程資訊」跟著更新
    }

    function revert() {
        const { saved } = current;
        Object.assign(current, { name: saved.name, title: saved.title, description: saved.description, nodes: clone(saved.nodes ?? []) });
        preview = null; conflict = null;
        afterOpen();
        toast('已回到最後一次儲存的樣子', 'info');
    }

    // ── 儲存、發布 ─────────────────────────────────────────────
    // 存得下來的流程一定是合格的(啟用中的流程隨時都執行得了一個回覆)
    async function save() {
        if (!current) return false;
        const result = checkFlow(payloadOf());
        if (!result.ok) { toast('流程還有問題,不能儲存:請看畫布下方的檢查結果', 'err'); return false; }
        const flow = result.flow;
        try {
            const { record } = await api.post(`${base}/records`, {
                record: { id: current.id, name: flow.name, title: flow.title, description: flow.description, nodes: flow.nodes }, version: current.version
            });
            if (!alive) return true;
            Object.assign(current, { name: record.name, title: record.title, description: record.description, nodes: clone(record.nodes ?? []), version: record.version, status: record.status, updatedAt: record.updatedAt, saved: clone(record) });
            conflict = null;
            await loadList();
            if (!alive) return true;
            changed({ rebuild: true });
            toast('已儲存', 'ok');
            return true;
        } catch (error) {
            if (!alive) return false;
            if (error.code === 'CONFLICT') { conflict = { version: error.version }; renderCheck(); toast('這個流程剛被改過:請看畫布上方的說明', 'err'); }
            else toast(error.message, 'err');
            return false;
        }
    }

    async function togglePublish() {
        if (!current) return;
        if (isDirty() && !(await save())) return;
        const [to, verb] = PUBLISH[current.status];
        try {
            const { record } = await api.post(`${base}/records/${encodeURIComponent(current.id)}/transition`, { to, version: current.version });
            if (!alive) return;
            Object.assign(current, { version: record.version, status: record.status, saved: { ...current.saved, version: record.version, status: record.status } });
            await loadList();
            if (!alive) return;
            changed();
            toast(`${verb}完成:${current.title || current.name} → ${record.status}`, 'ok');
        } catch (error) {
            if (!alive) return;
            toast(error.message, 'err');
            load(current.id).catch(() => {});
        }
    }

    // ── 新增:空白、範本、匯入 ──────────────────────────────────
    // 送出一筆新流程。成功回傳 null(並載入它);失敗回傳給使用者看的訊息,表單留在畫面上
    async function createRecord(record) {
        try {
            const { record: saved } = await api.post(`${base}/records`, { record, version: null });
            if (!alive) return null;
            previewText = '';
            adopt(saved);
            await loadList();
            if (!alive) return null;
            afterOpen();
            toast(`已建立「${saved.title || saved.name}」`, 'ok');
            return null;
        } catch (error) { return error.message; }
    }

    async function newFlow() {
        let values = {}, problem = '';
        for (;;) {
            const filled = await form({ title: '新增流程', description: problem || '新流程從「觸發 → 回覆」開始,建立後在畫布上加上條件。', fields: FLOW_FIELDS, values, submit: '建立' });
            if (!filled || !alive || !(await mayLeave('建立'))) return;
            values = filled;
            problem = await createRecord({ name: filled.name?.trim() ?? '', title: filled.title?.trim() ?? '', description: filled.description ?? '' });
            if (!problem) return;
        }
    }

    async function fromPreset(preset) {
        let values = { name: uniqueName(preset.id, flows.map(record => record.name)), title: preset.label, description: preset.description }, problem = '';
        for (;;) {
            const filled = await form({ title: `從範本新增:${preset.label}`, description: problem || preset.description, fields: FLOW_FIELDS, values, submit: '建立' });
            if (!filled || !alive || !(await mayLeave('建立'))) return;
            values = filled;
            const name = filled.name?.trim() ?? '';
            problem = await createRecord({ name, title: filled.title?.trim() || preset.label, description: filled.description ?? '', nodes: preset.build(name).nodes });
            if (!problem) return;
        }
    }

    async function importFlow() {
        let values = { json: '', name: '' }, problem = '';
        const fields = [
            { key: 'json', label: '流程 JSON', type: 'textarea', required: true, max: 200000 },
            { key: 'name', label: '新流程的名稱', type: 'text', max: LIMITS.nameMax, hint: '留空就用檔案裡的名稱;伺服器裡已經有同名的流程時,請換一個' }
        ];
        for (;;) {
            const filled = await form({
                title: '匯入流程(JSON)', submit: '匯入', fields, values,
                description: problem || '貼上以「匯出」得到的流程 JSON。會建立一個新流程,節點的位置照檔案裡的排。'
            });
            if (!filled || !alive || !(await mayLeave('匯入'))) return;
            values = filled;
            const result = unpackFlow(filled.json, { name: filled.name?.trim() || undefined });
            if (!result.ok) { problem = `無法匯入:${result.problems.join(';')}`; continue; }
            problem = await createRecord({ ...result.flow, description: result.flow.description ?? '' });
            if (!problem) return;
        }
    }

    function exportFlow() {
        if (!current) return;
        const result = checkFlow(payloadOf());
        const content = JSON.stringify(packFlow(result.ok ? result.flow : { ...payloadOf(), title: current.title || current.name }), null, 2);
        const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
        const link = el('a', { href: url, download: `${current.name}.json` });
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        text({ title: `匯出:${current.title || current.name}`, text: content, hint: '已同時下載成檔案。把這段文字貼到另一個伺服器的「匯入」,流程就帶過去了。' });
    }

    // ── 收尾與全域事件 ─────────────────────────────────────────
    const onKeydown = event => {
        if (event.key === 'Escape' && linking) { cancelLink(); toast('已取消接線', 'info'); }
    };
    const onBeforeUnload = event => {
        if (!isDirty()) return;
        event.preventDefault();
        event.returnValue = '';
    };
    const observer = new ResizeObserver(() => { sizeWorld(); drawEdges(); });
    observer.observe(canvas);
    document.addEventListener('keydown', onKeydown);
    window.addEventListener('beforeunload', onBeforeUnload);
    load().catch(error => { if (alive) toast(error.message, 'err'); });

    return {
        stop() {
            alive = false;
            observer.disconnect();
            document.removeEventListener('keydown', onKeydown);
            window.removeEventListener('beforeunload', onBeforeUnload);
        }
    };
}

export function unmount(view) {
    view?.stop?.();
}
