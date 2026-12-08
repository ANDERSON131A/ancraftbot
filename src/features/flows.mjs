// flows.mjs — 節點流程:指令觸發 → 文字條件(包含/完全相符/開頭是)→ 回覆。
// 成員以 /flow run 執行啟用中的流程;流程本身在主控台的編輯器裡用拖曳的方式編輯(節點的驗證與執行在 flows/engine.mjs,
// 同一份邏輯也給瀏覽器裡的編輯器使用)。流程是記錄:草稿 →(發布)啟用中 ↔ 已停用

import { defineFeature } from '../shared/feature.mjs';
import { fail } from '../shared/errors.mjs';
import { LIMITS, checkFlow, draftFlow, runFlow } from './flows/engine.mjs';

const STATUS = { draft: '草稿', on: '啟用中', off: '已停用' };
const enabledIn = (f, guildId) => f.records.list(guildId).filter(record => record.status === STATUS.on);
const checked = input => {
    const result = checkFlow(input);
    if (!result.ok) throw fail('VALIDATION', result.problems.join(';'));
    return result.flow;
};

export default defineFeature({
    id: 'flows',
    title: '節點流程',
    group: '正式功能',
    description: '成員輸入一段文字,流程依條件回覆對應的內容。在編輯器裡拖曳節點、拉線連接。',

    strings: {
        'zh-TW': { flow_not_found: '找不到這個流程(可能已經停用)。' },
        en: { flow_not_found: 'That flow could not be found (it may be disabled).' },
        ja: { flow_not_found: 'そのフローは見つかりません(無効になっている可能性があります)。' }
    },

    records: {
        name: '流程',
        description: '啟用中的流程可以由成員以 /flow run 執行。節點在「編輯器」頁籤裡編輯。',
        initial: STATUS.draft,
        statuses: [STATUS.draft, STATUS.on, STATUS.off],
        transitions: [
            { from: STATUS.draft, to: STATUS.on, label: '發布' },
            { from: STATUS.on, to: STATUS.off, label: '停用' },
            { from: STATUS.off, to: STATUS.on, label: '重新發布' },
            { from: STATUS.on, to: STATUS.draft, label: '收回' }
        ],
        title: record => record.title || record.name || '流程',
        fields: [
            { key: 'name', label: '名稱', type: 'text', required: true, max: LIMITS.nameMax, hint: '執行時用的識別名稱:小寫英數、底線、連字號,或中文' },
            { key: 'title', label: '標題', type: 'text', max: LIMITS.titleMax, hint: '成員在自動完成裡看到的名稱' },
            { key: 'description', label: '說明', type: 'textarea', max: LIMITS.descriptionMax }
        ],
        // 這張表單只改名稱、標題、說明;節點由編輯器送出。新建的流程從「觸發 → 回覆」開始
        validate(record, { others }) {
            const name = String(record.name ?? '').trim();
            if (others.some(other => other.name === name)) throw fail('VALIDATION', `已經有一個叫「${name}」的流程`);
            const source = Array.isArray(record.nodes) && record.nodes.length > 0 ? record : draftFlow(name);
            return checked({ ...source, name, title: String(record.title ?? '').trim(), description: String(record.description ?? '').trim() });
        },
        onTransition(record, { to, others }) {
            if (to === STATUS.on && others.filter(other => other.status === STATUS.on).length >= LIMITS.perGuild) {
                throw fail('VALIDATION', `每個伺服器最多 ${LIMITS.perGuild} 個啟用中的流程`);
            }
            return record;
        }
    },

    commands: [{
        name: 'flow',
        description: '節點流程',
        subs: {
            run: {
                description: '執行一個流程',
                visibility: 'public',
                options: [
                    { name: 'name', description: '流程名稱', required: true, autocomplete: true, complete: async (message, ix, f) => {
                        const typed = String(ix.args.name ?? '').toLowerCase();
                        return enabledIn(f, f.guildOf(message))
                            .filter(record => record.name.includes(typed) || (record.title ?? '').toLowerCase().includes(typed))
                            .slice(0, 25).map(record => ({ value: record.name, label: record.title || record.name }));
                    } },
                    { name: 'input', description: '要比對的文字', required: true, maxLength: LIMITS.inputMax }
                ],
                run: (message, ix, f) => {
                    const flow = enabledIn(f, f.guildOf(message)).find(record => record.name === ix.args.name);
                    // 找不到時不用共用的「找不到這筆資料」:成員需要知道可能是流程停用了
                    if (!flow) return f.whisper(message, f.t(message)('flow_not_found'));
                    return runFlow(flow, String(ix.args.input ?? '')).reply;
                }
            }
        }
    }],

    actions: {
        preview: {
            label: '預覽(不送出)',
            fields: [
                { key: 'name', label: '流程名稱', type: 'text', required: true, max: LIMITS.nameMax },
                { key: 'input', label: '輸入文字', type: 'text', required: true, max: LIMITS.inputMax }
            ],
            run: (env, values, f) => {
                const flow = f.records.list(env.guildId).find(record => record.name === String(values.name ?? '').trim());
                if (!flow) throw fail('NOT_FOUND', '找不到這個流程');
                const { reply, path } = runFlow(flow, String(values.input ?? ''));
                return { message: reply ? `回覆:${reply}` : '這個流程走不到任何回覆節點', reply, path };
            }
        }
    },

    stats: (f, { guildId }) => {
        const list = f.records.list(guildId);
        const count = status => list.filter(record => record.status === status).length;
        return [{ label: '啟用中', value: count(STATUS.on) }, { label: '草稿', value: count(STATUS.draft) }, { label: '已停用', value: count(STATUS.off) }];
    },

    custom: { script: '/features/flows/editor.js', tab: '編輯器' }
});
