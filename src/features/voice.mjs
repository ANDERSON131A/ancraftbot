// voice.mjs — 臨時語音房:進入觸發頻道就開一間專屬語音房並把人移進去;空的房間回收;
// 擁有者離開就把房主交給房內最早的人。/voice invite|limit|name|kick|claim 讓房主管理自己的房間;
// 「僅受邀」的房間,沒被邀請的人進來會被請回觸發頻道(為他另開一間自己的房)。
// 房間的資料(房主、邀請名單)存在 guilds/<伺服器>/voice/rooms/<房間 id>.json;
// 「房內現在有哪些人」只在記憶體(語音狀態是即時的,重啟後由下一個進出事件接續)。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';

const STATUS = { draft: '草稿', on: '啟用中', off: '已停用' };
const LIMITS = Object.freeze({ name: 100, limitMax: 99, perGuild: 10 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const MODES = Object.freeze([
    Object.freeze({ value: 'open', label: '開放' }),
    Object.freeze({ value: 'invite', label: '僅受邀' })
]);
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');
const mention = id => `<@${id}>`;

const roomsOf = (f, guildId) => f.records.list(guildId).filter(record => record.status === STATUS.on);
const roomCollection = guildId => `guilds/${guildId}/voice/rooms`;
const roomDoc = (f, guildId, roomId) => f.store.read(roomCollection(guildId), String(roomId));
const saveRoom = (f, guildId, doc) => f.store.update(roomCollection(guildId), String(doc.roomId), () => doc);
const dropRoom = (f, guildId, roomId) => f.store.remove(roomCollection(guildId), String(roomId));

// 房內的人(記憶體):roomId → [成員 id,先後順序 = 進入順序]
const occupancy = new Map();
const present = roomId => occupancy.get(String(roomId)) ?? [];
const enter = (roomId, memberId) => {
    const list = present(roomId).filter(id => id !== String(memberId));
    list.push(String(memberId));
    occupancy.set(String(roomId), list);
};
const exit = (roomId, memberId) => {
    const list = present(roomId).filter(id => id !== String(memberId));
    if (list.length === 0) occupancy.delete(String(roomId));
    else occupancy.set(String(roomId), list);
    return list;
};

// 房名:範本的 {編號} 換成這個伺服器已開過的房間數 + 1
const roomName = (f, guildId, rule) => clip(String(rule.name ?? '語音房').replaceAll('{編號}', String(f.store.ids(roomCollection(guildId)).length + 1)), LIMITS.name);

export default defineFeature({
    id: 'voice',
    title: '臨時語音房',
    group: '活動與互動',
    description: '進入觸發頻道就自動開一間語音房:空的回收、房主離開就交棒;/voice 讓房主改名、限人數、邀請與請人出去。',

    records: {
        name: '語音房規則',
        description: '一條規則 = 一個觸發頻道 + 開出來的房間長什麼樣。成員進入觸發頻道,機器人就為他開一間房並移進去。',
        statuses: [STATUS.draft, STATUS.on, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.on, label: '發布' },
            { from: STATUS.on, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.on, label: '重新發布' }
        ],
        title: record => record.name,
        fields: [
            { key: 'name', label: '房名範本', type: 'text', required: true, max: LIMITS.name, hint: '支援 {編號}(這個伺服器開過的第幾間)' },
            { key: 'trigger', label: '觸發頻道', type: 'voice', required: true, hint: '進入這個語音頻道就開房' },
            { key: 'category', label: '房間的分類', type: 'channel', hint: '新房間開在這個分類底下;留空 = 伺服器最上層' },
            { key: 'limit', label: '人數上限', type: 'number', min: 0, max: LIMITS.limitMax, hint: '0 = 不限' },
            { key: 'mode', label: '進房方式', type: 'select', required: true, choices: MODES, hint: '僅受邀:房主用 /voice invite 邀請;沒被邀請的人進來會被請回觸發頻道' }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `房名範本必須是 1–${LIMITS.name} 字`);
            const trigger = String(record.trigger ?? '').trim();
            if (!SNOWFLAKE.test(trigger)) throw fail('VALIDATION', '觸發頻道必須是語音頻道的 id');
            if (others.some(other => other.trigger === trigger)) throw fail('VALIDATION', '這個觸發頻道已經有規則了(每個頻道一條)');
            const category = record.category == null || String(record.category).trim() === '' ? null : String(record.category);
            if (category != null && !SNOWFLAKE.test(category)) throw fail('VALIDATION', '房間的分類必須是頻道 id');
            const limit = record.limit == null || record.limit === '' ? 0 : Number(record.limit);
            if (!Number.isInteger(limit) || limit < 0 || limit > LIMITS.limitMax) throw fail('VALIDATION', `人數上限必須是 0–${LIMITS.limitMax} 的整數(0 = 不限)`);
            if (!MODES.some(mode => mode.value === record.mode)) throw fail('VALIDATION', '進房方式必須是「開放」或「僅受邀」');
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 條規則`);
            return { name, trigger, category, limit, mode: record.mode };
        }
    },

    strings: {
        'zh-TW': {
            need_room: '先指定要管理的房間(/voice <項目> room:房間),或人在房間裡使用。',
            not_owner: '這個房間不是你的(房主:{成員})。',
            no_room: '你目前沒有管理中的房間。',
            invited: '已邀請 {成員} 進入「{房間}」。',
            already_invited: '{成員} 已經在邀請名單裡了。',
            limit_set: '「{房間}」的人數上限改為 {上限}。',
            name_set: '「{房間}」已改名為「{新名稱}」。',
            kicked: '已請 {成員} 離開「{房間}」。',
            claimed: '「{房間}」的房主現在是你。',
            claimed_still: '房主還在房間裡,不能認領。'
        },
        en: {
            need_room: 'Specify the room first (/voice <action> room:<room>), or use it while you are in the room.',
            not_owner: 'That room is not yours (owner: {成員}).',
            no_room: 'You have no room to manage.',
            invited: 'Invited {成員} to "{房間}".',
            already_invited: '{成員} is already on the invite list.',
            limit_set: '"{房間}" user limit is now {上限}.',
            name_set: '"{房間}" has been renamed to "{新名稱}".',
            kicked: '{成員} has been removed from "{房間}".',
            claimed: 'You are now the owner of "{房間}".',
            claimed_still: 'The owner is still in the room; you cannot claim it.'
        },
        ja: {
            need_room: 'まず部屋を指定してください(/voice <項目> room:部屋)。部屋にいる状態でも使えます。',
            not_owner: 'その部屋はあなたのものではありません(オーナー:{成員})。',
            no_room: 'あなたが管理している部屋はありません。',
            invited: '{成員} を「{房間}」に招待しました。',
            already_invited: '{成員} はすでに招待リストに入っています。',
            limit_set: '「{房間}」の上限を {上限} 人に変更しました。',
            name_set: '「{房間}」の名前を「{新名稱}」に変更しました。',
            kicked: '{成員} を「{房間}」から退出させました。',
            claimed: '「{房間}」のオーナーはあなたです。',
            claimed_still: 'オーナーがまだ部屋にいるため、引き継げません。'
        }
    },

    commands: [{
        name: 'voice',
        description: '臨時語音房(房主管理)',
        subs: {
            invite: {
                description: '邀請成員進入你的房間',
                options: [
                    { name: 'member', description: '要邀請的成員', type: 'user', required: true },
                    { name: 'room', description: '房間(你是房主時可省略)', autocomplete: true, complete: completeOwnRooms }
                ],
                run: withRoom(async (message, ix, f, room) => {
                    const member = String(ix.args.member ?? '');
                    if (!SNOWFLAKE.test(member)) throw fail('VALIDATION', '要邀請的成員必須是 id');
                    if (room.invited.includes(member)) return f.t(message)('already_invited', { 成員: mention(member) });
                    await saveRoom(f, f.guildOf(message), { ...room, invited: [...room.invited, member] });
                    return f.t(message)('invited', { 成員: mention(member), 房間: room.name });
                })
            },
            limit: {
                description: '設定房間的人數上限',
                options: [
                    { name: 'number', description: `人數上限(0 = 不限,最多 ${LIMITS.limitMax})`, required: true, min: 0, max: LIMITS.limitMax },
                    { name: 'room', description: '房間(你是房主時可省略)', autocomplete: true, complete: completeOwnRooms }
                ],
                run: withRoom(async (message, ix, f, room) => {
                    const limit = Number(ix.args.number ?? 0);
                    if (!Number.isInteger(limit) || limit < 0 || limit > LIMITS.limitMax) throw fail('VALIDATION', `人數上限必須是 0–${LIMITS.limitMax} 的整數`);
                    f.act(message, { activity: 'voice.edit', target: room.roomId, meta: { userLimit: limit } });
                    return f.t(message)('limit_set', { 房間: room.name, 上限: limit === 0 ? '不限' : `${limit} 人` });
                })
            },
            name: {
                description: '改名房間',
                options: [
                    { name: 'value', description: '新的房間名稱', required: true, maxLength: LIMITS.name },
                    { name: 'room', description: '房間(你是房主時可省略)', autocomplete: true, complete: completeOwnRooms }
                ],
                run: withRoom(async (message, ix, f, room) => {
                    const value = clip(String(ix.args.value ?? '').trim(), LIMITS.name);
                    if (value.length === 0) throw fail('VALIDATION', `房間名稱必須是 1–${LIMITS.name} 字`);
                    f.act(message, { activity: 'voice.edit', target: room.roomId, meta: { name: value } });
                    return f.t(message)('name_set', { 房間: room.name, 新名稱: value });
                })
            },
            kick: {
                description: '請成員離開你的房間(他會回到觸發頻道)',
                options: [
                    { name: 'member', description: '要請出去的成員', type: 'user', required: true },
                    { name: 'room', description: '房間(你是房主時可省略)', autocomplete: true, complete: completeOwnRooms }
                ],
                run: withRoom(async (message, ix, f, room) => {
                    const member = String(ix.args.member ?? '');
                    if (!SNOWFLAKE.test(member)) throw fail('VALIDATION', '要請出去的成員必須是 id');
                    const rule = roomsOf(f, f.guildOf(message)).find(item => item.id === room.ruleId);
                    const back = rule?.trigger;
                    if (back == null) throw fail('VALIDATION', '這個房間的規則已停用:無處可移,請直接請他離開頻道');
                    f.act(message, { activity: 'voice.move', target: member, meta: { channel: String(back) } });
                    return f.t(message)('kicked', { 成員: mention(member), 房間: room.name });
                })
            },
            claim: {
                description: '認領房主已離開的房間',
                options: [{ name: 'room', description: '房間(你在房間裡時可省略)', autocomplete: true, complete: presentRooms }],
                run: async (message, ix, f) => {
                    const room = await roomOf(f, message, ix.args.room, { claimable: true });
                    if (present(room.roomId).includes(String(message.author.id)) && room.ownerId !== String(message.author.id)) {
                        const { doc } = await saveRoom(f, f.guildOf(message), { ...room, ownerId: String(message.author.id) });
                        return f.t(message)('claimed', { 房間: doc.name });
                    }
                    return f.t(message)('claimed_still');
                }
            }
        }
    }],

    stats: (f, { guildId }) => {
        const rules = f.records.list(guildId);
        const rooms = f.store.ids(roomCollection(guildId));
        return [
            { label: '啟用中的規則', value: rules.filter(record => record.status === STATUS.on).length },
            { label: '現在的房間', value: rooms.length },
            { label: '房內的人', value: [...occupancy.values()].reduce((sum, list) => sum + list.length, 0) },
            { label: '僅受邀的規則', value: rules.filter(record => record.status === STATUS.on && record.mode === 'invite').length }
        ];
    },

    setup(f) {
        // 語音進出:進觸發頻道開房、進房間記人、離開房間回收/交棒
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                if (entry.activity !== 'voice.join' && entry.activity !== 'voice.leave') return;
                const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
                if (guildId == null || !f.isEnabled(guildId)) return;
                const memberId = String(entry.target ?? entry.authorId ?? '');
                const channel = String(entry.origin?.channelId ?? channelId);
                try {
                    if (entry.activity === 'voice.join') await onJoin(f, guildId, entry, memberId, channel);
                    else await onLeave(f, guildId, entry, memberId, channel);
                } catch (error) { f.ctx.log(`[voice] 語音活動處理失敗(${entry.activity} ${channel}):${error?.stack ?? error}`, 'error'); }
            }))
        });
    }
});

// ── 進出房間 ─────────────────────────────────────────────────
// 進入:先記房內的人;進的是觸發頻道 → 開新房並把人移進去;進的是「僅受邀」的房間且沒被邀請 → 請回觸發頻道
async function onJoin(f, guildId, entry, memberId, channel) {
    const doc = roomDoc(f, guildId, channel);
    if (doc != null) {
        enter(channel, memberId);
        if (doc.ownerId !== memberId && !doc.invited.includes(memberId)) {
            const rule = roomsOf(f, guildId).find(item => item.id === doc.ruleId);
            if (rule?.mode === 'invite' && rule.trigger != null) {
                exit(channel, memberId);
                f.act(entry, { activity: 'voice.move', target: memberId, meta: { channel: String(rule.trigger) } });
                await f.event(guildId, { kind: 'voice.denied', title: `請回未受邀的成員:${memberId}`, targetId: doc.roomId, detail: `房間:${doc.name}` });
            }
        }
        return;
    }
    const rule = roomsOf(f, guildId).find(item => item.trigger === channel);
    if (rule == null) return;
    if (!f.store.claim(`voice:open:${guildId}:${memberId}`, 15 * 1000)) return;
    f.act(entry, {
        activity: 'voice.open',
        meta: { name: roomName(f, guildId, rule), ...(rule.category != null ? { parent: rule.category } : {}), ...(rule.limit > 0 ? { userLimit: rule.limit } : {}) },
        onDone: async result => {
            if (!result?.channelId) return;
            try {
                const roomId = String(result.channelId);
                await saveRoom(f, guildId, { roomId, ruleId: rule.id, name: roomName(f, guildId, rule), ownerId: memberId, invited: [], createdAt: Date.now() });
                f.act({ platform: PLATFORM, channelId: String(rule.trigger) }, { activity: 'voice.move', target: memberId, meta: { channel: roomId } });
                await f.event(guildId, { kind: 'voice.opened', title: `開了新房間:${roomName(f, guildId, rule)}`, actorId: memberId, targetId: roomId, link: roomId });
            } catch (error) { f.ctx.log(`[voice] 開房收尾失敗:${error?.stack ?? error}`, 'error'); }
        }
    });
}

// 離開:離開的是房間 → 記人;房間空了就回收;房主走了就交給房內最早的人
async function onLeave(f, guildId, entry, memberId, channel) {
    const doc = roomDoc(f, guildId, channel);
    if (doc == null) return;
    const remaining = exit(channel, memberId);
    if (remaining.length === 0) {
        f.act(entry, { activity: 'voice.close', target: String(channel) });
        await dropRoom(f, guildId, channel);
        await f.event(guildId, { kind: 'voice.closed', title: `房間已回收:${doc.name}`, targetId: doc.roomId });
        return;
    }
    if (String(doc.ownerId) === memberId) {
        const next = remaining[0];
        await saveRoom(f, guildId, { ...doc, ownerId: next });
        f.act({ platform: PLATFORM, channelId: channel }, { activity: 'publish', content: `<@${next}> 是新的房主了(原本的房主離開)。`, meta: { mentions: ['users'] } });
        await f.event(guildId, { kind: 'voice.handover', title: `房主交棒:${doc.name}`, actorId: memberId, targetId: next, detail: `新的房主 ${next}` });
    }
}

// ── 指令的輔助 ───────────────────────────────────────────────
// 找要管理的房間:指定了 room 用它(必須是房主);沒指定 → 房主是自己的房間(一間直接用,
// 多間回一句要指定);claim 用「自己在的房間」
async function roomOf(f, message, roomId, { claimable = false } = {}) {
    const guildId = f.guildOf(message);
    const author = String(message.author.id);
    if (roomId != null) {
        const doc = roomDoc(f, guildId, roomId);
        if (doc == null) throw fail('VALIDATION', f.t(message)('no_room'));
        if (!claimable && String(doc.ownerId) !== author) {
            throw fail('VALIDATION', f.t(message)('not_owner', { 成員: mention(doc.ownerId) }));
        }
        return doc;
    }
    const mine = f.store.ids(roomCollection(guildId))
        .map(id => roomDoc(f, guildId, id)).filter(Boolean)
        .filter(doc => (claimable ? present(doc.roomId).includes(author) : String(doc.ownerId) === author));
    if (mine.length === 1) return mine[0];
    if (mine.length === 0) throw fail('VALIDATION', f.t(message)('no_room'));
    throw fail('VALIDATION', f.t(message)('need_room'));
}

// 有 room 選項的項目共用:找到房間、確認是房主,再交給處理函式
function withRoom(run) {
    return async (message, ix, f) => {
        const room = await roomOf(f, message, ix.args.room);
        return run(message, ix, f, room);
    };
}

// 自動完成:自己是房主的房間;claim 用的是自己在的房間
function completeOwnRooms(message, ix, f) {
    const guildId = f.guildOf(message);
    const author = String(message.author.id);
    const typed = String(ix.args.room ?? '').toLowerCase();
    return f.store.ids(roomCollection(guildId))
        .map(id => roomDoc(f, guildId, id)).filter(Boolean)
        .filter(doc => String(doc.ownerId) === author && (typed.length === 0 || doc.name.toLowerCase().includes(typed)))
        .slice(0, 25)
        .map(doc => ({ value: doc.roomId, label: clip(`${doc.name}(${present(doc.roomId).length} 人)`, 100) }));
}

function presentRooms(message, ix, f) {
    const guildId = f.guildOf(message);
    const author = String(message.author.id);
    const typed = String(ix.args.room ?? '').toLowerCase();
    return f.store.ids(roomCollection(guildId))
        .map(id => roomDoc(f, guildId, id)).filter(Boolean)
        .filter(doc => present(doc.roomId).includes(author) && (typed.length === 0 || doc.name.toLowerCase().includes(typed)))
        .slice(0, 25)
        .map(doc => ({ value: doc.roomId, label: clip(`${doc.name}(房主 ${doc.ownerId === author ? '是你' : doc.ownerId})`, 100) }));
}
