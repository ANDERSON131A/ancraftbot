// analytics.mjs — 社群分析:每日計數(訊息量、活躍成員、活躍時段、各頻道、新成員與離開),
// 存在 guilds/<伺服器>/analytics/<日期>.json(延遲落盤:高頻計數,當機最多失去最後幾秒);
// 週報在自選的星期與時刻自動發布,與上期比較。主控台的「趨勢圖」頁籤用每日資料畫圖(chart.js)。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';
import { nextAt } from './schedule/next.mjs';

const STATUS = { draft: '草稿', on: '啟用中', off: '已停用' };
const LIMITS = Object.freeze({ name: 32, membersCap: 2000, perGuild: 10 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const DAY = 24 * 60 * 60 * 1000;
const WEEKDAYS = Object.freeze([
    Object.freeze({ value: '0', label: '週日' }), Object.freeze({ value: '1', label: '週一' }), Object.freeze({ value: '2', label: '週二' }),
    Object.freeze({ value: '3', label: '週三' }), Object.freeze({ value: '4', label: '週四' }), Object.freeze({ value: '5', label: '週五' }),
    Object.freeze({ value: '6', label: '週六' })
]);

// ── 純函式(測試直接驅動)──────────────────────────────────
// 伺服器時區的「今天」與「幾點」
export const dayKey = (now, timezone) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
export const hourOf = (now, timezone) => Number(new Intl.DateTimeFormat('en', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(now)));

const emptyDoc = key => ({ date: key, messages: 0, joins: 0, leaves: 0, members: [], hours: Array.from({ length: 24 }, () => 0), channels: {} });

// 一段日期(字串集合)的合計:訊息、進出、活躍成員(聯集)、最活躍時段、最熱的頻道
export function sumDocs(docs, keys) {
    const wanted = new Set(keys);
    const picked = (docs ?? []).filter(doc => wanted.has(doc.date));
    const totals = { messages: 0, joins: 0, leaves: 0, members: new Set(), hours: Array.from({ length: 24 }, () => 0), channels: {} };
    for (const doc of picked) {
        totals.messages += doc.messages ?? 0;
        totals.joins += doc.joins ?? 0;
        totals.leaves += doc.leaves ?? 0;
        for (const id of doc.members ?? []) totals.members.add(String(id));
        (doc.hours ?? []).forEach((count, hour) => { totals.hours[hour] += count ?? 0; });
        for (const [id, count] of Object.entries(doc.channels ?? {})) totals.channels[id] = (totals.channels[id] ?? 0) + (count ?? 0);
    }
    const peakHour = totals.hours.reduce((best, count, hour) => (count > totals.hours[best] ? hour : best), 0);
    const topChannel = Object.entries(totals.channels).sort((a, b) => b[1] - a[1])[0] ?? null;
    return {
        messages: totals.messages, joins: totals.joins, leaves: totals.leaves,
        activeMembers: totals.members.size, peakHour: totals.messages > 0 ? peakHour : null, topChannel
    };
}

// 與上期比較的一行:訊息量 1,234(上期 1,100,+12%);上期沒有資料或為 0 就說清楚
export function deltaLine(label, current, previous) {
    if (previous == null || previous === 0) return `${label} ${current}(上期 —)`;
    const percent = Math.round(((current - previous) / previous) * 100);
    const sign = percent > 0 ? '+' : percent < 0 ? '−' : '±';
    return `${label} ${current}(上期 ${previous},${sign}${Math.abs(percent)}%)`;
}

// 週報的文字:過去 7 天 vs 再前 7 天
export function buildReport({ docs, now = Date.now(), timezone, header = '**本週社群報表**' }) {
    const lastKeys = Array.from({ length: 7 }, (_, index) => dayKey(now - (index + 1) * DAY, timezone));
    const prevKeys = Array.from({ length: 7 }, (_, index) => dayKey(now - (index + 8) * DAY, timezone));
    const current = sumDocs(docs, lastKeys);
    const previous = sumDocs(docs, prevKeys);
    const peak = current.peakHour == null ? '—' : `${current.peakHour} 點`;
    const top = current.topChannel == null ? '—' : `<#${current.topChannel[0]}>(${current.topChannel[1]})`;
    return [
        header,
        deltaLine('訊息量', current.messages, previous.messages),
        deltaLine('新成員', current.joins, previous.joins),
        deltaLine('離開', current.leaves, previous.leaves),
        deltaLine('活躍成員', current.activeMembers, previous.activeMembers),
        `最活躍的時段:${peak} · 最熱的頻道:${top}`,
        `統計區間:${lastKeys[6]} ~ ${lastKeys[0]}(伺服器時區)`
    ].join('\n');
}

let helper = null;      // onTransition 沒有 f

// 週報的下一次發布時刻:自選星期與時刻(伺服器時區),重用排程的時間計算
const nextReportAt = (f, guildId, record, now = Date.now()) => {
    const timezone = f.settingsOf(guildId).timezone;
    const base = dayKey(now, timezone);
    const hour = String(Number(record.hour ?? 20)).padStart(2, '0');
    return nextAt({ when: `${base}T${hour}:00`, repeat: 'weekly', weekday: record.weekday, timezone }, now);
};

// 產生並發布週報,排下一次
async function postReport(f, guildId, record) {
    const current = f.records.get(guildId, record.id);
    if (!current || current.status !== STATUS.on) return;
    const docs = f.store.ids(`guilds/${guildId}/analytics/days`).map(id => f.store.read(`guilds/${guildId}/analytics/days`, id)).filter(Boolean);
    const text = buildReport({ docs, timezone: f.settingsOf(guildId).timezone, header: `**本週社群報表:${current.name}**` });
    f.act({ platform: PLATFORM, channelId: String(current.channel) }, { activity: 'publish', content: text });
    await f.event(guildId, { kind: 'analytics.report', title: `週報已發布:${current.name}`, targetId: current.id, detail: text.split('\n')[1] ?? '' });
    const next = nextReportAt(f, guildId, current);
    if (next != null) {
        await f.records.save(guildId, { id: current.id, nextAt: next });
        armReport(f, guildId, { ...current, nextAt: next }, next);
    }
}

function armReport(f, guildId, record, at) {
    f.cancel(`report:${record.id}`);
    f.at(at, `report:${record.id}`, () => postReport(f, guildId, record).catch(error => f.ctx.log(`[analytics] 週報發布失敗(${record.name}):${error?.stack ?? error}`, 'error')));
}

export default defineFeature({
    id: 'analytics',
    title: '社群分析',
    group: '資訊與整合',
    description: '每天的訊息量、活躍成員、活躍時段與進出人數;主控台看趨勢圖,週報在自選的時間自動發布。',

    records: {
        name: '分析報表',
        description: '週報:在自選的星期與時刻,把過去 7 天的統計(與上期比較)發到指定頻道。',
        statuses: [STATUS.draft, STATUS.on, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.on, label: '發布' },
            { from: STATUS.on, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.on, label: '重新發布' }
        ],
        title: record => record.name,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.name },
            { key: 'channel', label: '發布頻道', type: 'channel', hint: '發布時必須指定' },
            { key: 'weekday', label: '星期', type: 'select', required: true, choices: WEEKDAYS },
            { key: 'hour', label: '時刻(幾點)', type: 'number', min: 0, max: 23, hint: '伺服器時區;預設 20 點' }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `名稱必須是 1–${LIMITS.name} 字`);
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有「${name}」這份報表了`);
            if (!WEEKDAYS.some(day => day.value === String(record.weekday))) throw fail('VALIDATION', '要指定星期');
            const hour = record.hour == null || record.hour === '' ? 20 : Number(record.hour);
            if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw fail('VALIDATION', '時刻必須是 0–23 的整數');
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 份報表`);
            return {
                name, weekday: String(record.weekday), hour,
                channel: record.channel == null || String(record.channel).length === 0 ? null : String(record.channel),
                nextAt: record.nextAt == null ? null : Number(record.nextAt)
            };
        },
        async onTransition(record, { from, to, guildId }) {
            if (to === STATUS.on) {
                if (record.channel == null) throw fail('VALIDATION', '發布之前要先指定發布頻道');
                const at = nextReportAt(helper, guildId, record);
                if (at == null) throw fail('VALIDATION', '排不出下一次的發布時間');
                armReport(helper, guildId, { ...record, nextAt: at }, at);
                return { ...record, nextAt: at };
            }
            if (from === STATUS.on) helper.cancel(`report:${record.id}`);
            return record;
        }
    },

    // 主控台趨勢圖的資料:過去 28 天的每日計數(舊 → 新)
    data: (f, { guildId }) => {
        const daysOf = guildId => `guilds/${guildId}/analytics/days`;
        const docs = f.store.ids(daysOf(guildId)).map(id => f.store.read(daysOf(guildId), id)).filter(Boolean);
        return {
            timezone: f.settingsOf(guildId).timezone,
            days: docs.sort((a, b) => String(a.date).localeCompare(String(b.date))).map(doc => ({
                date: doc.date, messages: doc.messages ?? 0, joins: doc.joins ?? 0, leaves: doc.leaves ?? 0,
                active: (doc.members ?? []).length
            }))
        };
    },

    stats: (f, { guildId }) => {
        const timezone = f.settingsOf(guildId).timezone;
        const today = f.store.read(`guilds/${guildId}/analytics/days`, dayKey(Date.now(), timezone)) ?? emptyDoc(dayKey(Date.now(), timezone));
        const enabled = f.records.list(guildId).filter(record => record.status === STATUS.on).length;
        return [
            { label: '今天的訊息', value: today.messages },
            { label: '今天的活躍成員', value: (today.members ?? []).length },
            { label: '今天進 / 出', value: `${today.joins ?? 0} / ${today.leaves ?? 0}` },
            { label: '啟用中的週報', value: enabled }
        ];
    },

    setup(f) {
        helper = f;
        // 計數:一般訊息(頻道、時段、成員)與成員進出;延遲落盤
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                if (entry.activity !== 'join' && entry.activity !== 'leave' && (entry.activity != null || entry.meta?.interaction != null)) return;
                const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
                if (guildId == null || !f.isEnabled(guildId)) return;
                const timezone = f.settingsOf(guildId).timezone;
                const key = dayKey(Date.now(), timezone);
                const now = Date.now();
                try {
                    if (entry.activity === 'join' || entry.activity === 'leave') {
                        const field = entry.activity === 'join' ? 'joins' : 'leaves';
                        await f.store.update(`guilds/${guildId}/analytics/days`, key, draft => ({ ...emptyDoc(key), ...draft, [field]: (draft?.[field] ?? 0) + 1 }), { lazy: true });
                        return;
                    }
                    const authorId = String(entry.authorId ?? '');
                    if (!SNOWFLAKE.test(authorId)) return;
                    const hour = hourOf(now, timezone);
                    await f.store.update(`guilds/${guildId}/analytics/days`, key, draft => {
                        const doc = { ...emptyDoc(key), ...draft };
                        const members = [...(doc.members ?? [])];
                        if (members.length < LIMITS.membersCap && !members.includes(authorId)) members.push(authorId);
                        const channels = { ...(doc.channels ?? {}), [channelId]: ((doc.channels ?? {})[channelId] ?? 0) + 1 };
                        const hours = [...(doc.hours ?? Array.from({ length: 24 }, () => 0))];
                        hours[hour] = (hours[hour] ?? 0) + 1;
                        return { ...doc, messages: (doc.messages ?? 0) + 1, members, channels, hours };
                    }, { lazy: true });
                } catch (error) { f.ctx.log(`[analytics] 計數失敗:${error?.stack ?? error}`, 'error'); }
            }))
        });
        // 啟動:啟用中的週報重排;過點的立即補發
        const guilds = [...new Set(f.store.collections()
            .map(collection => /^guilds\/([0-9]{1,20})(?:\/|$)/.exec(collection)?.[1]).filter(Boolean))];
        for (const guildId of guilds) {
            for (const record of f.records.list(guildId)) {
                if (record.status !== STATUS.on) continue;
                const at = Number(record.nextAt) || nextReportAt(f, guildId, record);
                if (at == null) continue;
                armReport(f, guildId, record, at <= Date.now() ? Date.now() : at);
            }
        }
    }
});
