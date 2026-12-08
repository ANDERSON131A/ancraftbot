// moderation.mjs — 自動審核:訊息貼出後依啟用中的規則處理(移除、警告、通知、禁言),並通報管理通知頻道。
// 兩條路徑:
//   閘門(peek 是純函數)── 內容類規則(關鍵字、他服邀請、縮網址):只看內容,歷史重播也安全。
//     認領的訊息不歸檔、不派發:違規的話不進話題,別的功能也不會看到它。
//   端點 ── 速率類規則(重複洗版、短時間大量)需要歷史狀態:只在線上訊息更新,重播不派發給端點,天然安全。
//     端點收到的訊息已經歸檔;速率違規的移除只刪平台上的訊息,話題裡留著當證據。
// 管理員豁免(管理模式與管理權限的規則,與其他功能的管理指令同一把尺)。
// 內核第一方的 ! / ; 前綴閘門先於本閘門登記:前綴開頭的訊息不會被審核(已知限制)。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';
import { contentHit, parseWords, rateHit } from './moderation/detect.mjs';

const STATUS = { draft: '草稿', on: '啟用中', off: '已停用' };
const KINDS = Object.freeze([
    Object.freeze({ value: 'keyword', label: '關鍵字', fields: 'words' }),
    Object.freeze({ value: 'invite', label: '他服邀請連結', fields: null }),
    Object.freeze({ value: 'shortener', label: '縮網址', fields: null }),
    Object.freeze({ value: 'repeat', label: '重複洗版', fields: 'window' }),
    Object.freeze({ value: 'flood', label: '短時間大量訊息', fields: 'window' })
]);
const HANDLINGS = Object.freeze([
    Object.freeze({ value: 'delete', label: '移除並記錄' }),
    Object.freeze({ value: 'warn', label: '移除並警告' }),
    Object.freeze({ value: 'notify', label: '僅通知(不移除)' }),
    Object.freeze({ value: 'timeout', label: '移除並禁言' })
]);
const LIMITS = Object.freeze({ name: 32, words: 100, word: 50, secondsMin: 1, secondsMax: 3600, countMin: 2, countMax: 100, minutesMax: 7 * 24 * 60, perGuild: 50 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');
const mention = id => `<@${id}>`;

let helper = null;                 // defineFeature 給的輔助物件(閘門與端點都用)
const live = new Map();            // "<伺服器>:<成員>" → 速率狀態(只在記憶體:重啟後重新累計)

const rulesOf = (f, guildId) => f.records.list(guildId).filter(record => record.status === STATUS.on);
const enabled = (f, guildId) => guildId != null && f.isEnabled(guildId);

// 閘門的 peek:純函數(讀取現有的規則與設定,不寫任何狀態)。
// 指令互動是別的閘門的事;活動事件不是訊息;私訊與停用的伺服器不審;管理員豁免
function peek(message) {
    if (message?.meta?.interaction != null || message?.activity != null) return false;
    const guildId = helper?.guildOf(message);
    if (!enabled(helper, guildId)) return false;
    if (helper.canAdmin(message)) return false;
    return contentHit(rulesOf(helper, guildId), message.content) != null;
}

// 執行處置:移除、警告、通知、禁言 + 事件 + 通報。gate 與端點共用;平台動作失敗只記錄,不中斷
function enforce(f, { guildId, channelId, rule, detail, authorId, messageId, content }) {
    const t = f.t(guildId);
    const handling = HANDLINGS.find(item => item.value === rule.action)?.label ?? rule.action;
    const record = () => f.event(guildId, {
        kind: 'moderation.hit', title: `審核:${rule.name}`, actorId: authorId, targetId: messageId == null ? null : String(messageId),
        detail: `${t('handling')}:${handling} · ${clip(detail, 200)} · ${clip(content, 160)}`
    });
    const origin = { platform: PLATFORM, channelId: String(channelId) };
    if (rule.action !== 'notify' && messageId != null && SNOWFLAKE.test(String(messageId))) {
        f.act(origin, { activity: 'delete', target: String(messageId) });
    }
    if (rule.action === 'warn') {
        f.act(origin, { activity: 'publish', content: t('warn_text', { 成員: mention(authorId), 規則: rule.name }), meta: { mentions: ['users'] } });
    }
    if (rule.action === 'timeout') {
        f.act(origin, { activity: 'timeout', target: String(authorId), meta: { minutes: rule.minutes, reason: `moderation:${rule.name}` } });
    }
    f.notify(guildId, t('notice', { 成員: mention(authorId), 規則: rule.name, 處理: handling, 頻道: `<#${channelId}>`, 內容: clip(content, 100) }), { meta: { mentions: ['users'] } });
    return record();
}

// 速率狀態的清理:上一次活動超過一小時的成員不再保留(地圖不會無限長大)
function sweep(f, now) {
    for (const [key, state] of live) {
        const lastAt = Math.max(state.last?.at ?? 0, ...(state.stamps ?? []));
        if (now - lastAt > 60 * 60 * 1000) live.delete(key);
    }
}

export default defineFeature({
    id: 'moderation',
    title: '自動審核',
    group: '社群管理',
    description: '依啟用中的規則自動處理可疑的訊息:關鍵字、他服邀請、縮網址、重複洗版、短時間大量。管理員豁免。',

    records: {
        name: '審核規則',
        description: '一條規則 = 一種要抓的內容 + 一種處置。先設定的規則先比對;訊息命中第一條規則就依它處置。',
        statuses: [STATUS.draft, STATUS.on, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.on, label: '發布' },
            { from: STATUS.on, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.on, label: '重新發布' }
        ],
        title: record => record.name,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.name },
            { key: 'kind', label: '要抓的內容', type: 'select', required: true, choices: KINDS },
            { key: 'action', label: '處置', type: 'select', required: true, choices: HANDLINGS },
            { key: 'words', label: '關鍵字(一行一個)', type: 'textarea', max: 2000, hint: '只有「關鍵字」規則用得到;不分大小寫,含關鍵字就算命中' },
            { key: 'seconds', label: '時間窗(秒)', type: 'number', min: LIMITS.secondsMin, max: LIMITS.secondsMax, hint: '只有「重複洗版」「短時間大量」用得到' },
            { key: 'count', label: '門檻(次/則)', type: 'number', min: LIMITS.countMin, max: LIMITS.countMax, hint: '重複洗版:同內容第幾次;短時間大量:時間窗內第幾則' },
            { key: 'minutes', label: '禁言分鐘', type: 'number', min: 1, max: LIMITS.minutesMax, hint: '只有「移除並禁言」用得到' }
        ],
        validate(record, { isNew, others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `名稱必須是 1–${LIMITS.name} 字`);
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有「${name}」這條規則了`);
            if (!KINDS.some(kind => kind.value === record.kind)) throw fail('VALIDATION', '要抓的內容不合法');
            if (!HANDLINGS.some(item => item.value === record.action)) throw fail('VALIDATION', '處置不合法');
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 條規則`);
            const number = (value, min, max, label, fallback = null) => {
                if (value == null || value === '') return fallback;
                const n = Number(value);
                if (!Number.isInteger(n) || n < min || n > max) throw fail('VALIDATION', `${label}必須是 ${min}–${max} 的整數`);
                return n;
            };
            const seconds = number(record.seconds, LIMITS.secondsMin, LIMITS.secondsMax, '時間窗(秒)', 10);
            const count = number(record.count, LIMITS.countMin, LIMITS.countMax, '門檻', record.kind === 'flood' ? 5 : 3);
            const minutes = number(record.minutes, 1, LIMITS.minutesMax, '禁言分鐘', 10);
            const kind = KINDS.find(kind => kind.value === record.kind);
            if (kind.fields === 'words') {
                const words = parseWords(record.words);
                if (words.length === 0) throw fail('VALIDATION', '關鍵字規則至少要有一個關鍵字(一行一個)');
                if (words.length > LIMITS.words) throw fail('VALIDATION', `關鍵字最多 ${LIMITS.words} 個`);
                if (words.some(word => word.length > LIMITS.word)) throw fail('VALIDATION', `單一關鍵字最多 ${LIMITS.word} 字`);
                return { name, kind: record.kind, action: record.action, words, seconds, count, minutes };
            }
            if (kind.fields === 'window') {
                return { name, kind: record.kind, action: record.action, words: [], seconds, count, minutes };
            }
            return { name, kind: record.kind, action: record.action, words: [], seconds, count, minutes };
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const on = list.filter(record => record.status === STATUS.on);
        const byKind = value => on.filter(record => record.kind === value).length;
        return [
            { label: '啟用中 / 全部', value: `${on.length} / ${list.length}` },
            { label: '內容類(關鍵字・連結・縮址)', value: byKind('keyword') + byKind('invite') + byKind('shortener') },
            { label: '速率類(洗版・大量)', value: byKind('repeat') + byKind('flood') },
            { label: '追蹤中的成員', value: [...new Set([...live.keys()].filter(key => key.startsWith(`${guildId}:`)))].length }
        ];
    },

    strings: {
        'zh-TW': {
            handling: '處置',
            warn_text: '{成員} 這則訊息違反了「{規則}」,已被移除。請留意伺服器規則。',
            notice: '審核通報:{成員} 在 {頻道} 觸發「{規則}」({處理})。內容:{內容}'
        },
        en: {
            handling: 'Handling',
            warn_text: '{成員}, that message broke "{規則}" and has been removed. Please mind the server rules.',
            notice: 'Moderation: {成員} triggered "{規則}" in {頻道} ({處理}). Content: {內容}'
        },
        ja: {
            handling: '対応',
            warn_text: '{成員} そのメッセージは「{規則}」に違反したため、削除されました。サーバーのルールにご注意ください。',
            notice: 'モデレーション:{成員} が {頻道} で「{規則}」に触れました({處理})。内容:{內容}'
        }
    },

    setup(f) {
        helper = f;
        // 內容類:閘門認領後執行處置(訊息不歸檔、不派發)
        f.ctx.registerGate({
            id: 'moderation',
            peek,
            handle: async message => {
                const guildId = f.guildOf(message);
                const found = contentHit(rulesOf(f, guildId), message.content);
                if (!found) return;
                try {
                    await enforce(f, {
                        guildId, channelId: message.channel.id, rule: found.rule, hit: found.hit,
                        detail: found.hit, authorId: message.author.id, messageId: message.id, content: message.content
                    });
                } catch (error) { f.ctx.log(`[moderation] 內容規則處置失敗:${error?.stack ?? error}`, 'error'); }
            }
        });
        // 速率類:端點看每一則線上訊息(重播不派發,狀態只會來自線上)。
        // 豁免:歸檔的 entry 沒有 author 物件(權限看不到)—— 擁有者一律豁免,其餘走管理模式的身分組規則;
        // 有 Administrator 權限的成員在閘門那一側豁免(訊息的 author 帶權限)
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                if (entry.activity != null || entry.meta?.interaction != null) return;
                const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
                const authorId = String(entry.authorId ?? '');
                if (!enabled(f, guildId) || f.canAdmin(entry) || String(entry.meta?.guildOwnerId ?? '') === authorId) return;
                const key = `${guildId}:${authorId}`;
                const rules = rulesOf(f, guildId).filter(rule => rule.kind === 'repeat' || rule.kind === 'flood');
                if (rules.length === 0) return;
                if (live.size > 4000) sweep(f, Date.now());
                const { hit, state } = rateHit(rules, live.get(key) ?? null, entry.content, Date.now());
                live.set(key, state);
                if (!hit) return;
                try {
                    await enforce(f, {
                        guildId, channelId: String(entry.origin?.channelId ?? channelId), rule: hit.rule,
                        detail: hit.hit, authorId, messageId: entry.id, content: entry.content
                    });
                } catch (error) { f.ctx.log(`[moderation] 速率規則處置失敗:${error?.stack ?? error}`, 'error'); }
            }))
        });
    }
});
