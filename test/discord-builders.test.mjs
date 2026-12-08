// discord-builders.test.mjs — 純資料 → 平台建構器:指令定義、訊息組成、表單、權限位元
// 這裡只驗證 toJSON() 的結果(不碰 client、不連網):插件與宿主服務產生的純資料,送給平台前長什麼樣

import './_no-net.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    commandToJSON, messageOptions, modalBuilder, rowsBuilder,
    permissionsBitfield, permissionsInteger, permissionKey
} from '../src/platforms/discord/builders.mjs';
import { toKernelPermission } from '../src/platforms/discord/permissions.mjs';

// toJSON() 的結果帶著值為 undefined 的鍵(平台函式庫的習慣);線上傳的是 JSON,undefined 的鍵不會出現 —— 以同樣的方式正規化再比對
const plain = value => JSON.parse(JSON.stringify(value));

test('權限名稱:內核寫法與平台寫法互相對應;邀請連結用的權限整數', () => {
    assert.equal(permissionKey('MANAGE_GUILD'), 'ManageGuild');
    assert.equal(permissionKey('ADMINISTRATOR'), 'Administrator');
    assert.equal(permissionKey('MANAGE_MESSAGES'), 'ManageMessages');
    assert.equal(toKernelPermission('ManageGuild'), 'MANAGE_GUILD');
    assert.equal(toKernelPermission('Administrator'), 'ADMINISTRATOR');
    assert.equal(permissionsBitfield(['MANAGE_GUILD']), 32n);
    assert.equal(permissionsBitfield(['MANAGE_ROLES', 'MODERATE_MEMBERS']), (1n << 28n) | (1n << 40n));
    assert.equal(permissionsInteger(['SEND_MESSAGES', 'VIEW_CHANNEL', 'READ_MESSAGE_HISTORY']), String((1n << 11n) | (1n << 10n) | (1n << 16n)));
    assert.throws(() => permissionsBitfield(['NOT_A_PERMISSION']), { code: 'VALIDATION' });
});

test('指令定義:頂層選項、子指令、可見性以外的屬性(權限、選項上限、自動完成)都進到平台的 JSON;限定在伺服器使用', () => {
    const json = plain(commandToJSON({
        name: 'flow', description: '執行流程', permissions: ['MANAGE_GUILD'],
        options: [{ type: 'subcommand', name: 'run', description: '執行', options: [
            { type: 'string', name: 'name', description: '流程名稱', required: true, autocomplete: true, maxLength: 32 },
            { type: 'string', name: 'input', description: '輸入', maxLength: 500 },
            { type: 'integer', name: 'n', description: '次數', min: 1, max: 10, choices: [{ value: 1, label: '一次' }] },
            { type: 'boolean', name: 'loud', description: '大聲' },
            { type: 'user', name: 'who', description: '誰' },
            { type: 'channel', name: 'where', description: '哪裡' },
            { type: 'role', name: 'tag', description: '身分組' }
        ] }]
    }));
    assert.deepEqual(json, {
        name: 'flow', description: '執行流程', type: 1, contexts: [0],
        default_member_permissions: '32',
        options: [{
            name: 'run', description: '執行', type: 1,
            options: [
                { name: 'name', description: '流程名稱', type: 3, required: true, autocomplete: true, max_length: 32 },
                { name: 'input', description: '輸入', type: 3, required: false, max_length: 500 },
                { name: 'n', description: '次數', type: 4, required: false, min_value: 1, max_value: 10, choices: [{ name: '一次', value: 1 }] },
                { name: 'loud', description: '大聲', type: 5, required: false },
                { name: 'who', description: '誰', type: 6, required: false },
                { name: 'where', description: '哪裡', type: 7, required: false },
                { name: 'tag', description: '身分組', type: 8, required: false }
            ]
        }]
    });
    const bare = commandToJSON({ name: 'rules', description: '查看規則' });
    assert.deepEqual([bare.name, bare.contexts, bare.default_member_permissions], ['rules', [0], undefined], '沒有指定權限 = 所有人可見');
    // 中文名稱原樣保留
    assert.equal(commandToJSON({ name: '規則', description: '查看規則' }).name, '規則');
    assert.throws(() => commandToJSON({ name: 'x', description: 'd', options: [{ type: 'nope', name: 'a', description: 'b' }] }), { code: 'VALIDATION' });
});

test('訊息組成:內嵌、按鈕、下拉選單;mention 預設全關,只有使用者可被明確允許', () => {
    const options = messageOptions({
        content: '公告', mentions: ['users', 'everyone', 'roles'],
        embed: { title: '每週活動', description: '一起來', color: 0x5865f2, fields: [{ name: '時間', value: '週六 20:00', inline: true }], footer: '社群小幫手', timestamp: true },
        components: [
            { buttons: [{ label: '參加', style: 'success', customId: 'giveaway:1:join' }, { label: '連結', style: 'link', url: 'https://example.invalid' }, { emoji: '🎉', style: 'primary', customId: 'x' }] },
            { select: { customId: 'roles:1', placeholder: '選擇身分組', min: 0, max: 3, options: [{ value: 'r1', label: '遊戲組', description: '一起玩', emoji: '🎮' }] } }
        ]
    });
    assert.equal(options.content, '公告');
    assert.deepEqual(options.allowedMentions, { parse: ['users'] }, 'everyone 與身分組永遠不 mention');
    const embed = plain(options.embeds[0].toJSON());
    assert.deepEqual({ ...embed, timestamp: typeof embed.timestamp }, {
        title: '每週活動', description: '一起來', color: 0x5865f2,
        fields: [{ name: '時間', value: '週六 20:00', inline: true }], footer: { text: '社群小幫手' },
        timestamp: 'string'
    }, 'timestamp 由平台補上 ISO 字串');
    const rows = options.components.map(row => plain(row.toJSON()));
    assert.deepEqual(rows[0].components.map(c => [c.style, c.label, c.custom_id ?? c.url]), [
        [3, '參加', 'giveaway:1:join'], [5, '連結', 'https://example.invalid'], [1, undefined, 'x']
    ]);
    assert.deepEqual(rows[1].components[0], {
        type: 3, custom_id: 'roles:1', placeholder: '選擇身分組', min_values: 0, max_values: 3,
        options: [{ label: '遊戲組', value: 'r1', description: '一起玩', emoji: { animated: false, name: '🎮' } }]
    });
    assert.deepEqual(messageOptions().allowedMentions, { parse: [] });
    assert.deepEqual(messageOptions({}).components, undefined, '沒有元件就不帶 components');
    // 實體型的選單:平台自己列出伺服器的身分組、成員、頻道 —— 不必(也不能)自帶選項
    const entityRows = components => plain(messageOptions({ content: '挑一個', components }).components[0].toJSON()).components[0];
    assert.deepEqual(entityRows([{ select: { type: 'roles', customId: 'settings:grant:demo', placeholder: '選擇身分組', min: 0, max: 10 } }]),
        { type: 6, custom_id: 'settings:grant:demo', placeholder: '選擇身分組', min_values: 0, max_values: 10 });
    for (const [type, code] of [['users', 5], ['mentionable', 7], ['channels', 8]]) {
        assert.equal(entityRows([{ select: { type, customId: 'x' } }]).type, code, `實體型選單 ${type}`);
    }
    assert.throws(() => rowsBuilder([{ select: { type: 'nope', customId: 'x' } }]), { code: 'VALIDATION' }, '不認得的選單型別');
    assert.throws(() => rowsBuilder([{}]), { code: 'VALIDATION' });
    assert.throws(() => rowsBuilder([{ buttons: [{ customId: 'x', emoji: '不是表情' }] }]), { code: 'VALIDATION' });
});

test('表單:標題、custom_id 與欄位(樣式、必填、長度上限)進到平台的 JSON;最多 5 個欄位', () => {
    const json = plain(modalBuilder({
        title: '送出客服工單', customId: 'ticket:open',
        fields: [
            { customId: 'subject', label: '主旨', required: true, maxLength: 100, placeholder: '一句話描述' },
            { customId: 'detail', label: '說明', style: 'paragraph', required: false, maxLength: 1000, value: '螢幕會閃\n如題' },
            { customId: 'f3', label: '3' }, { customId: 'f4', label: '4' }, { customId: 'f5', label: '5' }, { customId: 'f6', label: '多出來' }
        ]
    }).toJSON());
    assert.equal(json.title, '送出客服工單');
    assert.equal(json.custom_id, 'ticket:open');
    assert.equal(json.components.length, 5, '第 6 個欄位不帶');
    assert.deepEqual(json.components[0].components[0], {
        type: 4, custom_id: 'subject', label: '主旨', style: 1, required: true, max_length: 100, placeholder: '一句話描述'
    }, 'type 4 = 文字輸入');
    assert.deepEqual([json.components[1].components[0].style, json.components[1].components[0].required, json.components[1].components[0].value],
        [2, false, '螢幕會閃\n如題'], 'value = 預先填入的內容(編輯既有資料)');
});
