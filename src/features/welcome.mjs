// welcome.mjs — 新手引導:成員加入時給入群身分組、發歡迎訊息;通過會員審核後發引導流程。
// 歡迎訊息與入群身分組是伺服器層的設定;引導流程是記錄(可以有多個),每個流程自己決定
// 對象(所有新成員 / 通過會員審核後)、發到哪個頻道、說什麼、順手給哪些身分組。
// 文字範本支援 {成員}(mention)與 {伺服器}(伺服器名稱)。
// 觸發點是接入層的活動事件(join / verify,落在伺服器的系統頻道),動作是 publish 與 roles.set。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';

const STATUS = { draft: '草稿', on: '啟用中', off: '已停用' };
const LIMITS = Object.freeze({ name: 32, text: 1500, perGuild: 20, content: 2000 });
const AUDIENCES = Object.freeze([
    Object.freeze({ value: 'join', label: '所有新成員' }),
    Object.freeze({ value: 'verify', label: '通過會員審核後' })
]);
const SNOWFLAKE = /^[0-9]{1,20}$/;
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');

// 範本:換掉 {成員} 與 {伺服器};不認識的佔位名保留原樣(管理者看得出自己寫錯了)
export function render(template, { member = '', guild = '' } = {}) {
    return String(template ?? '')
        .replaceAll('{成員}', member)
        .replaceAll('{服务器}', guild)        // 簡體筆誤也認得
        .replaceAll('{伺服器}', guild)
        .slice(0, LIMITS.content);
}

// 端點共用:處理一個成員活動(join 或 verify)。回傳要做的事清單再逐一執行,
// 讓測試與端點走同一條路
function planFor(f, entry, activity) {
    const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
    if (guildId == null || !f.isEnabled(guildId)) return [];
    const memberId = String(entry.target ?? entry.authorId ?? '');
    if (!SNOWFLAKE.test(memberId)) return [];
    const settings = f.settings(guildId);
    const guild = entry.meta?.guildName ?? '伺服器';
    const member = `<@${memberId}>`;
    const steps = [];

    if (activity === 'join') {
        // 入群身分組:同一個成員的 join 事件在短時間內重送(平台偶發)只處理一次
        if (settings.autoRole != null && f.store.claim(`welcome:role:${guildId}:${memberId}`, 60 * 1000)) {
            steps.push(() => f.act(entry, {
                activity: 'roles.set', target: memberId,
                meta: { add: [String(settings.autoRole)], reason: 'welcome:入群身分組' }
            }));
        }
        const text = String(settings.text ?? '').trim();
        if (text.length > 0) {
            steps.push(() => say(f, entry, settings.channel ?? null, render(text, { member, guild }), memberId));
        }
    }

    const flows = f.records.list(guildId).filter(record => record.status === STATUS.on && record.audience === activity);
    for (const record of flows) {
        steps.push(() => say(f, entry, record.channel ?? settings.channel ?? null,
            render(record.text, { member, guild }), memberId, record));
    }
    return steps;
}

// 發訊息(活動進來的頻道或指定的頻道),順手給這個流程承諾的身分組
function say(f, entry, channelId, content, memberId, record = null) {
    const where = channelId == null ? entry.origin?.channelId : String(channelId);
    if (where == null || content.trim().length === 0) return;
    f.act({ platform: PLATFORM, channelId: String(where) }, {
        activity: 'publish', content, meta: { mentions: ['users'] }
    });
    const roles = (record?.roles ?? []).map(String);
    if (roles.length > 0) {
        f.act({ platform: PLATFORM, channelId: String(where) }, {
            activity: 'roles.set', target: memberId,
            meta: { add: roles, reason: `welcome:${record.name}` }
        });
    }
}

async function run(f, entry, activity) {
    for (const step of planFor(f, entry, activity)) {
        try { await step(); }
        catch (error) { f.ctx.log(`[welcome] 引導處理失敗:${error?.stack ?? error}`, 'error'); }
    }
}

export default defineFeature({
    id: 'welcome',
    title: '新手引導',
    group: '社群管理',
    description: '成員加入時給入群身分組、發歡迎訊息;可以安排多個引導流程,在加入或通過會員審核後發出。',

    defaults: { channel: null, text: '', autoRole: null },
    validateSettings(next) {
        if (next.channel != null && !SNOWFLAKE.test(String(next.channel))) throw fail('VALIDATION', '歡迎訊息頻道不合法');
        if (typeof next.text !== 'string' || clip(next.text, LIMITS.text + 1).length > LIMITS.text) throw fail('VALIDATION', `歡迎訊息最多 ${LIMITS.text} 字`);
        if (next.autoRole != null && !SNOWFLAKE.test(String(next.autoRole))) throw fail('VALIDATION', '入群身分組不合法');
        return {
            channel: next.channel == null ? null : String(next.channel),
            text: next.text.trim(),
            autoRole: next.autoRole == null ? null : String(next.autoRole)
        };
    },
    settingsFields: [
        { key: 'channel', label: '歡迎訊息頻道', type: 'channel', hint: '留空 = Discord 的系統頻道(成員動態所在的頻道)' },
        { key: 'text', label: '歡迎訊息', type: 'textarea', max: LIMITS.text, hint: '支援 {成員}(mention)與 {伺服器}(伺服器名稱);留空 = 不發' },
        { key: 'autoRole', label: '入群身分組', type: 'role', hint: '成員加入時自動給;留空 = 不給' }
    ],

    records: {
        name: '引導流程',
        description: '成員加入或通過會員審核後發出的引導訊息;可以安排多個,各自決定對象、頻道、內容與身分組。',
        statuses: [STATUS.draft, STATUS.on, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.on, label: '發布' },
            { from: STATUS.on, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.on, label: '重新發布' }
        ],
        title: record => record.name,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.name },
            { key: 'audience', label: '對象', type: 'select', required: true, choices: AUDIENCES },
            { key: 'channel', label: '發送頻道', type: 'channel', hint: '留空 = 跟隨歡迎訊息的頻道' },
            { key: 'text', label: '引導訊息', type: 'textarea', required: true, max: LIMITS.text, hint: '支援 {成員} 與 {伺服器}' },
            { key: 'roles', label: '順手給的身分組', type: 'roles', hint: '訊息發出的同時給成員這些身分組' }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `名稱必須是 1–${LIMITS.name} 字`);
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有「${name}」這個引導流程了`);
            if (!AUDIENCES.some(item => item.value === record.audience)) throw fail('VALIDATION', '對象必須是「所有新成員」或「通過會員審核後」');
            const text = String(record.text ?? '').trim();
            if (text.length === 0) throw fail('VALIDATION', '引導訊息不能空白');
            if (text.length > LIMITS.text) throw fail('VALIDATION', `引導訊息最多 ${LIMITS.text} 字`);
            const roles = [...new Set((Array.isArray(record.roles) ? record.roles : []).map(String))];
            if (roles.some(id => !SNOWFLAKE.test(id))) throw fail('VALIDATION', '身分組必須是 id');
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 個引導流程`);
            return {
                name,
                audience: record.audience,
                channel: record.channel == null || String(record.channel).length === 0 ? null : String(record.channel),
                text,
                roles
            };
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const on = list.filter(record => record.status === STATUS.on);
        const settings = f.settings(guildId);
        return [
            { label: '啟用中的流程', value: on.length },
            { label: '對象(新成員 / 審核後)', value: `${on.filter(record => record.audience === 'join').length} / ${on.filter(record => record.audience === 'verify').length}` },
            { label: '歡迎訊息', value: settings.text ? '已設定' : '未設定' },
            { label: '入群身分組', value: settings.autoRole == null ? '未設定' : '已設定' }
        ];
    },

    actions: {
        preview: {
            label: '預覽歡迎訊息', fields: [],
            run: (env, values, f) => {
                const settings = f.settings(env.guildId);
                const text = String(settings.text ?? '').trim();
                if (text.length === 0) return { message: '還沒設定歡迎訊息。' };
                return { message: render(text, { member: '(@你)', guild: '這個伺服器' }) };
            }
        }
    },

    setup(f) {
        // join(成員加入)與 verify(通過會員審核)都是活動事件;端點逐一執行計畫好的步驟
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                if (entry.activity !== 'join' && entry.activity !== 'verify') return;
                await run(f, entry, entry.activity);
            }))
        });
    }
});
