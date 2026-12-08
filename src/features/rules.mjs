// rules.mjs — 伺服器規則:每個伺服器一份(最多 1900 字)。
// /rules 公開查看;/rules set(管理員)跳出表單編輯,送出後存成新的一版。主控台的設定頁籤編輯同一份內容。
// 規則裡的 mention(@everyone、@身分組)不會真的通知任何人:機器人送出的訊息一律不 mention

import { defineFeature } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';

const MAX = 1900;                  // 低於平台的單則上限 2000 字,留給標題與換行

export default defineFeature({
    id: 'rules',
    title: '伺服器規則',
    group: '正式功能',
    description: '伺服器規則:每個伺服器一份,成員以 /rules 公開查看。',

    defaults: { text: '' },
    validateSettings(next) {
        if (typeof next.text !== 'string') throw fail('VALIDATION', '規則必須是文字');
        if (next.text.length > MAX) throw fail('VALIDATION', `規則最多 ${MAX} 字(目前 ${next.text.length} 字)`);
        return { text: next.text };
    },
    settingsFields: [
        { key: 'text', label: '規則內容', type: 'textarea', max: MAX, hint: `成員使用 /rules 時看到的內容,最多 ${MAX} 字;可以用 Discord 的 markdown(粗體、清單、表情)` }
    ],
    stats: (f, { guildId }) => {
        const { text, version } = f.settings(guildId);
        return [{ label: '字數', value: text.length }, { label: '版本', value: version ?? 0 }];
    },

    strings: {
        'zh-TW': { empty: '這個伺服器還沒有建立規則。', saved: '規則已更新(第 {版本} 版)。', cleared: '規則已清空(第 {版本} 版)。' },
        en: { empty: 'This server has no rules yet.', saved: 'Rules updated (version {版本}).', cleared: 'Rules cleared (version {版本}).' },
        ja: { empty: 'このサーバーのルールはまだ作成されていません。', saved: 'ルールを更新しました(第 {版本} 版)。', cleared: 'ルールを消去しました(第 {版本} 版)。' }
    },

    commands: [{
        name: 'rules',
        description: '查看伺服器規則',
        visibility: 'public',
        run: (message, ix, f) => {
            const text = f.settings(f.guildOf(message)).text.trim();
            // 還沒有規則時,「沒有內容」只有執行者看得到(指令本身是公開的,但空內容不必讓大家都看到)
            return text || f.whisper(message, f.t(message)('empty'));
        },
        subs: {
            set: {
                description: '編輯伺服器規則(管理員)',
                admin: true,
                run: (message, ix, f) => f.act(message, {
                    activity: 'modal', target: ix.id,
                    meta: {
                        title: '伺服器規則', customId: f.customId('edit'),
                        fields: [{ customId: 'text', label: '規則內容', style: 'paragraph', required: true, maxLength: MAX, value: f.settings(f.guildOf(message)).text }]
                    }
                })
            }
        }
    }],
    modals: {
        // admin:直接送出表單的互動也要有管理權限(不只是跳出表單的那個指令)
        'rules:edit': {
            admin: true,
            run: async (message, ix, f) => {
                const guildId = f.guildOf(message);
                const before = f.settings(guildId).text;
                const { doc } = await f.updateSettings(guildId, { text: String(ix.fields.text ?? '').trim() });
                await f.event(guildId, {
                    kind: 'rules.updated', actorId: message.author.id,
                    title: doc.text ? `規則已更新(第 ${doc.version} 版)` : `規則已清空(第 ${doc.version} 版)`,
                    detail: `${before.length} 字 → ${doc.text.length} 字`
                });
                return f.t(message)(doc.text ? 'saved' : 'cleared', { 版本: doc.version });
            }
        }
    }
});
