// actions.mjs — 動作表:插件以活動事件請求的平台動作,在這裡驗證並交給 client 執行
// 內核不認識「刪除」「發訊息」「給身分組」:插件以 ctx.emitActivity 表達「讓平台做一件事」,
// 活動帶上該平台的 origin,平台端點認領後交給這張表。動詞的意義由平台賦予。
//
// 每個動作:先驗證參數(一定被平台拒絕的內容在這裡擋下,錯誤回到插件)、再執行。
// 回報:需要結果的動作(例如 publish 回報訊息 id)與一切失敗,以 action.done / action.failed 活動回報 ——
//   target = 請求活動的 id、meta = { verb, result | error },插件據此接續後面的步驟。
//   result 依動詞而異:publish → { messageId }
// 安全規則:
//   活動登記的頻道(origin.channelId)必須就是派發所在的頻道 —— 對不上表示這則活動是被搬運過的,不執行
//   dry run 一律只印不送(對平台零寫入);不產生回報(彩排不是結果)
//   mention 預設全關;只有明確要求時才 mention 使用者
// 表上的動詞以外的活動一律略過、不留紀錄:插件也會以活動在話題裡留紀錄,那不是給平台執行的
// 本模組不碰平台函式庫:執行經 client 的能力方法

import { fail } from '../../shared/errors.mjs';
import { LIMITS } from './limits.mjs';

export const ACTIONS = Object.freeze(['purge', 'delete', 'publish', 'edit', 'respond', 'modal', 'roles.set', 'timeout', 'thread.open', 'thread.edit', 'voice.open', 'voice.move', 'voice.edit', 'voice.close', 'voice.connect', 'voice.play', 'voice.leave']);

// 執行後回報結果的動作(其餘成功的動作不回報:沒有插件等著接的結果)。
// publish → { messageId };thread.open → { channelId };voice.open → { channelId }(新語音房的頻道 id);
// voice.connect → { channelId }(機器人實際所在的語音頻道)
export const REPORTS = Object.freeze(new Set(['publish', 'thread.open', 'voice.open', 'voice.connect']));

const SNOWFLAKE = /^[0-9]{1,20}$/;
const STYLES = new Set(['primary', 'secondary', 'success', 'danger', 'link']);
const SELECT_TYPES = new Set(['text', 'roles', 'users', 'channels', 'mentionable']);
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, min, max, label) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw fail('VALIDATION', `${label}必須是 ${min}–${max} 的整數`);
    return value;
};
const idList = (value, label) => {
    if (!Array.isArray(value) || value.some(id => !SNOWFLAKE.test(String(id)))) throw fail('VALIDATION', `${label}必須是 id 陣列`);
    return [...new Set(value.map(String))];
};

// 帶文字的動作(publish / edit / respond):文字在 meta.text,或活動本身的 content。
// 沒有給文字時,內核會把內容補成「動詞 對象」—— 那不是文字,視為缺少
function textOf(entry, verb) {
    if (typeof entry.meta?.text === 'string') return entry.meta.text;
    const placeholder = entry.target == null ? verb : `${verb} ${entry.target}`;
    return entry.content === placeholder ? null : String(entry.content ?? '');
}

function validateEmbed(embed) {
    if (embed == null) return null;
    if (!isObject(embed)) throw fail('VALIDATION', '內嵌必須是物件');
    const total = (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.footer?.length ?? 0);
    if ((embed.title?.length ?? 0) > LIMITS.embedTitle) throw fail('VALIDATION', `內嵌標題超過 ${LIMITS.embedTitle} 字`);
    if ((embed.description?.length ?? 0) > LIMITS.embedDescription) throw fail('VALIDATION', `內嵌說明超過 ${LIMITS.embedDescription} 字`);
    const fields = embed.fields ?? [];
    if (!Array.isArray(fields) || fields.length > LIMITS.embedFields) throw fail('VALIDATION', `內嵌欄位最多 ${LIMITS.embedFields} 個`);
    let size = total;
    for (const field of fields) {
        if (!isObject(field) || typeof field.name !== 'string' || typeof field.value !== 'string') throw fail('VALIDATION', '內嵌欄位需要 name 與 value');
        if (field.name.length > LIMITS.embedFieldName || field.value.length > LIMITS.embedFieldValue) throw fail('VALIDATION', '內嵌欄位超過長度上限');
        size += field.name.length + field.value.length;
    }
    if (size > LIMITS.embedTotal) throw fail('VALIDATION', `內嵌合計超過 ${LIMITS.embedTotal} 字`);
    return embed;
}

function validateComponents(components) {
    if (components == null) return [];
    if (!Array.isArray(components) || components.length === 0 || components.length > LIMITS.rows) {
        throw fail('VALIDATION', `元件必須是 1–${LIMITS.rows} 列`);
    }
    const button = spec => {
        if (!isObject(spec)) throw fail('VALIDATION', '按鈕必須是物件');
        const style = spec.style ?? 'secondary';
        if (!STYLES.has(style)) throw fail('VALIDATION', `按鈕樣式不合法(${style})`);
        if (style === 'link') { if (typeof spec.url !== 'string') throw fail('VALIDATION', '連結按鈕需要 url'); }
        else if (typeof spec.customId !== 'string' || spec.customId.length === 0 || spec.customId.length > LIMITS.customId) {
            throw fail('VALIDATION', '按鈕需要 1–100 字的 customId');
        }
        if ((spec.label?.length ?? 0) > LIMITS.buttonLabel) throw fail('VALIDATION', `按鈕名稱超過 ${LIMITS.buttonLabel} 字`);
        return spec;
    };
    for (const row of components) {
        if (!isObject(row)) throw fail('VALIDATION', '元件列必須是物件');
        if (Array.isArray(row.buttons)) {
            if (row.buttons.length === 0 || row.buttons.length > LIMITS.buttonsPerRow) throw fail('VALIDATION', `每列 1–${LIMITS.buttonsPerRow} 個按鈕`);
            row.buttons.forEach(button);
            continue;
        }
        const select = row.select;
        if (!isObject(select) || typeof select.customId !== 'string' || select.customId.length === 0 || select.customId.length > LIMITS.customId) {
            throw fail('VALIDATION', '下拉選單需要 1–100 字的 customId');
        }
        // 實體型的選單(身分組、成員、頻道)由平台列出選項;text 型才要自帶選項
        const type = select.type ?? 'text';
        if (!SELECT_TYPES.has(type)) throw fail('VALIDATION', `下拉選單的型別不合法(${type})`);
        if ((select.placeholder?.length ?? 0) > 150) throw fail('VALIDATION', '下拉選單的提示最多 150 字');
        if (select.min != null) bounded(select.min, 0, LIMITS.selectOptions, '下拉選單的 min');
        if (select.max != null) bounded(select.max, 1, LIMITS.selectOptions, '下拉選單的 max');
        if (type !== 'text') continue;
        const options = select.options ?? [];
        if (!Array.isArray(options) || options.length === 0 || options.length > LIMITS.selectOptions) throw fail('VALIDATION', `下拉選單需要 1–${LIMITS.selectOptions} 個選項`);
        for (const option of options) {
            if (!isObject(option) || typeof option.value !== 'string' || option.value.length === 0 || option.value.length > LIMITS.selectLabel
                || typeof option.label !== 'string' || option.label.length === 0 || option.label.length > LIMITS.selectLabel) {
                throw fail('VALIDATION', `選項需要 1–${LIMITS.selectLabel} 字的 value 與 label`);
            }
            if ((option.description?.length ?? 0) > LIMITS.selectLabel) throw fail('VALIDATION', '選項說明超過長度上限');
        }
    }
    return components;
}

// 訊息的組成:文字、內嵌、元件列、mention 對象。文字與內嵌至少要有一樣(只有元件的面板也算)
function messagePayload(entry, verb) {
    const meta = entry.meta ?? {};
    const text = textOf(entry, verb);
    const embed = validateEmbed(meta.embed);
    const components = validateComponents(meta.components);
    if (text === null && !embed && components.length === 0) throw fail('VALIDATION', `${verb}:缺少文字(meta.text 或 content)`);
    if ((text?.length ?? 0) > LIMITS.content) throw fail('VALIDATION', `${verb}:文字超過 ${LIMITS.content} 字`);
    const mentions = meta.mentions ?? [];
    if (!Array.isArray(mentions) || mentions.some(kind => kind !== 'users')) throw fail('VALIDATION', `${verb}:只能 mention 使用者`);
    return { content: text ?? '', embed, components, mentions };
}

function modalSpec(entry) {
    const meta = entry.meta ?? {};
    if (typeof meta.title !== 'string' || meta.title.trim().length === 0 || meta.title.length > LIMITS.modalTitle) throw fail('VALIDATION', `modal:標題必須是 1–${LIMITS.modalTitle} 字`);
    if (typeof meta.customId !== 'string' || meta.customId.length === 0 || meta.customId.length > LIMITS.customId) throw fail('VALIDATION', 'modal:customId 必須是 1–100 字');
    const fields = meta.fields ?? [];
    if (!Array.isArray(fields) || fields.length === 0 || fields.length > LIMITS.modalFields) throw fail('VALIDATION', `modal:欄位必須是 1–${LIMITS.modalFields} 個`);
    const seen = new Set();
    for (const field of fields) {
        if (!isObject(field) || typeof field.customId !== 'string' || !field.customId || field.customId.length > LIMITS.customId) throw fail('VALIDATION', 'modal:欄位需要 1–100 字的 customId');
        if (seen.has(field.customId)) throw fail('VALIDATION', `modal:欄位 customId 重複(${field.customId})`);
        seen.add(field.customId);
        if (typeof field.label !== 'string' || field.label.trim().length === 0 || field.label.length > LIMITS.modalTitle) throw fail('VALIDATION', `modal:欄位名稱必須是 1–${LIMITS.modalTitle} 字(${field.customId})`);
        if (field.style != null && field.style !== 'short' && field.style !== 'paragraph') throw fail('VALIDATION', `modal:欄位樣式只能是 short 或 paragraph(${field.customId})`);
        if (field.maxLength != null) bounded(field.maxLength, 1, LIMITS.inputLength, `${field.customId} 的 maxLength`);
        if ((field.placeholder?.length ?? 0) > 100) throw fail('VALIDATION', `modal:placeholder 最多 100 字(${field.customId})`);
        // value = 預先填入的內容(編輯既有資料):超過上限明確擋下,不默默截斷使用者的內容
        if (typeof field.value === 'string' && field.value.length > Math.min(field.maxLength ?? LIMITS.inputLength, LIMITS.inputLength)) {
            throw fail('VALIDATION', `modal:${field.customId} 的預填內容超過長度上限`);
        }
    }
    return { title: meta.title, customId: meta.customId, fields };
}

function roleChanges(entry) {
    const meta = entry.meta ?? {};
    const add = idList(meta.add ?? [], 'roles.set:add');
    const remove = idList(meta.remove ?? [], 'roles.set:remove');
    if (add.length === 0 && remove.length === 0) throw fail('VALIDATION', 'roles.set:需要 add 或 remove 至少一個身分組');
    if (add.some(id => remove.includes(id))) throw fail('VALIDATION', 'roles.set:同一個身分組不能同時加又減');
    if ((meta.reason?.length ?? 0) > 500) throw fail('VALIDATION', 'roles.set:reason 最多 500 字');
    return { add, remove, reason: typeof meta.reason === 'string' ? meta.reason : undefined };
}

// thread.open:在 meta.parent 之下開一個私人討論串。name 是討論串名稱、invite 是要加進來的身分組
// (負責處理的人,平台的 id 陣列)、text 是討論串的第一則訊息(可省略)
function threadSpec(entry) {
    const meta = entry.meta ?? {};
    if (!SNOWFLAKE.test(String(meta.parent ?? ''))) throw fail('VALIDATION', 'thread.open:meta.parent 必須是頻道 id');
    const text = meta.text == null ? null : String(meta.text);
    if (text != null && text.length > LIMITS.content) throw fail('VALIDATION', `thread.open:訊息超過 ${LIMITS.content} 字`);
    return { parent: String(meta.parent), name: threadName(meta.name, 'thread.open'), invite: idList(meta.invite ?? [], 'thread.open:invite'), text };
}

// thread.edit:target 是討論串的頻道 id;locked 上鎖或解鎖、name 改名
function threadEdit(entry) {
    const meta = entry.meta ?? {};
    if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'thread.edit:target 必須是討論串的頻道 id');
    if (meta.locked == null && meta.name == null) throw fail('VALIDATION', 'thread.edit:需要 locked 或 name');
    if (meta.locked != null && typeof meta.locked !== 'boolean') throw fail('VALIDATION', 'thread.edit:locked 必須是 true 或 false');
    return { locked: meta.locked ?? null, name: meta.name == null ? null : threadName(meta.name, 'thread.edit') };
}

// ── 語音房(臨時語音房功能)────────────────────────────────
// voice.open:開一個語音頻道;name 是房名、parent 是分類頻道 id(可省略)、userLimit 0 = 不限
const voiceName = (value, verb) => {
    const name = typeof value === 'string' ? value.trim() : '';
    if (name.length === 0 || name.length > LIMITS.voiceName) throw fail('VALIDATION', `${verb}:頻道名稱必須是 1–${LIMITS.voiceName} 字`);
    return name;
};
const userLimit = (value, verb) => {
    if (value == null) return 0;
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 0 || limit > LIMITS.userLimit) throw fail('VALIDATION', `${verb}:人數上限必須是 0–${LIMITS.userLimit} 的整數(0 = 不限)`);
    return limit;
};
const voiceOpenSpec = entry => {
    const meta = entry.meta ?? {};
    if (meta.parent != null && !SNOWFLAKE.test(String(meta.parent))) throw fail('VALIDATION', 'voice.open:meta.parent 必須是頻道 id');
    return { name: voiceName(meta.name, 'voice.open'), parent: meta.parent == null ? null : String(meta.parent), userLimit: userLimit(meta.userLimit, 'voice.open') };
};
// voice.move:target 是成員 id,meta.channel 是目的地的語音頻道 id
const voiceMoveSpec = entry => {
    if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'voice.move:target 必須是成員 id');
    if (!SNOWFLAKE.test(String(entry.meta?.channel ?? ''))) throw fail('VALIDATION', 'voice.move:meta.channel 必須是語音頻道 id');
    return { channel: String(entry.meta.channel) };
};
// voice.edit:target 是語音頻道 id;name 改名、userLimit 人數上限,至少一個
const voiceEditSpec = entry => {
    if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'voice.edit:target 必須是語音頻道 id');
    const name = entry.meta?.name == null ? null : voiceName(entry.meta.name, 'voice.edit');
    const limit = entry.meta?.userLimit == null ? null : userLimit(entry.meta.userLimit, 'voice.edit');
    if (name == null && limit == null) throw fail('VALIDATION', 'voice.edit:需要 name 或 userLimit');
    return { name, userLimit: limit };
};

const threadName = (value, verb) => {
    const name = typeof value === 'string' ? value.trim() : '';
    if (name.length === 0 || name.length > LIMITS.threadName) throw fail('VALIDATION', `${verb}:討論串名稱必須是 1–${LIMITS.threadName} 字`);
    return name;
};

// 動詞 → 參數的驗證(回傳執行時需要的參數)
const VALIDATORS = {
    purge: entry => ({ count: entry.meta?.count == null ? 0 : Math.min(parseInt(entry.meta.count, 10) || 0, LIMITS.bulkDelete) }),
    delete: entry => {
        if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'delete:target 必須是訊息 id');
        return {};
    },
    publish: entry => messagePayload(entry, 'publish'),
    edit: entry => {
        if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'edit:target 必須是訊息 id');
        return messagePayload(entry, 'edit');
    },
    // 文字可選擇要不要:只帶元件的面板也算(例:請成員挑身分組的選單)。預設只有執行者看得到
    respond: entry => {
        const text = textOf(entry, 'respond');
        const components = validateComponents(entry.meta?.components);
        if ((text === null || text.length === 0) && components.length === 0) throw fail('VALIDATION', 'respond:缺少文字');
        if ((text?.length ?? 0) > LIMITS.content) throw fail('VALIDATION', `respond:文字超過 ${LIMITS.content} 字`);
        return { content: text ?? '', ephemeral: entry.meta?.public !== true, components };
    },
    modal: entry => modalSpec(entry),
    'roles.set': entry => {
        if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'roles.set:target 必須是成員 id');
        return roleChanges(entry);
    },
    timeout: entry => {
        if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'timeout:target 必須是成員 id');
        const minutes = bounded(entry.meta?.minutes, 1, LIMITS.timeoutMinutes, 'timeout:minutes');
        return { minutes, reason: typeof entry.meta?.reason === 'string' ? entry.meta.reason : undefined };
    },
    'thread.open': threadSpec,
    'thread.edit': threadEdit,
    'voice.open': voiceOpenSpec,
    'voice.move': voiceMoveSpec,
    'voice.edit': voiceEditSpec,
    'voice.close': entry => {
        if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'voice.close:target 必須是語音頻道 id');
        return {};
    },
    // voice.connect:機器人進入 target 的語音頻道(已連線該伺服器則移動過去)
    'voice.connect': entry => {
        if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'voice.connect:target 必須是語音頻道 id');
        return {};
    },
    // voice.play:meta.file 是要播音的音檔(TTS 產品);volume 0–1 可省略。
    // 播放順序由接入層的佇列保證:動作立即成立,檔案依請求先後接著播
    'voice.play': entry => {
        const file = String(entry.meta?.file ?? '').trim();
        if (file.length === 0) throw fail('VALIDATION', 'voice.play:meta.file 必須是音檔路徑');
        if (file.length > 300) throw fail('VALIDATION', 'voice.play:meta.file 最多 300 字');
        const volume = entry.meta?.volume == null ? null : Number(entry.meta.volume);
        if (volume != null && (!Number.isFinite(volume) || volume < 0 || volume > 1)) throw fail('VALIDATION', 'voice.play:volume 必須是 0–1 的數字');
        return { file, volume: volume == null ? null : volume };
    },
    // voice.leave:機器人離開 target 的語音頻道
    'voice.leave': entry => {
        if (!SNOWFLAKE.test(String(entry.target ?? ''))) throw fail('VALIDATION', 'voice.leave:target 必須是語音頻道 id');
        return {};
    }
};

// 動詞 → 執行(client 的能力方法)。context:{ interactions, guildOf }
// respond / modal 經互動表送出:互動表知道它是否已被回覆或延期,據此選擇平台的送出方式
const EXECUTORS = {
    purge: (client, entry, channelId, { count }) => (count > 0 ? client.bulkDelete(channelId, count) : null),
    delete: (client, entry, channelId) => client.deleteMessage(channelId, String(entry.target)),
    publish: async (client, entry, channelId, payload) => ({ messageId: (await client.publish(channelId, payload)).id }),
    edit: (client, entry, channelId, payload) => client.editMessage(channelId, String(entry.target), payload),
    respond: (client, entry, channelId, { content, ephemeral, components }, { interactions }) =>
        interactions.respond(shapeFor(interactions, entry), { content, ephemeral, ...(components.length > 0 ? { components } : {}) }),
    modal: (client, entry, channelId, spec, { interactions }) => interactions.showModal(shapeFor(interactions, entry), spec),
    'roles.set': (client, entry, channelId, changes, { guildOf }) => client.setRoles(guildOf(channelId), String(entry.target), changes),
    timeout: (client, entry, channelId, { minutes, reason }, { guildOf }) => client.timeoutMember(guildOf(channelId), String(entry.target), { minutes, reason }),
    'thread.open': async (client, entry, channelId, spec) => ({ channelId: (await client.createThread(spec.parent, spec)).id }),
    'thread.edit': (client, entry, channelId, changes) => client.editThread(String(entry.target), changes),
    'voice.open': async (client, entry, channelId, spec, { guildOf }) => ({ channelId: (await client.createVoice(guildOf(channelId), spec)).id }),
    'voice.move': (client, entry, channelId, { channel }, { guildOf }) => client.moveMember(guildOf(channelId), String(entry.target), channel),
    'voice.edit': (client, entry, channelId, changes) => client.editVoice(String(entry.target), changes),
    'voice.close': (client, entry, channelId) => client.deleteVoice(String(entry.target)),
    'voice.connect': (client, entry, channelId, spec, { guildOf }) => client.connectVoice(guildOf(channelId), String(entry.target)),
    'voice.play': (client, entry, channelId, { file, volume }, { guildOf }) => client.playVoice(guildOf(channelId), file, { volume }),
    'voice.leave': (client, entry, channelId, spec, { guildOf }) => client.leaveVoice(guildOf(channelId))
};

// respond / modal 的對象是互動:憑證時效內才回得了。回傳互動的純資料形狀(互動表保管)
function shapeFor(interactions, entry) {
    const shape = interactions.shapeOf(String(entry.target ?? ''));
    if (!shape) throw fail('NOT_FOUND', `${entry.activity}:互動已過期或不存在`);
    return shape;
}

// dry run 時印在終端機的摘要
function summaryOf(verb, params) {
    if (verb === 'purge') return `(${params.count} 則)`;
    if (verb === 'publish' || verb === 'edit' || verb === 'respond') {
        const parts = [];
        if (params.content) parts.push(`${params.content.length} 字`);
        if (params.embed) parts.push('內嵌');
        if (params.components.length > 0) parts.push(`${params.components.length} 列元件`);
        return parts.length > 0 ? `(${parts.join(' + ')})` : '';
    }
    if (verb === 'roles.set') return `(${[...params.add.map(id => `+${id}`), ...params.remove.map(id => `-${id}`)].join(' ')})`;
    if (verb === 'timeout') return `(${params.minutes} 分鐘)`;
    if (verb === 'thread.open') return `(#${params.parent} 「${params.name}」${params.invite.length > 0 ? ` +${params.invite.length} 個身分組` : ''})`;
    if (verb === 'thread.edit') return `(${[params.locked == null ? null : params.locked ? '上鎖' : '解鎖', params.name == null ? null : `改名「${params.name}」`].filter(Boolean).join('、')})`;
    if (verb === 'voice.open') return `(「${params.name}」${params.parent ? `在 ${params.parent} 下` : ''}${params.userLimit > 0 ? `,上限 ${params.userLimit} 人` : ',不限人數'})`;
    if (verb === 'voice.move') return `(→ ${params.channel})`;
    if (verb === 'voice.edit') return `(${[params.name == null ? null : `改名「${params.name}」`, params.userLimit == null ? null : params.userLimit === 0 ? '不限人數' : `上限 ${params.userLimit} 人`].filter(Boolean).join('、')})`;
    if (verb === 'voice.close') return `(刪除語音頻道)`;
    if (verb === 'voice.connect') return `(進入語音頻道)`;
    if (verb === 'voice.play') return `(播音:${params.file})`;
    if (verb === 'voice.leave') return `(離開語音頻道)`;
    return '';
}

// 動作執行器。client = 平台能力方法;interactions = 等待回覆的互動表;guildOf = 頻道所屬的伺服器
export function createActionRunner({ client, interactions = null, guildOf = () => null, dryRun = false, log = console.log, warn = console.warn } = {}) {
    // 回傳 { status, verb, result?, error? }:done(執行成功)、failed(驗證失敗或平台拒絕)、
    // skipped(不是給平台執行的活動、被搬運過的活動)、dry-run(只印不送)
    async function run(entry, channelId) {
        const verb = entry.activity;
        const validate = VALIDATORS[verb];
        if (!validate) return { status: 'skipped', verb };
        if (String(entry.origin?.channelId ?? '') !== String(channelId)) {
            warn(`[discord-adapter] 略過 ${verb} 活動:派發頻道 ${channelId} 與活動登記的頻道 ${entry.origin?.channelId} 不一致(不執行)`);
            return { status: 'skipped', verb };
        }
        let params;
        try { params = validate(entry); }
        catch (error) { return { status: 'failed', verb, error: error.message, code: error.code ?? 'VALIDATION' }; }
        if (dryRun) {
            log(`[dry-run] (未執行)活動 ${verb} → #${channelId}${summaryOf(verb, params)}`);
            return { status: 'dry-run', verb, params };
        }
        try {
            const result = await EXECUTORS[verb](client, entry, channelId, params, { interactions, guildOf });
            return { status: 'done', verb, result: result ?? null, params };
        } catch (error) {
            // 平台的錯誤帶數字的錯誤碼(例:50013 = 缺少權限):類別一律是 UPSTREAM,平台的碼另存
            const own = typeof error?.code === 'string' ? error.code : 'UPSTREAM';
            return { status: 'failed', verb, error: error?.message ?? String(error), code: own, platformCode: typeof error?.code === 'number' ? error.code : null };
        }
    }
    return { run, actions: [...ACTIONS] };
}
