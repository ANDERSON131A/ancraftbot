// custom-commands.mjs — 自訂指令:每個伺服器自己定義的斜線指令,回覆固定的文字。
// 指令是「記錄」:草稿 →(發布)啟用中 ↔ 已停用;啟用中的會註冊成該伺服器的專屬斜線指令(名稱可以用中文)。
// 註冊經宿主的 commands 服務(與內建指令同一套名稱衝突檢查);平台的每日註冊次數有上限,所以主控台以合併延遲推送。
// 每個伺服器最多 100 個啟用中的指令(平台的限制)。管理都在主控台;Discord 端只負責回覆

import { defineFeature } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';
import { hasAdministrator, knownGuilds } from '../shared/server-settings.mjs';

const ID = 'custom-commands';
const NAME = /^[-_\p{L}\p{N}]{1,32}$/u;
const MAX_PER_GUILD = 100;
const STATUS = { draft: '草稿', on: '啟用中', off: '已停用' };
const AUDIENCE = Object.freeze([
    Object.freeze({ value: 'everyone', label: '所有成員' }),
    Object.freeze({ value: 'verified', label: '一般成員(已通過會員審核)' }),
    Object.freeze({ value: 'admins', label: '管理員' })
]);
const VISIBILITY = Object.freeze([
    Object.freeze({ value: 'ephemeral', label: '只有執行者看得到' }),
    Object.freeze({ value: 'public', label: '公開' })
]);
const pick = (choices, value, fallback, label) => {
    const wanted = choices.some(choice => choice.value === value) ? value : fallback;
    if (value != null && value !== '' && wanted !== value) throw fail('VALIDATION', `${label}不合法`);
    return wanted;
};

// 啟用中的指令,依伺服器分別索引:閘門的 peek 只查這裡(純讀取)
const live = new Map();            // guildId → Map(名稱 → 記錄)
const liveNames = new Set();       // 所有伺服器的啟用中名稱(peek 用)
let commands = null;               // 宿主的 commands 服務
let syncAll = null;

// 伺服器的啟用中指令 → 索引與平台註冊。名稱與內建指令衝突的(發布時擋過;之後才出現的內建指令)不註冊並記事件
const sync = async (f, guildId) => {
    const list = f.records.list(guildId).filter(record => record.status === STATUS.on);
    const blocked = list.filter(record => commands.taken(guildId, ID, record.name));
    const usable = list.filter(record => !blocked.includes(record));
    for (const name of [...(live.get(guildId)?.keys() ?? [])]) liveNames.delete(name);
    live.set(guildId, new Map(usable.map(record => [record.name, record])));
    for (const name of usable.map(record => record.name)) liveNames.add(name);
    if (usable.length === 0) commands.undeclare(ID, guildId);
    else commands.declare(ID, guildId, usable.map(record => ({ name: record.name, description: record.description, visibility: record.visibility })));
    for (const record of blocked) {
        await f.event(guildId, { kind: 'command.conflict', title: `自訂指令無法註冊:/${record.name}`, detail: '名稱與內建指令重複', targetId: record.id });
    }
};

export default defineFeature({
    id: ID,
    title: '自訂指令',
    group: '正式功能',
    description: '自己定義的斜線指令:名稱可以用中文,回覆固定的文字。啟用中的指令會註冊到伺服器裡。',

    strings: {
        'zh-TW': { unverified: '通過會員審核之後才能使用這個指令。' },
        en: { unverified: 'You can use this command after passing membership screening.' },
        ja: { unverified: 'メンバースクリーニングを完了すると、このコマンドを使えます。' }
    },

    records: {
        name: '指令',
        description: '啟用中的指令會註冊成這個伺服器的斜線指令。名稱可以用中文;回覆裡的 mention 不會通知任何人。',
        initial: STATUS.draft,
        statuses: [STATUS.draft, STATUS.on, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.on, label: '發布' },
            { from: STATUS.on, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.on, label: '重新發布' },
            { from: STATUS.on, to: STATUS.draft, label: '收回' }
        ],
        title: record => `/${record.name ?? '指令'}`,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: 32, hint: '斜線指令的名稱:1–32 字的小寫英數、底線、連字號,或中文' },
            { key: 'description', label: '說明', type: 'text', required: true, max: 100, hint: '成員輸入指令時看到的說明' },
            { key: 'reply', label: '回覆內容', type: 'textarea', required: true, max: 1500 },
            { key: 'audience', label: '誰可以使用', type: 'select', required: true, choices: AUDIENCE },
            { key: 'visibility', label: '回覆的可見性', type: 'select', required: true, choices: VISIBILITY }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (!NAME.test(name) || name !== name.toLowerCase()) throw fail('VALIDATION', '指令名稱必須是 1–32 字的小寫英數、底線、連字號或中文');
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有一個叫「${name}」的指令`);
            const description = String(record.description ?? '').trim();
            if (description.length === 0 || description.length > 100) throw fail('VALIDATION', '說明必須是 1–100 字');
            const reply = String(record.reply ?? '').trim();
            if (reply.length === 0 || reply.length > 1500) throw fail('VALIDATION', '回覆內容必須是 1–1500 字');
            return {
                name, description, reply,
                audience: pick(AUDIENCE, record.audience, 'everyone', '「誰可以使用」'),
                visibility: pick(VISIBILITY, record.visibility, 'ephemeral', '「回覆的可見性」')
            };
        },
        // 發布:不能與內建指令重名、不超過每個伺服器的上限
        onTransition(record, { to, guildId, others }) {
            if (to !== STATUS.on) return record;
            if (commands.taken(guildId, ID, record.name)) throw fail('VALIDATION', `「${record.name}」是內建指令的名稱,請換一個`);
            if (others.filter(other => other.status === STATUS.on).length >= MAX_PER_GUILD) {
                throw fail('VALIDATION', `每個伺服器最多 ${MAX_PER_GUILD} 個啟用中的指令(平台的限制)`);
            }
            return record;
        },
        onChanged: guildId => { syncAll?.(guildId); }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        return [
            { label: '啟用中', value: list.filter(record => record.status === STATUS.on).length },
            { label: '草稿', value: list.filter(record => record.status === STATUS.draft).length },
            { label: '已停用', value: list.filter(record => record.status === STATUS.off).length }
        ];
    },

    // 名稱在運行期間才決定:peek 只查 liveNames(純讀取)
    dynamicNames: () => liveNames,
    dynamic: (name, message) => ({
        run: (message, ix, f) => {
            const guildId = f.guildOf(message);
            const record = live.get(guildId)?.get(name);
            if (!record) return f.whisper(message, f.t(message)('unknown_command'));
            const t = f.t(message);
            if (record.audience === 'admins' && !hasAdministrator(message)) return f.whisper(message, t('no_permission'));
            if (record.audience === 'verified' && message.meta.interaction.pending === true) return f.whisper(message, t('unverified'));
            return record.reply;
        }
    }),

    setup(f) {
        commands = f.ctx.services.get('commands');
        syncAll = guildId => { sync(f, guildId).catch(error => f.ctx.log(`[${ID}] 同步指令註冊失敗(${guildId}):${error?.stack ?? error}`, 'error')); };
        // 重新啟動後:把各伺服器啟用中的指令重新註冊
        for (const guildId of knownGuilds(f.store)) syncAll(guildId);
    }
});
