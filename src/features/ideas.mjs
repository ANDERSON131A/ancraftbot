// ideas.mjs — 建議箱與投票:/idea submit 填表單投稿 → 待審核;管理員開放投票後,提案頻道貼出
// 贊成/反對的投票訊息(顯示投稿者或匿名),一人一票、可以改;投票天數到自動關閉(選單收掉、結算);
// 管理員決定進入規劃、完成或婉拒(婉拒的可以撿回來重新審核)。
// 投票訊息的更新用 edit(同一則訊息);關閉的計時器在啟動時由記錄裡的 endsAt 重排。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';

const STATUS = { pending: '待審核', voting: '投票中', planning: '規劃中', done: '已完成', rejected: '已婉拒' };
const LIMITS = Object.freeze({ title: 100, detail: 1000, daysMin: 1, daysMax: 30, perGuild: 200, keep: 500 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const CHOICES = Object.freeze({ yes: '贊成', no: '反對' });
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');
const mention = id => (id == null || id === '' ? '(unknown)' : `<@${id}>`);

// 投票訊息的文字。result 有值 = 已經有結論(規劃中/已完成/婉拒/關閉);沒有 = 還在投票
export function buildVoteText(record, { result = null, labels = {} } = {}) {
    const t = { anonymous: '(匿名)', voting: '按下面的按鈕投票:一人一票,可以改。', closed: '投票已結束。', ...labels };
    const votes = Object.values(record.votes ?? {});
    const yes = votes.filter(choice => choice === 'yes').length;
    const no = votes.length - yes;
    const lines = [
        `**提案:${clip(record.title, LIMITS.title)}**`,
        clip(record.detail ?? '', LIMITS.detail),
        `提案人:${record.anonymous ? t.anonymous : mention(record.requesterId)}`,
        `👍 ${yes} · 👎 ${no}`
    ];
    if (result != null) lines.push(`**${result}**`);
    else lines.push(record.closed ? t.closed : t.voting);
    return lines.join('\n');
}

// 投票訊息的元件:贊成/反對兩顆按鈕(customId 帶記錄 id 與選擇)
export const voteButtons = record => [{
    buttons: [
        { label: '贊成 👍', customId: `ideas:vote:${record.id}:yes`, style: 'success' },
        { label: '反對 👎', customId: `ideas:vote:${record.id}:no`, style: 'danger' }
    ]
}];

let helper = null;      // onTransition 沒有 f:模組層的輔助物件

// 關閉投票(到點):收按鈕、結算。由計時器與啟動重排共用
async function closeVoting(f, guildId, record) {
    const current = f.records.get(guildId, record.id);
    if (!current || current.status !== STATUS.voting || current.closed) return;
    const where = f.settings(guildId).channel;
    const { doc } = await f.records.save(guildId, { id: record.id, closed: true });
    if (doc.messageId != null && where != null) {
        f.act({ platform: PLATFORM, channelId: String(where) }, {
            activity: 'edit', target: String(doc.messageId), content: buildVoteText(doc, { labels: labelsOf(f, guildId) })
        });
    }
    await f.event(guildId, { kind: 'ideas.closed', title: `投票結束:${doc.title}`, targetId: doc.id, detail: `${Object.keys(doc.votes ?? {}).length} 人投票` });
}

// 有結論的編輯(規劃中/已完成/婉拒):收按鈕、寫結論
function conclude(f, guildId, record, result) {
    const where = f.settings(guildId).channel;
    if (record.messageId == null || where == null) return;
    f.act({ platform: PLATFORM, channelId: String(where) }, {
        activity: 'edit', target: String(record.messageId),
        content: buildVoteText(record, { result, labels: labelsOf(f, guildId) })
    });
}

const labelsOf = (f, guildId) => {
    const t = f.t(guildId);
    return { anonymous: t('anonymous_label'), voting: t('voting_label'), closed: t('closed_label') };
};

export default defineFeature({
    id: 'ideas',
    title: '建議箱與投票',
    group: '活動與互動',
    description: '成員投稿建議,管理員審核後開放投票;一人一票、可以改,天數到自動結算,再由管理員決定規劃、完成或婉拒。',

    defaults: { channel: null, days: 3 },
    validateSettings(next) {
        if (next.channel != null && !SNOWFLAKE.test(String(next.channel))) throw fail('VALIDATION', '提案頻道不合法');
        const days = Number(next.days);
        if (!Number.isInteger(days) || days < LIMITS.daysMin || days > LIMITS.daysMax) throw fail('VALIDATION', `投票天數必須是 ${LIMITS.daysMin}–${LIMITS.daysMax} 的整數`);
        return { channel: next.channel == null ? null : String(next.channel), days };
    },
    settingsFields: [
        { key: 'channel', label: '提案頻道', type: 'channel', hint: '投票訊息貼在這裡;留空 = 開不了投票' },
        { key: 'days', label: '投票天數', type: 'number', min: LIMITS.daysMin, max: LIMITS.daysMax }
    ],

    records: {
        name: '提案',
        description: '成員投稿的建議。審核 → 投票 → 規劃/完成/婉拒;投票是提案頻道裡的一則訊息,按鈕計票。',
        statuses: [STATUS.pending, STATUS.voting, STATUS.planning, STATUS.done, STATUS.rejected],
        transitions: [
            { from: STATUS.pending, to: STATUS.voting, label: '開放投票' },
            { from: STATUS.pending, to: STATUS.rejected, label: '婉拒' },
            { from: STATUS.rejected, to: STATUS.pending, label: '重新審核' },
            { from: STATUS.voting, to: STATUS.planning, label: '進入規劃' },
            { from: STATUS.voting, to: STATUS.done, label: '完成' },
            { from: STATUS.voting, to: STATUS.rejected, label: '婉拒' },
            { from: STATUS.planning, to: STATUS.done, label: '完成' }
        ],
        title: record => record.title,
        fields: [
            { key: 'title', label: '標題', type: 'text', required: true, max: LIMITS.title },
            { key: 'detail', label: '內容', type: 'textarea', required: true, max: LIMITS.detail },
            { key: 'requesterId', label: '投稿人', type: 'member' },
            { key: 'anonymous', label: '匿名投票', type: 'toggle', hint: '投票訊息上不顯示投稿人是誰' }
        ],
        validate(record, { others }) {
            const title = String(record.title ?? '').trim();
            if (title.length === 0 || title.length > LIMITS.title) throw fail('VALIDATION', `標題必須是 1–${LIMITS.title} 字`);
            const detail = String(record.detail ?? '').trim();
            if (detail.length === 0 || detail.length > LIMITS.detail) throw fail('VALIDATION', `內容必須是 1–${LIMITS.detail} 字`);
            const requesterId = record.requesterId == null || String(record.requesterId).trim() === '' ? null : String(record.requesterId);
            if (requesterId != null && !SNOWFLAKE.test(requesterId)) throw fail('VALIDATION', '投稿人必須是 id');
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 筆提案(該清舊的了)`);
            const votes = record.votes != null && typeof record.votes === 'object' && !Array.isArray(record.votes)
                ? Object.fromEntries(Object.entries(record.votes).slice(0, LIMITS.keep).map(([id, choice]) => [String(id), choice === 'no' ? 'no' : 'yes']))
                : {};
            return {
                title, detail, requesterId,
                anonymous: record.anonymous === true,
                votes,
                messageId: record.messageId == null ? null : String(record.messageId),
                endsAt: record.endsAt == null ? null : Number(record.endsAt),
                closed: record.closed === true
            };
        },
        async onTransition(record, { from, to, guildId }) {
            const settings = helper.settings(guildId);
            if (to === STATUS.voting) {
                if (settings.channel == null) throw fail('VALIDATION', '還沒設定提案頻道(主控台的設定頁籤)');
                const endsAt = record.endsAt != null && record.endsAt > Date.now() ? record.endsAt : Date.now() + settings.days * 24 * 60 * 60 * 1000;
                const key = `close:${record.id}`;
                helper.cancel(key);
                // 這裡不能 await 同集合的 store 寫入:endsAt 放在回傳值裡,訊息 id 由 publish 的回報補記
                helper.at(endsAt, key, () => closeVoting(helper, guildId, record));
                helper.act({ platform: PLATFORM, channelId: String(settings.channel) }, {
                    activity: 'publish',
                    content: buildVoteText({ ...record, endsAt, closed: false }, { labels: labelsOf(helper, guildId) }),
                    meta: { components: voteButtons(record) },
                    onDone: async result => {
                        if (!result?.messageId) return;
                        try { await helper.records.save(guildId, { id: record.id, messageId: String(result.messageId) }); }
                        catch (error) { helper.ctx.log(`[ideas] 投票訊息 id 記不下:${error?.stack ?? error}`, 'error'); }
                    }
                });
                return { ...record, endsAt, closed: false };
            }
            if (from === STATUS.voting && to !== STATUS.voting) helper.cancel(`close:${record.id}`);
            // 有結論的轉移(規劃中/已完成/婉拒):投票訊息上寫結論、收按鈕(沒有投票訊息就什麼都不做)
            const results = { [STATUS.planning]: 'result_planning', [STATUS.done]: 'result_done', [STATUS.rejected]: 'result_rejected' };
            if (results[to] != null) conclude(helper, guildId, record, helper.text(results[to]));
            return record;
        }
    },

    strings: {
        'zh-TW': {
            received: '已收到提案「{標題}」,等管理員審核。',
            voted: '已記下你的投票:{選擇}。',
            changed: '已改票:{選擇}。',
            voting_closed: '這個提案的投票已經結束了。',
            not_found: '找不到這個提案(可能已被移除)。',
            anonymous_label: '(匿名)',
            voting_label: '按下面的按鈕投票:一人一票,可以改。',
            closed_label: '投票已結束。',
            result_planning: '已進入規劃 🛠️',
            result_done: '已採納並完成 ✅',
            result_rejected: '已婉拒 ❌'
        },
        en: {
            received: 'Proposal "{標題}" received — waiting for review.',
            voted: 'Your vote is counted: {選擇}.',
            changed: 'Vote changed: {選擇}.',
            voting_closed: 'Voting on this proposal has ended.',
            not_found: 'That proposal could not be found (it may have been removed).',
            anonymous_label: '(anonymous)',
            voting_label: 'Vote with the buttons below: one vote each, changeable.',
            closed_label: 'Voting has ended.',
            result_planning: 'Moved to planning 🛠️',
            result_done: 'Adopted and done ✅',
            result_rejected: 'Rejected ❌'
        },
        ja: {
            received: '提案「{標題}」を受け付けました。審核をお待ちください。',
            voted: '投票を記録しました:{選擇}。',
            changed: '投票を変更しました:{選擇}。',
            voting_closed: 'この提案の投票は終了しました。',
            not_found: 'その提案は見つかりません(削除された可能性があります)。',
            anonymous_label: '(匿名)',
            voting_label: '下のボタンで投票:1 人 1 票、変更できます。',
            closed_label: '投票は終了しました。',
            result_planning: '計画フェーズへ 🛠️',
            result_done: '採用・完了 ✅',
            result_rejected: '見送り ❌'
        }
    },

    commands: [{
        name: 'idea',
        description: '建議箱',
        subs: {
            submit: {
                description: '投稿一個建議(填表單)',
                run: (message, ix, f) => f.act(message, {
                    activity: 'modal', target: ix.id,
                    meta: {
                        title: '投稿建議', customId: f.customId('new'),
                        fields: [
                            { customId: 'title', label: '標題', style: 'short', required: true, maxLength: LIMITS.title, placeholder: '一句話說完你的建議' },
                            { customId: 'detail', label: '內容', style: 'paragraph', required: true, maxLength: LIMITS.detail, placeholder: '多說一點:想做什麼、為什麼、大概怎麼做' }
                        ]
                    }
                })
            }
        }
    }],

    modals: {
        'ideas:new': {
            run: async (message, ix, f) => {
                const guildId = f.guildOf(message);
                const title = String(ix.fields.title ?? '').trim();
                const detail = String(ix.fields.detail ?? '').trim();
                if (title.length === 0 || title.length > LIMITS.title) throw fail('VALIDATION', `標題必須是 1–${LIMITS.title} 字`);
                if (detail.length === 0 || detail.length > LIMITS.detail) throw fail('VALIDATION', `內容必須是 1–${LIMITS.detail} 字`);
                const { doc } = await f.records.save(guildId, { title, detail, requesterId: String(message.author.id), anonymous: false, votes: {} });
                await f.event(guildId, { kind: 'idea.created', title: `新提案:${doc.title}`, detail: doc.detail, actorId: message.author.id, targetId: doc.id });
                return f.t(message)('received', { 標題: doc.title });
            }
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const count = status => list.filter(record => record.status === status).length;
        const open = list.filter(record => record.status === STATUS.voting && !record.closed);
        const tally = id => Object.values(id.votes ?? {});
        return [
            { label: '待審核 / 投票中', value: `${count(STATUS.pending)} / ${count(STATUS.voting)}` },
            { label: '規劃中 / 已完成', value: `${count(STATUS.planning)} / ${count(STATUS.done)}` },
            { label: '進行中的投票', value: open.length },
            { label: '總票數(全部提案)', value: list.reduce((sum, record) => sum + tally(record).length, 0) }
        ];
    },

    setup(f) {
        helper = f;
        // 啟動:還在投票中的提案,重排關閉的計時器(計時器只在記憶體)
        const guilds = [...new Set(f.store.collections()
            .map(collection => /^guilds\/([0-9]{1,20})(?:\/|$)/.exec(collection)?.[1]).filter(Boolean))];
        for (const guildId of guilds) {
            for (const record of f.records.list(guildId)) {
                if (record.status !== STATUS.voting || record.closed) continue;
                const at = record.endsAt != null && record.endsAt > Date.now() ? record.endsAt : Date.now();
                f.at(at, `close:${record.id}`, () => closeVoting(f, guildId, record));
            }
        }
        // 成員按投票按鈕:一人一票、可以改;投票訊息即時更新票數
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                const hit = f.component(entry);
                if (hit?.name !== 'vote') return;
                const [id, choice] = hit.args;
                const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
                const t = f.t(guildId ?? null);
                const respond = text => f.act(entry, { activity: 'respond', target: hit.interactionId, meta: { text } });
                try {
                    const record = helper.records.get(guildId, id);
                    if (!record) return respond(t('not_found'));
                    if (record.status !== STATUS.voting || record.closed) return respond(t('voting_closed'));
                    if (!f.store.claim(`ideas:vote:${hit.interactionId}`, 60 * 1000)) return;
                    const votes = { ...(record.votes ?? {}) };
                    const authorId = String(entry.authorId ?? '');
                    const previous = votes[authorId];
                    votes[authorId] = choice === 'no' ? 'no' : 'yes';
                    const { doc } = await helper.records.save(guildId, { id: record.id, votes });
                    if (doc.messageId != null) {
                        helper.act(entry, {
                            activity: 'edit', target: String(doc.messageId),
                            content: buildVoteText(doc, { labels: labelsOf(helper, guildId) }),
                            meta: { components: voteButtons(doc) }
                        });
                    }
                    await helper.event(guildId, {
                        kind: 'ideas.vote', title: `提案投票:${doc.title}`, actorId: authorId, targetId: doc.id,
                        detail: `${CHOICES[votes[authorId]]}${previous == null ? '' : `(原本:${CHOICES[previous]})`}`
                    });
                    respond(previous == null ? t('voted', { 選擇: CHOICES[votes[authorId]] }) : t('changed', { 選擇: CHOICES[votes[authorId]] }));
                } catch (error) {
                    helper.ctx.log(`[ideas] 投票處理失敗(${hit.customId}):${error?.stack ?? error}`, 'error');
                    respond(t('not_found'));
                }
            }))
        });
    }
});
