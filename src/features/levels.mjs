// levels.mjs — 等級與獎勵:成員聊天累積經驗值,升級時通知、達標發獎勵身分組。
// 經驗值放在 guilds/<伺服器>/levels/members/<成員>.json(store 的延遲落盤:高頻計數,當機最多失去最後幾秒);
// (記錄「等級獎勵」佔用 guilds/<伺服器>/levels:主控台的慣例是模組 id 當集合名,成員資料放它的子集合)
// 每位成員一個文件,冷啟動後接著算。升到第 L 級的累計需求 = 50·L·(L+1)(第 1 級 100、第 2 級 300、第 3 級 600……)。
// 冷卻:同一成員在冷卻秒數內只有第一則訊息算 XP(重複洗版灌不動)。
// 端點收到的是已歸檔的線上訊息(冷啟動重播不派發,不會重複計算;被審核閘門認領的違規訊息不算 XP)。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';

const STATUS = { draft: '草稿', on: '啟用中', off: '已停用' };
const LIMITS = Object.freeze({ name: 32, text: 200, levelMax: 500, xpMax: 100, cooldownMax: 3600, perGuild: 50, topSize: 10 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const mention = id => `<@${id}>`;

// 升到第 L 級需要的累計經驗值;0 級 = 0
export const xpForLevel = level => 50 * level * (level + 1);

// 累計經驗值對應的等級(50·L·(L+1) ≤ xp 的最大整數 L)
export const levelOf = xp => {
    const value = Math.max(0, Number(xp) || 0);
    return Math.floor((Math.sqrt(1 + value / 12.5) - 1) / 2);
};

// 升級進度:目前等級、離下一級還差多少、百分比(0–100)
export function progressOf(xp) {
    const level = levelOf(xp);
    const floor = xpForLevel(level);
    const next = xpForLevel(level + 1);
    const span = next - floor;
    return { level, floor, next, remaining: next - xp, percent: span > 0 ? Math.min(100, Math.round(((Number(xp) - floor) / span) * 100)) : 100 };
}

const memberCollection = guildId => `guilds/${guildId}/levels/members`;
const memberDoc = (f, guildId, memberId) => f.store.read(memberCollection(guildId), String(memberId)) ?? { xp: 0, lastAt: 0, rewarded: [] };

// 排行:有文件的全體,經驗值高在前;同分先到先贏。參數是 store 本身(測試直接驅動也行)
export function leaderboard(store, guildId) {
    return store.ids(memberCollection(guildId))
        .map(id => ({ memberId: id, xp: 0, rewarded: [], ...store.read(memberCollection(guildId), id) }))
        .sort((a, b) => (b.xp ?? 0) - (a.xp ?? 0) || String(a.memberId).localeCompare(String(b.memberId)));
}

const settingsOf = (f, guildId) => f.settings(guildId);

// 一則訊息進帳之後:結算等級、通知、發獎勵身分組。回傳有沒有升級(測試據此斷言)
async function credit(f, guildId, entry, { authorId, now }) {
    const settings = settingsOf(f, guildId);
    const doc = memberDoc(f, guildId, authorId);
    const before = levelOf(doc.xp);
    const xp = (doc.xp ?? 0) + settings.xpPerMessage;
    const after = levelOf(xp);
    // 已發過的獎勵:本地的工作副本;交給 store 的是複本(文件會被深凍結,共用同一個陣列就再也改不動)
    const rewarded = [...(doc.rewarded ?? [])];
    await f.store.update(memberCollection(guildId), String(authorId), () => ({ xp, lastAt: now, rewarded: [...rewarded] }), { lazy: true });
    if (after <= before) return { leveledTo: null };

    const t = f.t(guildId);
    const channel = settings.levelUpChannel ?? entry.origin?.channelId ?? null;
    if (channel != null && String(settings.levelUpText ?? '').trim().length > 0) {
        f.act({ platform: PLATFORM, channelId: String(channel) }, {
            activity: 'publish',
            content: settings.levelUpText.replaceAll('{成員}', mention(authorId)).replaceAll('{等級}', String(after)).slice(0, LIMITS.text + 100),
            meta: { mentions: ['users'] }
        });
    }
    // 達標的獎勵身分組:啟用中、等級門檻已過、還沒發過的,一次補齊
    const rules = f.records.list(guildId)
        .filter(record => record.status === STATUS.on && record.level <= after && !rewarded.includes(String(record.id)));
    for (const rule of rules) {
        rewarded.push(String(rule.id));
        f.act({ platform: PLATFORM, channelId: String(entry.origin?.channelId ?? channel ?? '') }, {
            activity: 'roles.set', target: String(authorId),
            meta: { add: [String(rule.role)], reason: `levels:${rule.name}(第 ${after} 級)` }
        });
        f.event(guildId, { kind: 'levels.reward', title: `等級獎勵:${rule.name}`, actorId: authorId, detail: `${rule.role} · 第 ${rule.level} 級` });
    }
    if (rewarded.length !== (doc.rewarded ?? []).length) {
        await f.store.update(memberCollection(guildId), String(authorId), draft => ({ ...memberDoc(f, guildId, authorId), rewarded: [...rewarded] }), { lazy: true });
    }
    f.event(guildId, { kind: 'levels.up', title: `升級:第 ${after} 級`, actorId: authorId, detail: `${xp} XP` });
    return { leveledTo: after };
}

export default defineFeature({
    id: 'levels',
    title: '等級與獎勵',
    group: '社群管理',
    description: '聊天累積經驗值、升級通知、達等級發獎勵身分組;/rank 查自己、/top 看排行。',

    defaults: { xpPerMessage: 15, cooldownSeconds: 60, levelUpChannel: null, levelUpText: '{成員} 升到了第 {等級} 級!' },
    validateSettings(next) {
        const number = (value, min, max, label) => {
            const n = Number(value);
            if (!Number.isInteger(n) || n < min || n > max) throw fail('VALIDATION', `${label}必須是 ${min}–${max} 的整數`);
            return n;
        };
        if (next.levelUpChannel != null && !SNOWFLAKE.test(String(next.levelUpChannel))) throw fail('VALIDATION', '升級通知頻道不合法');
        if (typeof next.levelUpText !== 'string' || next.levelUpText.length > LIMITS.text) throw fail('VALIDATION', `升級通知最多 ${LIMITS.text} 字`);
        return {
            xpPerMessage: number(next.xpPerMessage, 1, LIMITS.xpMax, '每則訊息的經驗值'),
            cooldownSeconds: number(next.cooldownSeconds, 0, LIMITS.cooldownMax, '冷卻秒數'),
            levelUpChannel: next.levelUpChannel == null ? null : String(next.levelUpChannel),
            levelUpText: String(next.levelUpText ?? '')
        };
    },
    settingsFields: [
        { key: 'xpPerMessage', label: '每則訊息的經驗值', type: 'number', min: 1, max: LIMITS.xpMax },
        { key: 'cooldownSeconds', label: '冷卻秒數', type: 'number', min: 0, max: LIMITS.cooldownMax, hint: '同一成員在這段時間內只有第一則訊息算經驗值;0 = 不冷卻' },
        { key: 'levelUpChannel', label: '升級通知頻道', type: 'channel', hint: '留空 = 在獲得升級的那個頻道通知' },
        { key: 'levelUpText', label: '升級通知文字', type: 'text', max: LIMITS.text, hint: '支援 {成員}(mention)與 {等級};留空 = 不通知' }
    ],

    records: {
        name: '等級獎勵',
        description: '成員達到指定等級時自動給的身分組。已發過的不會重複發(成員自己掉身分組就要請管理員補)。',
        statuses: [STATUS.draft, STATUS.on, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.on, label: '發布' },
            { from: STATUS.on, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.on, label: '重新發布' }
        ],
        title: record => `${record.name}(第 ${record.level} 級)`,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.name },
            { key: 'level', label: '等級門檻', type: 'number', required: true, min: 1, max: LIMITS.levelMax },
            { key: 'role', label: '獎勵身分組', type: 'role', required: true }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `名稱必須是 1–${LIMITS.name} 字`);
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有「${name}」這個獎勵了`);
            const level = Number(record.level);
            if (!Number.isInteger(level) || level < 1 || level > LIMITS.levelMax) throw fail('VALIDATION', `等級門檻必須是 1–${LIMITS.levelMax} 的整數`);
            if (others.some(other => Number(other.level) === level)) throw fail('VALIDATION', `第 ${level} 級已經有獎勵了(每個等級一個)`);
            const role = String(record.role ?? '').trim();
            if (!SNOWFLAKE.test(role)) throw fail('VALIDATION', '獎勵身分組必須是 id');
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 個獎勵`);
            return { name, level, role };
        }
    },

    strings: {
        'zh-TW': {
            rank_title: '**{成員} 的等級**',
            rank_line: '第 {等級} 級 · {經驗} XP(升到第 {下一級} 級還差 {缺少} XP)',
            rank_position: '伺服器排名:第 {名次} 名 / 共 {人數} 人',
            top_title: '**等級排行(前 {數量} 名)**',
            top_line: '#{名次} {成員} — 第 {等級} 級({經驗} XP)',
            top_empty: '還沒有人有等級資料。'
        },
        en: {
            rank_title: '**Level of {成員}**',
            rank_line: 'Level {等級} · {經驗} XP ({缺少} XP to level {下一級})',
            rank_position: 'Server rank: #{名次} of {人數}',
            top_title: '**Level leaderboard (top {數量})**',
            top_line: '#{名次} {成員} — level {等級} ({經驗} XP)',
            top_empty: 'No one has level data yet.'
        },
        ja: {
            rank_title: '**{成員} のレベル**',
            rank_line: 'レベル {等級} · {經驗} XP(次のレベル {下一級} まであと {缺少} XP)',
            rank_position: 'サーバー順位:{人數} 人中 {名次} 位',
            top_title: '**レベルランキング(上位 {數量} 名)**',
            top_line: '#{名次} {成員} — レベル {等級}({經驗} XP)',
            top_empty: 'まだレベルデータがありません。'
        }
    },

    commands: [{
        name: 'rank',
        description: '查看等級與經驗值',
        options: [{ name: 'member', description: '要查看的成員(預設:自己)', type: 'user' }],
        run: (message, ix, f) => {
            const guildId = f.guildOf(message);
            const who = String(ix.args.member ?? message.author.id);
            const doc = memberDoc(f, guildId, who);
            const { level, next, remaining } = progressOf(doc.xp);
            const board = leaderboard(f.store, guildId);
            const at = board.findIndex(row => String(row.memberId) === String(who));
            const t = f.t(message);
            return [
                t('rank_title', { 成員: mention(who) }),
                t('rank_line', { 等級: level, 經驗: doc.xp ?? 0, 下一級: level + 1, 缺少: remaining ?? next - (doc.xp ?? 0) }),
                ...(at !== -1 ? [t('rank_position', { 名次: at + 1, 人數: board.length })] : [])
            ].join('\n');
        }
    }, {
        name: 'top',
        description: '等級排行(前 10 名)',
        visibility: 'public',
        run: (message, ix, f) => {
            const guildId = f.guildOf(message);
            const board = leaderboard(f.store, guildId).slice(0, LIMITS.topSize);
            const t = f.t(message);
            if (board.length === 0) return t('top_empty');
            return [
                t('top_title', { 數量: board.length }),
                ...board.map((row, index) => t('top_line', { 名次: index + 1, 成員: mention(row.memberId), 等級: levelOf(row.xp), 經驗: row.xp ?? 0 }))
            ].join('\n');
        }
    }],

    actions: {
        reset: {
            label: '清除一位成員的等級', confirm: '會把這位成員的經驗值與等級整筆清除(已發的獎勵身分組不會收回)。',
            fields: [{ key: 'member', label: '成員', type: 'member', required: true }],
            run: async (env, values, f) => {
                const memberId = String(values.member ?? '').trim();
                if (!SNOWFLAKE.test(memberId)) throw fail('VALIDATION', '成員必須是 id');
                const removed = await f.store.remove(memberCollection(env.guildId), memberId);
                return { message: removed ? '已清除。' : '這位成員本來就沒有等級資料。' };
            }
        }
    },

    stats: (f, { guildId }) => {
        const board = leaderboard(f.store, guildId);
        const head = board[0];
        const rewards = f.records.list(guildId).filter(record => record.status === STATUS.on);
        return [
            { label: '追蹤的成員', value: board.length },
            { label: '第一名', value: head == null ? '—' : `${mention(head.memberId)}(第 ${levelOf(head.xp)} 級)` },
            { label: '啟用中的獎勵', value: rewards.length }
        ];
    },

    setup(f) {
        // 聊天計 XP:端點收到的一般訊息(活動與互動不算;被閘門認領的進不來)
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                if (entry.activity != null || entry.meta?.interaction != null) return;
                const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
                if (guildId == null || !f.isEnabled(guildId)) return;
                const authorId = String(entry.authorId ?? '');
                if (!SNOWFLAKE.test(authorId)) return;
                const settings = settingsOf(f, guildId);
                const now = Date.now();
                const lastAt = memberDoc(f, guildId, authorId).lastAt ?? 0;
                if (settings.cooldownSeconds > 0 && now - lastAt < settings.cooldownSeconds * 1000) return;
                try { await credit(f, guildId, entry, { authorId, now }); }
                catch (error) { f.ctx.log(`[levels] 計算經驗值失敗:${error?.stack ?? error}`, 'error'); }
            }))
        });
    }
});
