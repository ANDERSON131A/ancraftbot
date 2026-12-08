// tickets.mjs — 客服工單:成員以 /ticket open 填表單開單 → 建立記錄,並在指定的頻道下開一個私人討論串
// (負責的身分組會被加進來)。認領、結案、重開由有本功能管理權限的人在 Discord 裡使用,或在主控台的「管理」頁籤操作
// (那一頁就是工單佇列)。討論串開不成(還沒指定頻道、機器人缺權限)時退回「只記錄」,並把原因送到管理通知頻道。
//
// 工單:待處理 →(認領)處理中 →(結案)已結案 →(重開)處理中
// 狀態變更的副作用(討論串裡公告、結案上鎖、重開解鎖)集中在 records.onTransition:指令與主控台走同一條路

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';

const STATUS = { open: '待處理', doing: '處理中', closed: '已結案' };
const LIMITS = Object.freeze({ subject: 100, detail: 1000, prompt: 100, reason: 200, threadName: 100, maxOpen: 10 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const mention = id => (id == null || id === 'console' ? '' : `<@${id}>`);
const channelMention = id => (id == null ? '' : `<#${id}>`);
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');      // 依碼點截斷,不切開表情符號
const where = record => (record.threadId == null ? '' : `,討論串:${channelMention(record.threadId)}`);

let helper = null;                        // defineFeature 給的輔助物件:記錄的掛鉤裡用得到(onTransition 不帶 f)
const closingReasons = new Map();         // 工單 id → 指令路徑帶進來的結案原因(主控台的路徑沒有原因)

// 自動完成用的「工單編號」選項:值是編號,名稱是「#編號 主旨(狀態)」
const TICKET_OPTION = {
    name: 'ticket', description: '工單編號(在工單的討論串裡使用時可省略)', autocomplete: true,
    complete: async (message, ix, f) => {
        const typed = String(ix.args.ticket ?? '').trim().replace(/^#/, '');
        return [...f.records.list(f.guildOf(message))].reverse()
            .filter(record => typed.length === 0 || String(record.number).startsWith(typed) || record.subject.includes(typed))
            .slice(0, 25)
            .map(record => ({ value: String(record.number), label: clip(`#${record.number} ${record.subject}(${record.status})`, 100) }));
    }
};

// 依編號找工單。沒給編號時,以「這個指令是不是在某張工單的討論串裡使用」來找
function findTicket(f, message, raw) {
    const all = f.records.list(f.guildOf(message));
    const typed = String(raw ?? '').trim().replace(/^#/, '');
    if (typed.length > 0) return all.find(record => String(record.number) === typed) ?? null;
    const channelId = message.channel?.id ?? message.origin?.channelId ?? null;
    return all.find(record => record.threadId != null && String(record.threadId) === String(channelId)) ?? null;
}

// 找工單;找不到時回覆原因,回傳 null(呼叫端不再往下走)
async function ticketOf(f, message, raw) {
    const record = findTicket(f, message, raw);
    if (record) return record;
    await f.whisper(message, f.t(message)(String(raw ?? '').trim().length > 0 ? 'not_found_ticket' : 'need_number'));
    return null;
}

// 討論串開好了:把頻道 id 記到工單上、通知管理頻道,並告訴開單的人討論串在哪
async function threadOpened(f, guildId, record, result, message) {
    const threadId = result?.channelId == null ? null : String(result.channelId);
    if (threadId == null) return threadFailed(f, guildId, record, fail('UNAVAILABLE', '平台沒有回報討論串的頻道'), message);
    const { doc } = await f.records.save(guildId, { id: record.id, threadId });
    await f.event(guildId, {
        kind: 'ticket.thread', title: `工單 #${doc.number} 已開啟討論串`, detail: `提出人 ${doc.requesterId}`,
        actorId: doc.requesterId, targetId: doc.id, link: threadId
    });
    f.notify(guildId, f.t(guildId)('notify_new', { 編號: doc.number, 主旨: doc.subject, 成員: mention(doc.requesterId), 討論串: channelMention(threadId) }), { meta: { mentions: ['users'] } });
    const interactionId = message?.meta?.interaction?.id;
    if (interactionId != null) {
        f.act(message, { activity: 'respond', target: String(interactionId), meta: { text: f.t(message)('thread_ready', { 編號: doc.number, 討論串: channelMention(threadId) }) } });
    }
}

// 討論串開不成:工單保留(只記錄),原因送到管理通知頻道;開單的人得到說明
async function threadFailed(f, guildId, record, error, message) {
    await f.event(guildId, {
        kind: 'ticket.thread_failed', title: `工單 #${record.number} 的討論串開不成(改為只記錄)`,
        detail: error?.message ?? String(error), actorId: record.requesterId, targetId: record.id
    });
    f.notify(guildId, f.t(guildId)('notify_failed', { 編號: record.number, 主旨: record.subject, 原因: error?.message ?? String(error) }));
    const interactionId = message?.meta?.interaction?.id;
    if (interactionId != null) f.act(message, { activity: 'respond', target: String(interactionId), meta: { text: f.t(message)('recorded', { 編號: record.number }) } });
}

// 狀態變更時在工單的討論串裡公告;結案上鎖、重開解鎖。沒有討論串(只記錄的工單)就什麼都不做
async function announce(f, guildId, record, { from, to, actor }) {
    const threadId = record.threadId;
    if (threadId == null) return;
    const t = f.t(guildId);
    const who = mention(actor) || (actor == null ? '管理員(主控台)' : '');
    const toThread = (content, meta = null) => f.act({ platform: PLATFORM, channelId: String(threadId) }, { activity: 'publish', content, ...(meta ? { meta } : {}) });
    const editThread = locked => f.act({ platform: PLATFORM, channelId: String(threadId) }, { activity: 'thread.edit', target: String(threadId), meta: { locked } });
    if (to === STATUS.closed) {
        await toThread(t('thread_closed', { 編號: record.number, 原因: record.closeReason ? `:${record.closeReason}` : '' }));
        await editThread(true);
    } else if (to === STATUS.open) {
        await toThread(t('thread_unclaimed', { 編號: record.number }));
    } else if (from === STATUS.closed) {
        await toThread(t('thread_reopened', { 編號: record.number, 成員: who }), { mentions: ['users'] });
        await editThread(false);
    } else {
        await toThread(t('thread_claimed', { 編號: record.number, 成員: who }), { mentions: ['users'] });
    }
}

export default defineFeature({
    id: 'tickets',
    title: '客服工單',
    group: '正式功能',
    description: '成員填表單開單,每一張工單是一個私人討論串;負責的人認領、結案、重開。',

    defaults: { parent: null, staffRoles: [], prompt: '', maxOpen: 1 },
    validateSettings(next) {
        if (next.parent != null && !SNOWFLAKE.test(String(next.parent))) throw fail('VALIDATION', '工單頻道不合法');
        if (!Array.isArray(next.staffRoles) || next.staffRoles.some(id => !SNOWFLAKE.test(String(id)))) throw fail('VALIDATION', '負責的身分組不合法');
        if (typeof next.prompt !== 'string' || next.prompt.length > LIMITS.prompt) throw fail('VALIDATION', `開單提示最多 ${LIMITS.prompt} 字`);
        const maxOpen = Number(next.maxOpen);
        if (!Number.isInteger(maxOpen) || maxOpen < 0 || maxOpen > LIMITS.maxOpen) throw fail('VALIDATION', `每人同時可開的工單必須是 0–${LIMITS.maxOpen}(0 = 不限)`);
        return {
            parent: next.parent == null ? null : String(next.parent),
            staffRoles: [...new Set(next.staffRoles.map(String))],
            prompt: next.prompt.trim(),
            maxOpen
        };
    },
    settingsFields: [
        { key: 'parent', label: '工單頻道', type: 'channel', hint: '每一張工單的私人討論串開在這個頻道底下;留空 = 只記錄工單、不開討論串' },
        { key: 'staffRoles', label: '負責的身分組', type: 'roles', hint: '會被加進每一張工單的討論串。要在 Discord 裡認領、結案,還得到「伺服器設定 → 管理權限」開放本功能' },
        { key: 'prompt', label: '開單提示', type: 'text', max: LIMITS.prompt, hint: '成員填表單時,「說明」欄位裡的提示文字' },
        { key: 'maxOpen', label: '每人同時可開的工單', type: 'number', min: 0, max: LIMITS.maxOpen, hint: '還沒結案的工單算在內;0 = 不限' }
    ],

    records: {
        name: '工單',
        description: '成員在 Discord 以 /ticket open 開的單。在這裡手動建立或改狀態都會生效(手動建立的不開討論串)。',
        initial: STATUS.open,
        statuses: [STATUS.open, STATUS.doing, STATUS.closed],
        transitions: [
            { from: STATUS.open, to: STATUS.doing, label: '認領' },
            { from: STATUS.doing, to: STATUS.open, label: '取消認領' },
            { from: STATUS.open, to: STATUS.closed, label: '結案' },
            { from: STATUS.doing, to: STATUS.closed, label: '結案' },
            { from: STATUS.closed, to: STATUS.doing, label: '重開' }
        ],
        title: record => `#${record.number} ${record.subject}`,
        fields: [
            { key: 'subject', label: '主旨', type: 'text', required: true, max: LIMITS.subject },
            { key: 'detail', label: '說明', type: 'textarea', required: true, max: LIMITS.detail },
            { key: 'requesterId', label: '提出人', type: 'member', hint: '提出這張工單的成員 id' },
            { key: 'threadId', label: '討論串', type: 'text', max: 20, hint: '私人討論串的頻道 id;空白表示只記錄' }
        ],
        validate(record, { isNew, others }) {
            const subject = String(record.subject ?? '').trim();
            const detail = String(record.detail ?? '').trim();
            if (subject.length === 0 || subject.length > LIMITS.subject) throw fail('VALIDATION', `主旨必須是 1–${LIMITS.subject} 字`);
            if (detail.length === 0 || detail.length > LIMITS.detail) throw fail('VALIDATION', `說明必須是 1–${LIMITS.detail} 字`);
            const idOrEmpty = (value, label) => {
                const text = value == null ? '' : String(value).trim();
                if (text.length > 0 && !SNOWFLAKE.test(text)) throw fail('VALIDATION', `${label}必須是 id`);
                return text || null;
            };
            const number = Number(record.number);
            const highest = others.reduce((max, other) => Math.max(max, Number(other.number) || 0), 0);
            return {
                subject, detail,
                requesterId: idOrEmpty(record.requesterId, '提出人'),
                threadId: idOrEmpty(record.threadId, '討論串'),
                // 編號在建立時發給(同一個伺服器裡遞增);之後不變
                number: isNew || !Number.isInteger(number) ? highest + 1 : number,
                claimedBy: record.claimedBy == null ? null : String(record.claimedBy),
                closedBy: record.closedBy == null ? null : String(record.closedBy),
                closeReason: record.closeReason == null ? null : String(record.closeReason)
            };
        },
        // 動作(討論串裡的公告)是副作用:失敗只記下來,不擋住狀態變更
        async onTransition(record, { from, to, by, guildId }) {
            const actor = by != null && by !== 'console' ? String(by) : null;
            const next = { ...record };
            if (to === STATUS.doing) next.claimedBy = actor ?? 'console';
            if (to === STATUS.open) next.claimedBy = null;
            if (to === STATUS.closed) {
                next.closedBy = actor ?? 'console';
                next.closeReason = closingReasons.get(String(record.id)) ?? null;
            }
            try { await announce(helper, guildId, next, { from, to, actor }); }
            catch (error) { helper.ctx.log(`[tickets] 工單 #${next.number} 的討論串公告失敗:${error?.stack ?? error}`, 'error'); }
            return next;
        }
    },

    strings: {
        'zh-TW': {
            not_found_ticket: '找不到這張工單。',
            need_number: '請指定工單編號(例:/ticket claim 12)。',
            already_mine: '工單 #{編號} 本來就是你在處理的。',
            claimed_by: '工單 #{編號} 已經由 {成員} 認領。',
            cannot_claim: '工單 #{編號} 目前的狀態是「{狀態}」,只有待處理的工單能認領。',
            claimed: '已認領工單 #{編號}{討論串}。',
            already_closed: '工單 #{編號} 已經結案了。',
            cannot_close: '工單 #{編號} 目前的狀態是「{狀態}」,只有還沒結案的工單能結案。',
            closed: '工單 #{編號} 已結案{原因}。',
            cannot_reopen: '工單 #{編號} 目前的狀態是「{狀態}」,只有已結案的工單能重開。',
            reopened: '工單 #{編號} 已重新開啟,由你負責處理{討論串}。',
            too_many: '你已經有 {上限} 張還沒結案的工單({編號}),結案之後才能再開新的。',
            opened_pending: '已收到工單 #{編號},正在建立討論串…',
            recorded: '已收到工單 #{編號}。負責處理的人會再與你聯繫。',
            thread_ready: '工單 #{編號} 的討論串已建立:{討論串}',
            notify_new: '新工單 #{編號}:{主旨}(提出人 {成員})→ {討論串}',
            notify_failed: '工單 #{編號}:{主旨} 已記錄,但私人討論串開不成(改為只記錄)。原因:{原因}',
            thread_opening: '**工單 #{編號}**\n**主旨**:{主旨}\n**說明**:{說明}\n\n_負責處理的人:在這裡使用 `/ticket claim` 認領,`/ticket close` 結案。_',
            thread_claimed: '**工單 #{編號}**:{成員}認領了這張工單。',
            thread_unclaimed: '**工單 #{編號}**:取消認領,回到待處理。',
            thread_closed: '**工單 #{編號}**:已結案{原因}。這個討論串已上鎖;需要再處理時使用 `/ticket reopen {編號}`。',
            thread_reopened: '**工單 #{編號}**:已重新開啟,由 {成員}負責處理。',
            thread_name: '工單 #{編號} {主旨}'
        },
        en: {
            not_found_ticket: 'That ticket could not be found.',
            need_number: 'Please specify the ticket number (e.g. /ticket claim 12).',
            already_mine: 'Ticket #{編號} is already yours.',
            claimed_by: 'Ticket #{編號} has already been claimed by {成員}.',
            cannot_claim: 'Ticket #{編號} is "{狀態}". Only open tickets can be claimed.',
            claimed: 'You have claimed ticket #{編號}{討論串}.',
            already_closed: 'Ticket #{編號} is already closed.',
            cannot_close: 'Ticket #{編號} is "{狀態}". Only tickets that are not closed can be closed.',
            closed: 'Ticket #{編號} has been closed{原因}.',
            cannot_reopen: 'Ticket #{編號} is "{狀態}". Only closed tickets can be reopened.',
            reopened: 'Ticket #{編號} has been reopened and assigned to you{討論串}.',
            too_many: 'You already have {上限} ticket(s) that are not closed ({編號}). Close one before opening another.',
            opened_pending: 'Ticket #{編號} received. Creating its thread…',
            recorded: 'Ticket #{編號} has been recorded. Someone will follow up with you.',
            thread_ready: 'The thread for ticket #{編號} is ready: {討論串}',
            notify_new: 'New ticket #{編號}: {主旨} (by {成員}) → {討論串}',
            notify_failed: 'Ticket #{編號} ({主旨}) was recorded, but its private thread could not be created. Reason: {原因}',
            thread_opening: '**Ticket #{編號}**\n**Subject**: {主旨}\n**Details**: {說明}\n\n_Staff: use `/ticket claim` here to take it and `/ticket close` to close it._',
            thread_claimed: '**Ticket #{編號}**: {成員} claimed this ticket.',
            thread_unclaimed: '**Ticket #{編號}**: unclaimed. Back to open.',
            thread_closed: '**Ticket #{編號}**: closed{原因}. This thread is locked; use `/ticket reopen {編號}` if it needs attention again.',
            thread_reopened: '**Ticket #{編號}**: reopened. {成員} is handling it.',
            thread_name: 'Ticket #{編號} {主旨}'
        },
        ja: {
            not_found_ticket: 'そのチケットは見つかりません。',
            need_number: 'チケット番号を指定してください(例:/ticket claim 12)。',
            already_mine: 'チケット #{編號} はすでにあなたが担当しています。',
            claimed_by: 'チケット #{編號} はすでに {成員} が担当しています。',
            cannot_claim: 'チケット #{編號} は「{狀態}」です。未対応のチケットのみ引き受けられます。',
            claimed: 'チケット #{編號} を引き受けました{討論串}。',
            already_closed: 'チケット #{編號} はすでにクローズされています。',
            cannot_close: 'チケット #{編號} は「{狀態}」です。未クローズのチケットのみクローズできます。',
            closed: 'チケット #{編號} をクローズしました{原因}。',
            cannot_reopen: 'チケット #{編號} は「{狀態}」です。クローズ済みのチケットのみ再開できます。',
            reopened: 'チケット #{編號} を再開しました。あなたが担当します{討論串}。',
            too_many: '未クローズのチケットがすでに {上限} 件あります({編號})。どれかをクローズしてから開いてください。',
            opened_pending: 'チケット #{編號} を受け付けました。スレッドを作成しています…',
            recorded: 'チケット #{編號} を受け付けました。担当者から連絡します。',
            thread_ready: 'チケット #{編號} のスレッドができました:{討論串}',
            notify_new: '新しいチケット #{編號}:{主旨}(提出者 {成員})→ {討論串}',
            notify_failed: 'チケット #{編號}({主旨})は記録されましたが、非公開スレッドを作成できませんでした。理由:{原因}',
            thread_opening: '**チケット #{編號}**\n**件名**:{主旨}\n**内容**:{說明}\n\n_担当者:ここで `/ticket claim` で引き受け、`/ticket close` でクローズします。_',
            thread_claimed: '**チケット #{編號}**:{成員}が担当しました。',
            thread_unclaimed: '**チケット #{編號}**:担当を外され、未対応に戻りました。',
            thread_closed: '**チケット #{編號}**:クローズされました{原因}。このスレッドはロックされています。再対応が必要な場合は `/ticket reopen {編號}` を使ってください。',
            thread_reopened: '**チケット #{編號}**:再開されました。担当は {成員} です。',
            thread_name: 'チケット #{編號} {主旨}'
        }
    },

    commands: [{
        name: 'ticket',
        description: '客服工單',
        subs: {
            open: {
                description: '開啟一張工單(填表單)',
                run: (message, ix, f) => f.act(message, {
                    activity: 'modal', target: ix.id,
                    meta: {
                        title: '開啟工單', customId: f.customId('new'),
                        fields: [
                            { customId: 'subject', label: '主旨', style: 'short', required: true, maxLength: LIMITS.subject, placeholder: '一句話說明問題' },
                            { customId: 'detail', label: '說明', style: 'paragraph', required: true, maxLength: LIMITS.detail, placeholder: f.settings(f.guildOf(message)).prompt || undefined }
                        ]
                    }
                })
            },
            claim: {
                description: '認領工單(負責處理的人)',
                admin: true,
                options: [TICKET_OPTION],
                run: async (message, ix, f) => {
                    const record = await ticketOf(f, message, ix.args.ticket);
                    if (!record) return;
                    const t = f.t(message);
                    if (record.status === STATUS.doing && String(record.claimedBy) === String(message.author.id)) return f.whisper(message, t('already_mine', { 編號: record.number }));
                    if (record.status === STATUS.doing) return f.whisper(message, t('claimed_by', { 編號: record.number, 成員: mention(record.claimedBy) || '其他人' }));
                    if (record.status !== STATUS.open) return f.whisper(message, t('cannot_claim', { 編號: record.number, 狀態: record.status }));
                    const { doc } = await f.records.transition(f.guildOf(message), record.id, STATUS.doing, { by: message.author.id });
                    return t('claimed', { 編號: doc.number, 討論串: where(doc) });
                }
            },
            close: {
                description: '結案',
                admin: true,
                options: [TICKET_OPTION, { name: 'reason', description: '結案原因(可省略)', maxLength: LIMITS.reason }],
                run: async (message, ix, f) => {
                    const record = await ticketOf(f, message, ix.args.ticket);
                    if (!record) return;
                    const t = f.t(message);
                    if (record.status === STATUS.closed) return f.whisper(message, t('already_closed', { 編號: record.number }));
                    const reason = String(ix.args.reason ?? '').trim() || null;
                    closingReasons.set(String(record.id), reason);
                    let doc;
                    try { ({ doc } = await f.records.transition(f.guildOf(message), record.id, STATUS.closed, { by: message.author.id })); }
                    finally { closingReasons.delete(String(record.id)); }
                    return t('closed', { 編號: doc.number, 原因: reason ? `:${reason}` : '' });
                }
            },
            reopen: {
                description: '重新開啟已結案的工單',
                admin: true,
                options: [TICKET_OPTION],
                run: async (message, ix, f) => {
                    const record = await ticketOf(f, message, ix.args.ticket);
                    if (!record) return;
                    const t = f.t(message);
                    if (record.status !== STATUS.closed) return f.whisper(message, t('cannot_reopen', { 編號: record.number, 狀態: record.status }));
                    const { doc } = await f.records.transition(f.guildOf(message), record.id, STATUS.doing, { by: message.author.id });
                    return t('reopened', { 編號: doc.number, 討論串: where(doc) });
                }
            }
        }
    }],

    modals: {
        'tickets:new': {
            run: async (message, ix, f) => {
                const guildId = f.guildOf(message);
                const settings = f.settings(guildId);
                const t = f.t(message);
                const subject = String(ix.fields.subject ?? '').trim();
                const detail = String(ix.fields.detail ?? '').trim();
                if (subject.length === 0 || subject.length > LIMITS.subject) throw fail('VALIDATION', `主旨必須是 1–${LIMITS.subject} 字`);
                if (detail.length === 0 || detail.length > LIMITS.detail) throw fail('VALIDATION', `說明必須是 1–${LIMITS.detail} 字`);
                const mine = f.records.list(guildId).filter(record => record.status !== STATUS.closed && String(record.requesterId) === String(message.author.id));
                if (settings.maxOpen > 0 && mine.length >= settings.maxOpen) {
                    throw fail('VALIDATION', t('too_many', { 上限: settings.maxOpen, 編號: mine.map(record => `#${record.number}`).join('、') }));
                }
                const { doc } = await f.records.save(guildId, {
                    subject, detail,
                    requesterId: String(message.author.id), threadId: null, claimedBy: null
                });
                await f.event(guildId, { kind: 'ticket.created', title: `工單 #${doc.number}:${doc.subject}`, detail: doc.detail, actorId: message.author.id, targetId: doc.id });
                if (settings.parent == null) return t('recorded', { 編號: doc.number });
                f.act({ platform: PLATFORM, channelId: String(settings.parent) }, {
                    activity: 'thread.open',
                    meta: {
                        parent: String(settings.parent),
                        name: clip(t('thread_name', { 編號: doc.number, 主旨: doc.subject }), LIMITS.threadName),
                        invite: settings.staffRoles,
                        text: t('thread_opening', { 編號: doc.number, 主旨: doc.subject, 說明: doc.detail })
                    },
                    // 回報不會在這個呼叫堆疊裡發生:經由本插件的端點回來(f.endpoint 的外層分派給這兩個回呼)
                    onDone: (result) => threadOpened(f, guildId, doc, result, message),
                    onFailed: (error) => threadFailed(f, guildId, doc, error, message)
                });
                return t('opened_pending', { 編號: doc.number });
            }
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const count = status => list.filter(record => record.status === status).length;
        return [
            { label: STATUS.open, value: count(STATUS.open) }, { label: STATUS.doing, value: count(STATUS.doing) }, { label: STATUS.closed, value: count(STATUS.closed) },
            { label: '討論串', value: f.settings(guildId).parent == null ? '未指定工單頻道(只記錄)' : '已啟用' }
        ];
    },

    setup(f) {
        helper = f;
        // thread.open 的回報(action.done / action.failed)是活動事件:經由這個端點回到插件,
        // 由 f.endpoint 的外層吸收並分派給等待中的回呼(其餘的 entry 這裡不處理)
        f.endpoint({ deliver: () => undefined });
    }
});
