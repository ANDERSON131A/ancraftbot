// giveaways.mjs — 抽獎活動:開始之後在指定頻道貼出「參加」按鈕;資格以按下當時的身分組判定;
// 截止自動抽出並公布(同一則訊息編輯成結果),可以提前結束(照樣抽)或取消;取消的可以恢復草稿再來一次。
// 截止時間記在記錄上(endsAt),啟動時重排計時器;過點的照樣抽出。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';

const STATUS = { draft: '草稿', running: '進行中', done: '已結束', cancelled: '已取消' };
const LIMITS = Object.freeze({ name: 32, prize: 100, winnersMax: 10, minutesMin: 1, minutesMax: 30 * 24 * 60, perGuild: 20, keep: 500 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');
const mention = id => `<@${id}>`;

// 從參加名單抽出得獎者:洗牌後取前 n 個(洗牌用注入的亂數,測試得以重現)
export function pickWinners(entries, count, random = Math.random) {
    const ids = Object.keys(entries ?? {});
    for (let index = ids.length - 1; index > 0; index--) {
        const swap = Math.floor(random() * (index + 1));
        [ids[index], ids[swap]] = [ids[swap], ids[index]];
    }
    return ids.slice(0, Math.max(0, Number(count) || 0));
}

// 抽獎訊息的文字:進行中(人數)、已結束(得獎者)、已取消
export function buildGiveawayText(record, { labels = {} } = {}) {
    const t = {
        join: '按下面的按鈕參加!',
        count: n => `目前 ${n} 人參加`,
        nobody: '沒有人參加,這次就辦不成啦。',
        winners: ids => `得獎的 ${ids.length} 位:${ids.map(mention).join(' ')}`,
        cancelled: '這個抽獎已取消。',
        eligibility: roles => (roles.length === 0 ? '資格:所有成員' : `資格:${roles.map(id => `<@&${id}>`).join('、')}`),
        ...labels
    };
    const head = `**抽獎活動:${clip(record.prize ?? record.name, LIMITS.prize)}**`;
    if (record.status === STATUS.cancelled) return `${head}\n${t.cancelled}`;
    if (record.status === STATUS.done) {
        const winners = record.winnerIds ?? [];
        return `${head}\n${winners.length === 0 ? t.nobody : t.winners(winners)}`;
    }
    return [
        head,
        `獎勵份數:${record.winners}`,
        t.eligibility(record.roles ?? []),
        t.join,
        t.count(Object.keys(record.entries ?? {}).length)
    ].join('\n');
}

export const joinButton = record => [{ buttons: [{ label: '參加 🎉', customId: `giveaways:join:${record.id}`, style: 'primary' }] }];

let helper = null;      // onTransition 沒有 f

// 截止(到點或提前):抽出、公布、記事件。轉移到「已結束」時呼叫
async function drawAndAnnounce(f, guildId, record, { by = null } = {}) {
    const winnerIds = pickWinners(record.entries, record.winners);
    const where = record.channel;
    await f.event(guildId, {
        kind: 'giveaway.done', title: `抽獎結束:${record.prize}`, targetId: record.id,
        detail: `${Object.keys(record.entries ?? {}).length} 人參加 → ${winnerIds.length === 0 ? '沒有人得獎' : winnerIds.map(mention).join(' ')}${by == null ? '' : `(提前結束:${by})`}`
    });
    if (record.messageId != null && where != null) {
        f.act({ platform: PLATFORM, channelId: String(where) }, {
            activity: 'edit', target: String(record.messageId),
            content: buildGiveawayText({ ...record, winnerIds }), meta: { mentions: ['users'] }
        });
    }
    return winnerIds;
}

export default defineFeature({
    id: 'giveaways',
    title: '抽獎活動',
    group: '活動與互動',
    description: '在頻道貼出「參加」按鈕的抽獎;截止自動抽出並公布,可以指定資格身分組、提前結束或取消。',

    records: {
        name: '抽獎',
        description: '一場抽獎 = 獎品、份數、持續時間與資格。開始之後在頻道貼出參加按鈕,截止自動抽出。',
        statuses: [STATUS.draft, STATUS.running, STATUS.done, STATUS.cancelled],
        transitions: [
            { from: STATUS.draft, to: STATUS.running, label: '開始' },
            { from: STATUS.running, to: STATUS.done, label: '截止' },
            { from: STATUS.running, to: STATUS.cancelled, label: '取消' },
            { from: STATUS.cancelled, to: STATUS.draft, label: '恢復草稿' },
            { from: STATUS.done, to: STATUS.draft, label: '複用草稿' }
        ],
        title: record => `${record.name}(${record.prize})`,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.name },
            { key: 'prize', label: '獎品', type: 'text', required: true, max: LIMITS.prize },
            { key: 'winners', label: '得獎份數', type: 'number', required: true, min: 1, max: LIMITS.winnersMax },
            { key: 'minutes', label: '持續分鐘', type: 'number', required: true, min: LIMITS.minutesMin, max: LIMITS.minutesMax },
            { key: 'channel', label: '舉辦頻道', type: 'channel', hint: '開始時必須指定' },
            { key: 'roles', label: '資格身分組', type: 'roles', hint: '留空 = 所有成員都能參加;資格以按下按鈕當時的身分組判定' }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `名稱必須是 1–${LIMITS.name} 字`);
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有「${name}」這場抽獎了`);
            const prize = String(record.prize ?? '').trim();
            if (prize.length === 0 || prize.length > LIMITS.prize) throw fail('VALIDATION', `獎品必須是 1–${LIMITS.prize} 字`);
            const winners = Number(record.winners);
            if (!Number.isInteger(winners) || winners < 1 || winners > LIMITS.winnersMax) throw fail('VALIDATION', `得獎份數必須是 1–${LIMITS.winnersMax} 的整數`);
            const minutes = Number(record.minutes);
            if (!Number.isInteger(minutes) || minutes < LIMITS.minutesMin || minutes > LIMITS.minutesMax) throw fail('VALIDATION', `持續分鐘必須是 ${LIMITS.minutesMin}–${LIMITS.minutesMax} 的整數`);
            const roles = [...new Set((Array.isArray(record.roles) ? record.roles : []).map(String))];
            if (roles.some(id => !SNOWFLAKE.test(id))) throw fail('VALIDATION', '資格身分組必須是 id');
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 場抽獎`);
            const entries = record.entries != null && typeof record.entries === 'object' && !Array.isArray(record.entries)
                ? Object.fromEntries(Object.entries(record.entries).slice(0, LIMITS.keep).map(([id, at]) => [String(id), Number(at) || 0]))
                : {};
            return {
                name, prize, winners, minutes, roles, entries,
                channel: record.channel == null || String(record.channel).length === 0 ? null : String(record.channel),
                messageId: record.messageId == null ? null : String(record.messageId),
                endsAt: record.endsAt == null ? null : Number(record.endsAt),
                winnerIds: (Array.isArray(record.winnerIds) ? record.winnerIds : []).map(String)
            };
        },
        async onTransition(record, { from, to, guildId, by }) {
            const key = `draw:${record.id}`;
            if (to === STATUS.running) {
                if (record.channel == null) throw fail('VALIDATION', '開始之前要先指定舉辦頻道');
                const endsAt = Date.now() + record.minutes * 60 * 1000;
                helper.cancel(key);
                // endsAt 放在回傳值裡(這裡不能 await 同集合的 store 寫入);訊息 id 由 publish 的回報補記
                helper.at(endsAt, key, () => helper.records.transition(guildId, record.id, STATUS.done).catch(error => helper.ctx.log(`[giveaways] 自動截止失敗(${record.name}):${error?.stack ?? error}`, 'error')));
                helper.act({ platform: PLATFORM, channelId: String(record.channel) }, {
                    activity: 'publish',
                    content: buildGiveawayText({ ...record, endsAt, entries: record.entries ?? {} }),
                    meta: { components: joinButton(record) },
                    onDone: async result => {
                        if (!result?.messageId) return;
                        try { await helper.records.save(guildId, { id: record.id, messageId: String(result.messageId) }); }
                        catch (error) { helper.ctx.log(`[giveaways] 抽獎訊息 id 記不下:${error?.stack ?? error}`, 'error'); }
                    }
                });
                return { ...record, endsAt };
            }
            if (to === STATUS.done) {
                helper.cancel(key);
                const winnerIds = await drawAndAnnounce(helper, guildId, record, { by: by != null && by !== 'console' ? String(by) : null });
                return { ...record, winnerIds };
            }
            if (to === STATUS.cancelled) {
                helper.cancel(key);
                if (record.messageId != null && record.channel != null) {
                    helper.act({ platform: PLATFORM, channelId: String(record.channel) }, {
                        activity: 'edit', target: String(record.messageId), content: buildGiveawayText({ ...record, status: STATUS.cancelled })
                    });
                }
                await helper.event(guildId, { kind: 'giveaway.cancelled', title: `抽獎取消:${record.prize}`, targetId: record.id });
                return record;
            }
            if (to === STATUS.draft) {
                // 恢復草稿/複用:參加名單與上一次的結果清掉,重新開始
                return { ...record, entries: {}, messageId: null, endsAt: null, winnerIds: [] };
            }
            return record;
        }
    },

    strings: {
        'zh-TW': {
            joined: '參加成功!抽獎結果出來之後會在頻道公布。',
            already: '你已經參加了。',
            not_eligible: '這場抽獎限定身分組:{身分組}。',
            ended: '這場抽獎已經結束了。',
            not_found: '找不到這場抽獎(可能已被移除)。'
        },
        en: {
            joined: 'You are in! Winners will be announced in the channel.',
            already: 'You have already joined.',
            not_eligible: 'This giveaway is limited to: {身分組}.',
            ended: 'This giveaway has ended.',
            not_found: 'That giveaway could not be found (it may have been removed).'
        },
        ja: {
            joined: '参加しました!結果はチャンネルで発表されます。',
            already: 'すでに参加しています。',
            not_eligible: 'この抽選は限定ロールです:{身分組}。',
            ended: 'この抽選は終了しました。',
            not_found: 'その抽選は見つかりません(削除された可能性があります)。'
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const running = list.filter(record => record.status === STATUS.running);
        return [
            { label: '進行中 / 全部', value: `${running.length} / ${list.length}` },
            { label: '參加人次(進行中)', value: running.reduce((sum, record) => sum + Object.keys(record.entries ?? {}).length, 0) },
            { label: '已結束', value: list.filter(record => record.status === STATUS.done).length }
        ];
    },

    setup(f) {
        helper = f;
        // 啟動:還在進行中的抽獎,重排截止的計時器;已經過點的照樣抽出
        const guilds = [...new Set(f.store.collections()
            .map(collection => /^guilds\/([0-9]{1,20})(?:\/|$)/.exec(collection)?.[1]).filter(Boolean))];
        for (const guildId of guilds) {
            for (const record of f.records.list(guildId)) {
                if (record.status !== STATUS.running) continue;
                const at = record.endsAt != null && record.endsAt > Date.now() ? record.endsAt : Date.now();
                f.at(at, `draw:${record.id}`, () => f.records.transition(guildId, record.id, STATUS.done).catch(error => f.ctx.log(`[giveaways] 自動截止失敗(${record.name}):${error?.stack ?? error}`, 'error')));
            }
        }
        // 成員按「參加」:資格以按下當時的身分組判定;一人一份,重複按就說已參加
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                const hit = f.component(entry);
                if (hit?.name !== 'join') return;
                const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
                const t = f.t(guildId ?? null);
                const respond = text => f.act(entry, { activity: 'respond', target: hit.interactionId, meta: { text } });
                try {
                    const record = helper.records.get(guildId, hit.args[0]);
                    if (!record) return respond(t('not_found'));
                    if (record.status !== STATUS.running) return respond(t('ended'));
                    const authorId = String(entry.authorId ?? '');
                    const memberRoles = (entry.meta?.component?.memberRoles ?? []).map(String);
                    if ((record.roles ?? []).length > 0 && !record.roles.some(id => memberRoles.includes(String(id)))) {
                        return respond(t('not_eligible', { 身分組: record.roles.map(id => `<@&${id}>`).join('、') }));
                    }
                    if (!f.store.claim(`giveaways:join:${hit.interactionId}`, 60 * 1000)) return;
                    if (record.entries?.[authorId] != null) return respond(t('already'));
                    const joined = { ...(record.entries ?? {}), [authorId]: Date.now() };
                    const { doc } = await helper.records.save(guildId, { id: record.id, entries: joined });
                    if (doc.messageId != null && doc.channel != null) {
                        helper.act(entry, {
                            activity: 'edit', target: String(doc.messageId),
                            content: buildGiveawayText(doc), meta: { components: joinButton(doc) }
                        });
                    }
                    await helper.event(guildId, { kind: 'giveaway.join', title: `參加抽獎:${doc.prize}`, actorId: authorId, targetId: doc.id, detail: `${Object.keys(joined).length} 人參加` });
                    respond(t('joined'));
                } catch (error) {
                    helper.ctx.log(`[giveaways] 參加處理失敗(${hit.customId}):${error?.stack ?? error}`, 'error');
                    respond(t('not_found'));
                }
            }))
        });
    }
});
