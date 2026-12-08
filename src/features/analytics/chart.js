// chart.js — 社群分析的趨勢圖(主控台自訂頁籤)。
// 頂層只有定義:瀏覽器動態 import,mount(panel, { api, guildId, moduleId, el, toast }) → view。
// 資料來源:GET /api/guilds/<id>/modules/analytics/data(每日計數,舊 → 新)。
// CSP 禁止內嵌樣式:全部用 DOM API 與 SVG 屬性,樣式類別定義在 app.css。

const WIDTH = 720;
const HEIGHT = 260;
const PADDING = { top: 16, right: 16, bottom: 34, left: 44 };
const SERIES = [
    { key: 'messages', label: '訊息量', color: '#3498db', kind: 'line' },
    { key: 'active', label: '活躍成員', color: '#27ae60', kind: 'line' },
    { key: 'joins', label: '新成員', color: '#e67e22', kind: 'bar' },
    { key: 'leaves', label: '離開', color: '#e74c3c', kind: 'bar' }
];

const svgEl = (name, attrs = {}) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
};

// 折線的路徑:資料點按比例對到畫布,沒有資料的日子以 0 計
function linePath(values, max, box) {
    const step = values.length > 1 ? box.width / (values.length - 1) : 0;
    return values.map((value, index) => {
        const x = box.x + index * step;
        const y = box.y + box.height - (max > 0 ? (value / max) * box.height : 0);
        return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
}

function render(el, days, visible) {
    el.replaceChildren();
    const wrap = document.createElement('div');
    wrap.className = 'chart-wrap';
    const svg = svgEl('svg', { class: 'chart-svg', viewBox: `0 0 ${WIDTH} ${HEIGHT}`, role: 'img', 'aria-label': '社群趨勢圖' });

    const box = { x: PADDING.left, y: PADDING.top, width: WIDTH - PADDING.left - PADDING.right, height: HEIGHT - PADDING.top - PADDING.bottom };
    const bars = SERIES.filter(series => visible.has(series.key) && series.kind === 'bar');
    const maxValue = Math.max(1, ...days.map(day => Math.max(...SERIES.filter(series => visible.has(series.key)).map(series => day[series.key] ?? 0))));
    const gridLines = 4;
    for (let index = 0; index <= gridLines; index++) {
        const y = box.y + (box.height / gridLines) * index;
        svg.appendChild(svgEl('line', { x1: box.x, y1: y, x2: box.x + box.width, y2: y, class: 'chart-grid' }));
        const label = svgEl('text', { x: box.x - 6, y: y + 4, class: 'chart-tick', 'text-anchor': 'end' });
        label.textContent = String(Math.round(maxValue * (1 - index / gridLines)));
        svg.appendChild(label);
    }

    // 長條(進/出):每個日期一格,可見的長條系列並排在格子裡
    const step = days.length > 0 ? box.width / days.length : box.width;
    const groupWidth = step * 0.7;
    bars.forEach((series, order) => {
        days.forEach((day, index) => {
            const value = day[series.key] ?? 0;
            if (value <= 0) return;
            const height = (value / maxValue) * box.height;
            const width = groupWidth / bars.length;
            svg.appendChild(svgEl('rect', {
                x: box.x + index * step + (step - groupWidth) / 2 + order * width,
                y: box.y + box.height - height,
                width: Math.max(1, width - 1.5),
                height,
                fill: series.color,
                class: 'chart-bar'
            }));
        });
    });

    // 折線(訊息量、活躍成員)
    for (const series of SERIES.filter(item => visible.has(item.key) && item.kind === 'line')) {
        const values = days.map(day => day[series.key] ?? 0);
        svg.appendChild(svgEl('path', { d: linePath(values, maxValue, box), fill: 'none', stroke: series.color, class: 'chart-line' }));
    }

    // X 軸的日期標籤:最多 7 個
    const every = Math.max(1, Math.ceil(days.length / 7));
    days.forEach((day, index) => {
        if (index % every !== 0 && index !== days.length - 1) return;
        const label = svgEl('text', { x: box.x + index * step, y: HEIGHT - 10, class: 'chart-tick', 'text-anchor': 'middle' });
        label.textContent = String(day.date ?? '').slice(5);
        svg.appendChild(label);
    });

    wrap.appendChild(svg);
    const legend = document.createElement('div');
    legend.className = 'chart-legend';
    for (const series of SERIES) {
        const chip = document.createElement('label');
        chip.className = 'chart-chip';
        const box_input = document.createElement('input');
        box_input.type = 'checkbox';
        box_input.checked = visible.has(series.key);
        box_input.addEventListener('change', () => {
            if (box_input.checked) visible.add(series.key);
            else if ([...visible].length > 1) visible.delete(series.key);
            else box_input.checked = true;
            render(el, days, visible);
        });
        const dot = document.createElement('span');
        dot.className = 'chart-dot';
        dot.style.background = series.color;        // CSSOM:類別樣式之外,顏色由資料決定
        const name = document.createElement('span');
        name.textContent = series.label;
        chip.append(box_input, dot, name);
        legend.appendChild(chip);
    }
    wrap.appendChild(legend);
    el.appendChild(wrap);
    if (days.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'chart-empty';
        empty.textContent = '還沒有資料:有成員說話或進出之後,這裡會開始累積。';
        el.appendChild(empty);
    }
}

export async function mount(panel, { api, guildId, moduleId, el, toast }) {
    const heading = document.createElement('div');
    heading.className = 'chart-head';
    const title = document.createElement('strong');
    title.textContent = '過去 28 天的趨勢';
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'btn';
    refresh.textContent = '重新整理';
    heading.append(title, refresh);
    const box = document.createElement('div');
    panel.append(heading, box);

    const visible = new Set(['messages', 'active']);
    let stop = false;
    const load = async () => {
        try {
            const { data } = await api.get(`/api/guilds/${guildId}/modules/${moduleId}/data`);
            if (stop) return;
            render(box, Array.isArray(data?.days) ? data.days : [], visible);
        } catch (error) {
            if (!stop) toast(`趨勢圖的資料載入失敗:${error?.message ?? error}`);
        }
    };
    refresh.addEventListener('click', () => { void load(); });
    await load();
    return { stop };
}
