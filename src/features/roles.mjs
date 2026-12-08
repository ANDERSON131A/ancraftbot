// roles.mjs — 身分組面板:發布一則帶「身分組選單」的訊息,成員自己選、自己加減身分組。
// 可複選(限選一個)兩種模式;停用面板時選單變灰(成員看得到、點不了)。
// 發布 = publish(取得訊息 id);之後的停用 / 重新發布 = edit 同一則訊息。
// 成員選了之後:下拉的 select 活動 → 比對面板上的身分組與成員目前的身分組(meta.component.memberRoles)
// → roles.set 加減。選單的 customId 帶著記錄 id(roles:pick:<id>),多個面板互不干擾。

import { defineFeature, PLATFORM } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';

const STATUS = { draft: '草稿', published: '已發布', off: '已停用' };
const LIMITS = Object.freeze({ name: 32, title: 100, text: 1500, roles: 25, perGuild: 20, placeholder: 150 });
const SNOWFLAKE = /^[0-9]{1,20}$/;
const clip = (text, max) => [...String(text ?? '')].slice(0, max).join('');
const MODES = Object.freeze([
    Object.freeze({ value: 'multiple', label: '可複選' }),
    Object.freeze({ value: 'single', label: '限選一個' })
]);
const idList = (value, label) => {
    if (!Array.isArray(value)) throw fail('VALIDATION', `${label}必須是身分組清單`);
    const ids = [...new Set(value.map(String))];
    if (ids.some(id => !SNOWFLAKE.test(id))) throw fail('VALIDATION', `${label}必須是 id`);
    return ids;
};

// 面板的訊息組成:標題 + 說明 + 身分組選單。disabled = 停用面板(選單變灰)
export function panelPayload(record, { disabled = false } = {}) {
    const head = `**${clip(record.title || record.name, LIMITS.title)}**`;
    const text = String(record.text ?? '').trim();
    return {
        content: clip(text.length > 0 ? `${head}\n${text}` : head, LIMITS.content),
        components: [{
            select: {
                type: 'roles',
                customId: `roles:pick:${record.id}`,
                placeholder: clip('選擇身分組', LIMITS.placeholder),
                min: 0,
                max: record.mode === 'single' ? 1 : LIMITS.roles,
                ...(disabled ? { disabled: true } : {})
            }
        }]
    };
}

// 成員選完之後的加減清單:面板上的身分組減去(或加上)成員現在的。
// 純函式:desired = 這次選的(限面板上的);add = 想要而沒有的;remove = 面板上有而不再要的
export function changesFor(record, values, memberRoles) {
    const panel = (record.roles ?? []).map(String);
    const mine = (memberRoles ?? []).map(String);
    const desired = [...new Set((values ?? []).map(String))].filter(id => panel.includes(id));
    const add = desired.filter(id => !mine.includes(id));
    const remove = panel.filter(id => mine.includes(id) && !desired.includes(id));
    return { add, remove };
}

// 發布或更新面板;取得訊息 id 之後記回記錄。記錄還沒存檔時(doc 為 null)跳過回寫
function sendPanel(f, guildId, record, { disabled = false } = {}) {
    const origin = { platform: PLATFORM, channelId: String(record.channel) };
    const payload = panelPayload(record, { disabled });
    if (record.messageId != null && SNOWFLAKE.test(String(record.messageId))) {
        f.act(origin, { activity: 'edit', target: String(record.messageId), content: payload.content, meta: { components: payload.components } });
        return null;
    }
    f.act(origin, {
        activity: 'publish', content: payload.content, meta: { components: payload.components },
        onDone: async result => {
            if (!result?.messageId) return;
            try { await f.records.save(guildId, { id: record.id, messageId: String(result.messageId) }); }
            catch (error) { f.ctx.log(`[roles] 面板訊息 id 記不下:${error?.stack ?? error}`, 'error'); }
        }
    });
    return 'publish';
}

let helper = null;      // onTransition 沒有 f:模組層的輔助物件(與 tickets 同一招)

export default defineFeature({
    id: 'roles',
    title: '身分組面板',
    group: '社群管理',
    description: '發布帶身分組選單的訊息,成員自己挑選身分組;可複選或限選一個,停用時選單變灰。',

    records: {
        name: '身分組面板',
        description: '一個面板 = 一則訊息 + 一個身分組選單。發布之後成員在 Discord 自己選;這裡改內容、停用、重新發布都會更新同一則訊息。',
        statuses: [STATUS.draft, STATUS.published, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.published, label: '發布' },
            { from: STATUS.published, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.published, label: '重新發布' }
        ],
        title: record => record.name,
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.name },
            { key: 'title', label: '面板標題', type: 'text', max: LIMITS.title, hint: '顯示在訊息第一行;留空 = 用名稱' },
            { key: 'text', label: '說明', type: 'textarea', max: LIMITS.text, hint: '標題下方的說明文字;留空 = 不寫' },
            { key: 'channel', label: '發布頻道', type: 'channel', hint: '發布時必須指定' },
            { key: 'mode', label: '選擇方式', type: 'select', required: true, choices: MODES },
            { key: 'roles', label: '面板上的身分組', type: 'roles', required: true, hint: `1–${LIMITS.roles} 個` }
        ],
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (name.length === 0 || name.length > LIMITS.name) throw fail('VALIDATION', `名稱必須是 1–${LIMITS.name} 字`);
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有「${name}」這個面板了`);
            const title = String(record.title ?? '').trim();
            if (title.length > LIMITS.title) throw fail('VALIDATION', `面板標題最多 ${LIMITS.title} 字`);
            const text = String(record.text ?? '').trim();
            if (text.length > LIMITS.text) throw fail('VALIDATION', `說明最多 ${LIMITS.text} 字`);
            if (!MODES.some(mode => mode.value === record.mode)) throw fail('VALIDATION', '選擇方式必須是「可複選」或「限選一個」');
            const roles = idList(record.roles ?? [], '面板上的身分組');
            if (roles.length === 0 || roles.length > LIMITS.roles) throw fail('VALIDATION', `面板上的身分組必須是 1–${LIMITS.roles} 個`);
            if (others.length + 1 > LIMITS.perGuild) throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 個面板`);
            return {
                name, title, text, mode: record.mode, roles,
                channel: record.channel == null || String(record.channel).length === 0 ? null : String(record.channel),
                messageId: record.messageId == null ? null : String(record.messageId)
            };
        },
        async onTransition(record, { from, to, guildId }) {
            if (to === STATUS.published) {
                if (record.channel == null) throw fail('VALIDATION', '發布之前要先指定發布頻道');
                try { sendPanel(helper, guildId, record); }
                catch (error) { helper.ctx.log(`[roles] 面板發布失敗(${record.name}):${error?.stack ?? error}`, 'error'); }
            } else if (from === STATUS.published && record.messageId != null) {
                // 停用:同一則訊息的選單變灰(訊息還在,成員看得到面板但不能選)
                try { sendPanel(helper, guildId, record, { disabled: true }); }
                catch (error) { helper.ctx.log(`[roles] 面板停用失敗(${record.name}):${error?.stack ?? error}`, 'error'); }
            }
            return record;
        }
    },

    strings: {
        'zh-TW': {
            panel_off: '這個面板已停用:身分組要請管理員手動調整。',
            not_found: '找不到這個面板(可能已被移除)。',
            no_change: '你的身分組已經是這樣了,沒有需要調整的。',
            add_part: '已加入:{清單}',
            remove_part: '已移除:{清單}'
        },
        en: {
            panel_off: 'This panel is disabled: ask an administrator to adjust roles for you.',
            not_found: 'That panel could not be found (it may have been removed).',
            no_change: 'Your roles already look like that — nothing to change.',
            add_part: 'Added: {清單}',
            remove_part: 'Removed: {清單}'
        },
        ja: {
            panel_off: 'このパネルは無効です:ロールの調整は管理者に依頼してください。',
            not_found: 'そのパネルは見つかりません(削除された可能性があります)。',
            no_change: 'ロールはすでにそのとおりです。変更の必要はありません。',
            add_part: '追加:{清單}',
            remove_part: '解除:{清單}'
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const published = list.filter(record => record.status === STATUS.published);
        return [
            { label: '已發布 / 全部', value: `${published.length} / ${list.length}` },
            { label: '面板上的身分組合計', value: published.reduce((sum, record) => sum + (record.roles?.length ?? 0), 0) },
            { label: '可複選的面板', value: published.filter(record => record.mode === 'multiple').length }
        ];
    },

    setup(f) {
        helper = f;
        // 成員在面板上選身分組:select 活動 → 比對 → roles.set,並對互動回一句結果
        f.endpoint({
            deliver: (channelId, topicId, entries) => Promise.all(entries.map(async entry => {
                const hit = f.component(entry);
                if (hit?.name !== 'pick') return;
                const guildId = entry.meta?.guildId == null ? null : String(entry.meta.guildId);
                const t = f.t(guildId ?? null);
                const respond = text => f.act(entry, { activity: 'respond', target: hit.interactionId, meta: { text } });
                try {
                    const record = helper.records.get(guildId, hit.args[0]);
                    if (!record) return respond(t('not_found'));
                    if (record.status !== STATUS.published) return respond(t('panel_off'));
                    const { add, remove } = changesFor(record, hit.values, entry.meta?.component?.memberRoles ?? []);
                    if (add.length === 0 && remove.length === 0) return respond(t('no_change'));
                    f.act(entry, {
                        activity: 'roles.set', target: String(entry.authorId ?? ''),
                        meta: { add, remove, reason: `roles:${record.name}` }
                    });
                    await helper.event(guildId, {
                        kind: 'roles.pick', title: `身分組面板:${record.name}`, actorId: entry.authorId,
                        detail: `加入:${add.map(id => `<@&${id}>`).join('、') || '—'} · 移除:${remove.map(id => `<@&${id}>`).join('、') || '—'}`
                    });
                    const parts = [];
                    if (add.length > 0) parts.push(t('add_part', { 清單: add.map(id => `<@&${id}>`).join('、') }));
                    if (remove.length > 0) parts.push(t('remove_part', { 清單: remove.map(id => `<@&${id}>`).join('、') }));
                    respond(parts.join('、'));
                } catch (error) {
                    helper.ctx.log(`[roles] 選單處理失敗(${hit.customId}):${error?.stack ?? error}`, 'error');
                    respond(t('not_found'));
                }
            }))
        });
    }
});
