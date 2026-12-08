// schedule.mjs — 排程公告:到點自動發布(單次、每天、每週),「一天」依伺服器設定的時區。
// 記錄:草稿 →(排程)已排程 →(到點)已發布,或(取消)已取消;已發布/已取消都能回到草稿再改。
// 計時器只在記憶體(schedule 服務),啟動時從記錄重新排程;離線超過 24 小時才過點的單次公告略過
// (標成已取消並記事件),還沒過點的照常發。立即發布是主控台的動作(草稿或已排程都行)。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';
import { isWhen, nextAt } from './schedule/next.mjs';

const STATUS = { draft: '草稿', scheduled: '已排程', posted: '已發布', cancelled: '已取消' };
const LIMITS = Object.freeze({ name: 32, text: 2000, perGuild: 50, offlineGrace: 24 * 60 * 60 * 1000 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const REPEATS = Object.freeze([
    Object.freeze({ value: 'once', label: '單次' }),
    Object.freeze({ value: 'daily', label: '每天' }),
    Object.freeze({ value: 'weekly', label: '每週' })
]);
const WEEKDAYS = Object.freeze([
    Object.freeze({ value: '0', label: '週日' }), Object.freeze({ value: '1', label: '週一' }), Object.freeze({ value: '2', label: '週二' }),
    Object.freeze({ value: '3', label: '週三' }), Object.freeze({ value: '4', label: '週四' }), Object.freeze({ value: '5', label: '週五' }),
    Object.freeze({ value: '6', label: '週六' })
]);
const WEEKDAY_LABEL = Object.fromEntries(WEEKDAYS.map(day => [day.value, day.label]));
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');

let helper = null;      // onTransition 沒有 f:模組層的輔助物件

// 依記錄算下一次發布的瞬間。重複的公告以「設定的時間」當第一個牆面時間,往後找未來的
const upcoming = (f, guildId, record, now = Date.now()) => nextAt({
    when: record.when, repeat: record.repeat, weekday: record.weekday, timezone: f.settingsOf(guildId).timezone
}, now);

// 排程計時器:到點發布;單次發完就轉「已發布」,重複的算下一次再排
function schedulePost(f, guildId, record, at) {
    const key = `post:${record.id}`;
    f.cancel(key);
    f.at(at, key, async () => {
        try {
            const current = f.records.get(guildId, record.id);
            if (!current || current.status !== STATUS.scheduled) return;
            f.act({ platform: PLATFORM, channelId: String(current.channel) }, { activity: 'publish', content: current.text });
            await f.event(guildId, { kind: 'schedule.post', title: `公告已發布:${current.name}`, targetId: current.id });
            if (current.repeat === 'once') {
                await f.records.transition(guildId, current.id, STATUS.posted);
                return;
            }
            const next = upcoming(f, guildId, current);
            if (next != null) {
                await f.records.save(guildId, { id: current.id, nextAt: next });
                schedulePost(f, guildId, { ...current, nextAt: next }, next);
            }
        } catch (error) { f.ctx.log(`[schedule] 公告發布失敗(${record.name}):${error?.stack ?? error}`, 'error'); }
    });
}

// 啟動時重排:已排程的公告,沒過點的照常;過點的單次公告在 24 小時內補發,超過就略過(記成已取消)
async function rescheduleAll(f) {
    const now = Date.now();
    const guilds = f.store.collections()
        .map(collection => /^guilds\/([0-9]{1,20})(?:\/|$)/.exec(collection)?.[1]).filter(Boolean);
    for (const guildId of [...new Set(guilds)]) {
        for (const record of f.records.list(guildId)) {
            if (record.status !== STATUS.scheduled) continue;
            try {
                const at = Number(record.nextAt) || upcoming(f, guildId, record, now);
                if (at == null) {
                    await f.records.transition(guildId, record.id, STATUS.cancelled);
                    await f.event(guildId, { kind: 'schedule.skip', title: `單次公告略過(排定的時間已過太久):${record.name}`, targetId: record.id });
                    continue;
                }
                if (at <= now && record.repeat === 'once') {
                    if (now - at <= LIMITS.offlineGrace) schedulePost(f, guildId, record, now);
                    else {
                        await f.records.transition(guildId, record.id, STATUS.cancelled);
                        await f.event(guildId, { kind: 'schedule.skip', title: `單次公告略過(離線超過 24 小時):${record.name}`, targetId: record.id });
                    }
                    continue;
                }
                schedulePost(f, guildId, record, at);
            } catch (error) { f.ctx.log(`[schedule] 重新排程失敗(${record.name}):${error?.stack ?? error}`, 'error'); }
        }
    }
}

export default defineFeature({
    id: 'schedule',
    title: '排程公告',
    group: '活動與互動',
    description: '到點自動發布的公告:單次、每天或每週,依伺服器設定的時區;離線時過點太久的單次公告會略過。',

    records: {
        name: '公告',
        description: '一則公告 = 發到哪個頻道、說什麼、什麼時候發。排定之後到點自動發;主控台也能立即發布。',
        statuses: [STATUS.draft, STATUS.scheduled, STATUS.posted, STATUS.cancelled],
        transitions: [
            { from: STATUS.draft, to: STATUS.scheduled, label: '排程' },
            { from: STATUS.scheduled, to: STATUS.posted, label: '立即發布' },
            { from: STATUS.draft, to: STATUS.posted, label: '立即發布' },
            { from: STATUS.scheduled, to: STATUS.cancelled, label: '取消' },
            { from: STATUS.cancelled, to: STATUS.draft, label: '恢復草稿' },
            { from: STATUS.posted, to: STATUS.draft, label: '複用草稿' }
        ],
        title: record => record.name,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.name },
            { key: 'channel', label: '發布頻道', type: 'channel', hint: '排程與立即發布都必須指定' },
            { key: 'text', label: '公告內容', type: 'textarea', required: true, max: LIMITS.text },
            { key: 'when', label: '發布時間', type: 'datetime', hint: '伺服器的時區(伺服器設定 → 時區);每天/每週以這個幾點幾分為準' },
            { key: 'repeat', label: '重複', type: 'select', required: true, choices: REPEATS },
            { key: 'weekday', label: '星期(每週)', type: 'select', choices: WEEKDAYS, hint: '只有「每週」用得到' }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `名稱必須是 1–${LIMITS.name} 字`);
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有「${name}」這則公告了`);
            const text = String(record.text ?? '').trim();
            if (text.length === 0) throw fail('VALIDATION', '公告內容不能空白');
            if (text.length > LIMITS.text) throw fail('VALIDATION', `公告內容最多 ${LIMITS.text} 字`);
            if (!REPEATS.some(item => item.value === record.repeat)) throw fail('VALIDATION', '重複必須是單次、每天或每週');
            if (record.repeat === 'weekly' && !WEEKDAYS.some(day => day.value === String(record.weekday))) throw fail('VALIDATION', '每週的公告要指定星期');
            if (record.when != null && !isWhen(record.when)) throw fail('VALIDATION', '發布時間不合法(YYYY-MM-DDTHH:mm,要是真的存在的時間)');
            const channel = record.channel == null || String(record.channel).length === 0 ? null : String(record.channel);
            if (channel != null && !SNOWFLAKE.test(channel)) throw fail('VALIDATION', '發布頻道必須是 id');
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 則公告`);
            return {
                name, text, when: record.when == null ? null : String(record.when),
                repeat: record.repeat, weekday: record.repeat === 'weekly' ? String(record.weekday) : null, channel,
                nextAt: record.nextAt == null ? null : Number(record.nextAt)
            };
        },
        async onTransition(record, { from, to, guildId }) {
            const key = `post:${record.id}`;
            if (to === STATUS.scheduled) {
                if (record.channel == null) throw fail('VALIDATION', '排程之前要先指定發布頻道');
                if (record.when == null) throw fail('VALIDATION', '排程之前要先指定發布時間');
                const at = upcoming(helper, guildId, record);
                if (at == null) throw fail('VALIDATION', '排定的時間已經過去了(單次公告)');
                // 排計時器、把下一次的瞬間寫在回傳值裡(轉移自己的寫入會帶上它)。
                // 這裡不能再 await 同集合的 store 寫入:外層的 update 正佇著這個集合的序列鏈,等它就是等自己
                schedulePost(helper, guildId, { ...record, nextAt: at }, at);
                return { ...record, nextAt: at };
            }
            // 離開已排程(取消、立即發布、回到草稿):計時器收掉
            if (from === STATUS.scheduled) helper.cancel(key);
            return record;
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const scheduled = list.filter(record => record.status === STATUS.scheduled);
        const next = scheduled.filter(record => record.nextAt != null).sort((a, b) => a.nextAt - b.nextAt)[0];
        const timezone = f.settingsOf(guildId).timezone;
        return [
            { label: '已排程 / 全部', value: `${scheduled.length} / ${list.length}` },
            { label: '重複的公告', value: scheduled.filter(record => record.repeat !== 'once').length },
            { label: '下一則', value: next == null ? '—' : `${next.name}(${new Date(next.nextAt).toLocaleString('zh-TW', { timeZone: timezone })})` }
        ];
    },

    actions: {
        post: {
            label: '立即發布', confirm: '會把這則公告發到指定的頻道(已排程的公告就此發布;草稿發完仍是草稿)。',
            fields: [{ key: 'name', label: '公告名稱', type: 'text', required: true }],
            run: async (env, values, f) => {
                const name = String(values.name ?? '').trim();
                const record = f.records.list(env.guildId).find(item => item.name === name);
                if (!record) throw fail('VALIDATION', `沒有「${name}」這則公告`);
                if (record.channel == null) throw fail('VALIDATION', '這則公告還沒指定發布頻道');
                f.act({ platform: PLATFORM, channelId: String(record.channel) }, { activity: 'publish', content: record.text });
                await f.event(env.guildId, { kind: 'schedule.post', title: `公告已發布(立即):${record.name}`, targetId: record.id });
                if (record.status === STATUS.scheduled) await f.records.transition(env.guildId, record.id, STATUS.posted);
                return { message: `已把「${record.name}」發到 <#${record.channel}>。` };
            }
        }
    },

    setup(f) {
        helper = f;
        // 啟動:從記錄重新排程(計時器只在記憶體)
        void rescheduleAll(f).catch(error => f.ctx.log(`[schedule] 啟動重排失敗:${error?.stack ?? error}`, 'error'));
    }
});
