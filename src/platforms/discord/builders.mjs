// builders.mjs — 純資料 → discord.js 建構器(本資料夾裡唯一靜態引用平台函式庫的模組)
// 插件與宿主服務都只產生純資料(指令宣告、訊息的組成、表單欄位);把它們變成平台函式庫的物件是這裡的事。
// 本模組不碰網路、不碰 client:輸入純資料、輸出建構器或 toJSON() 的結果 —— 所以離線就能測。
// 真正送出的動作(註冊、發訊息、改身分組……)在 discordClient.mjs

import {
    SlashCommandBuilder, SlashCommandStringOption, SlashCommandIntegerOption, SlashCommandNumberOption,
    SlashCommandBooleanOption, SlashCommandUserOption, SlashCommandChannelOption, SlashCommandRoleOption,
    SlashCommandMentionableOption, EmbedBuilder, ActionRowBuilder, ButtonBuilder, StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder, RoleSelectMenuBuilder, UserSelectMenuBuilder, ChannelSelectMenuBuilder,
    MentionableSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ButtonStyle, PermissionFlagsBits,
    InteractionContextType
} from 'discord.js';
import { fail } from '../../shared/errors.mjs';
import { LIMITS } from './limits.mjs';

// 'MANAGE_GUILD' → 'ManageGuild'
export function permissionKey(kernelName) {
    const camel = String(kernelName).toLowerCase().replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase());
    return camel.charAt(0).toUpperCase() + camel.slice(1);
}

// 權限名稱(內核寫法)→ 平台的權限位元;未知名稱明確失敗
export function permissionsBitfield(names) {
    let bits = 0n;
    for (const name of names ?? []) {
        const key = permissionKey(name);
        if (!(key in PermissionFlagsBits)) throw fail('VALIDATION', `未知的權限名稱(${name})`);
        bits |= PermissionFlagsBits[key];
    }
    return bits;
}

// 內核寫法的權限名稱 → 邀請連結用的權限整數(字串)
export function permissionsInteger(names) {
    return permissionsBitfield(names).toString();
}

// mention 一律預設全關;只有明確允許時才 mention 使用者 —— never everyone、never 身分組
export const ALLOWED_MENTIONS = Object.freeze({ parse: [] });
export function allowedMentions(mentions = []) {
    return { parse: [...mentions].filter(kind => kind === 'users') };
}

const OPTION_KINDS = Object.freeze({
    string: [SlashCommandStringOption, 'addStringOption'],
    integer: [SlashCommandIntegerOption, 'addIntegerOption'],
    number: [SlashCommandNumberOption, 'addNumberOption'],
    boolean: [SlashCommandBooleanOption, 'addBooleanOption'],
    user: [SlashCommandUserOption, 'addUserOption'],
    channel: [SlashCommandChannelOption, 'addChannelOption'],
    role: [SlashCommandRoleOption, 'addRoleOption'],
    mentionable: [SlashCommandMentionableOption, 'addMentionableOption']
});

function optionBuilder(spec) {
    const kind = OPTION_KINDS[spec.type];
    if (!kind) throw fail('VALIDATION', `不支援的選項型別(${spec.type} ${spec.name})`);
    const [Option, add] = kind;
    const option = new Option().setName(spec.name).setDescription(spec.description);
    if (spec.required) option.setRequired(true);
    if (Array.isArray(spec.choices) && spec.choices.length > 0) {
        option.addChoices(...spec.choices.map(choice => ({ name: choice.label, value: choice.value })));
    }
    if (spec.type === 'string') {
        if (spec.maxLength) option.setMaxLength(Math.min(spec.maxLength, LIMITS.stringOption));
        if (spec.autocomplete) option.setAutocomplete(true);
    } else if (spec.type === 'integer' || spec.type === 'number') {
        if (spec.min != null) option.setMinValue(spec.min);
        if (spec.max != null) option.setMaxValue(spec.max);
    }
    return [option, add];
}

// 指令宣告(宿主服務 commands 的純資料)→ 平台的指令定義(JSON)。一律限定在伺服器裡使用:
// 功能都以伺服器為單位,私訊裡沒有伺服器
export function commandToJSON(decl) {
    const command = new SlashCommandBuilder()
        .setName(decl.name)
        .setDescription(decl.description)
        .setContexts(InteractionContextType.Guild);
    if (decl.permissions?.length) command.setDefaultMemberPermissions(permissionsBitfield(decl.permissions));
    for (const spec of decl.options ?? []) {
        const subcommands = spec.type === 'subcommand' ? [spec] : [];
        if (subcommands.length > 0) {
            command.addSubcommand(sub => {
                sub.setName(spec.name).setDescription(spec.description);
                for (const nested of spec.options ?? []) {
                    const [option, addNested] = optionBuilder(nested);
                    sub[addNested](option);
                }
                return sub;
            });
            continue;
        }
        const [option, add] = optionBuilder(spec);
        command[add](option);
    }
    return command.toJSON();
}

const EMOJI = /^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)$/u;
const CUSTOM_EMOJI = /^<a?:[A-Za-z0-9_]{2,32}:[0-9]{5,25}>$/;

// 內嵌的純資料規格 → EmbedBuilder(欄位:{ title?, description?, color?, url?, fields?, footer?, image?, thumbnail?, timestamp? })
export function embedBuilder(spec) {
    const embed = new EmbedBuilder();
    if (spec.title) embed.setTitle(String(spec.title).slice(0, LIMITS.embedTitle));
    if (spec.description) embed.setDescription(String(spec.description).slice(0, LIMITS.embedDescription));
    if (spec.url) embed.setURL(String(spec.url));
    if (spec.color != null) embed.setColor(Number(spec.color));
    for (const field of (spec.fields ?? []).slice(0, LIMITS.embedFields)) {
        embed.addFields({ name: String(field.name).slice(0, LIMITS.embedFieldName), value: String(field.value).slice(0, LIMITS.embedFieldValue), inline: Boolean(field.inline) });
    }
    if (spec.footer) embed.setFooter({ text: String(spec.footer).slice(0, LIMITS.embedFieldName) });
    if (spec.image) embed.setImage(String(spec.image));
    if (spec.thumbnail) embed.setThumbnail(String(spec.thumbnail));
    if (spec.timestamp) embed.setTimestamp();
    return embed;
}

function emojiOrThrow(emoji, where) {
    const text = String(emoji ?? '');
    if (EMOJI.test(text) || CUSTOM_EMOJI.test(text)) return text;
    throw fail('VALIDATION', `${where}:表情符號不合法(${text.slice(0, 20)})`);
}

// 按鈕樣式:純資料寫小寫名稱,平台的列舉成員是 PascalCase
const BUTTON_STYLES = Object.freeze({
    primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary,
    success: ButtonStyle.Success, danger: ButtonStyle.Danger, link: ButtonStyle.Link
});

// 按鈕的純資料規格:{ label?, emoji?, style?, customId?, url?, disabled? }
export function buttonBuilder(spec) {
    const style = BUTTON_STYLES[String(spec.style ?? 'secondary').toLowerCase()];
    if (!style) throw fail('VALIDATION', `按鈕樣式不合法(${spec.style})`);
    const button = new ButtonBuilder().setStyle(style);
    if (spec.label) button.setLabel(String(spec.label).slice(0, LIMITS.buttonLabel));
    if (spec.emoji) button.setEmoji(emojiOrThrow(spec.emoji, '按鈕'));
    if (spec.url) button.setURL(String(spec.url));
    else button.setCustomId(String(spec.customId).slice(0, LIMITS.customId));
    if (spec.disabled) button.setDisabled(true);
    return button;
}

// 下拉選單的純資料規格:{ customId, type?, placeholder?, min?, max?, disabled?, options? }
//   type   'text'(預設,選項自訂)| 'roles' | 'users' | 'channels' | 'mentionable'(平台自己列出伺服器的身分組、成員、頻道,不必給選項)
//   options [{ value, label, description?, emoji?, default? }] — 只有 text 需要
export function selectBuilder(spec) {
    const buildersByType = { text: StringSelectMenuBuilder, roles: RoleSelectMenuBuilder, users: UserSelectMenuBuilder, channels: ChannelSelectMenuBuilder, mentionable: MentionableSelectMenuBuilder };
    const type = spec.type ?? 'text';
    const Builder = buildersByType[type];
    if (!Builder) throw fail('VALIDATION', `下拉選單的型別不合法(${type})`);
    const select = new Builder().setCustomId(String(spec.customId).slice(0, LIMITS.customId));
    if (spec.placeholder) select.setPlaceholder(String(spec.placeholder).slice(0, 150));
    if (spec.min != null) select.setMinValues(spec.min);
    if (spec.max != null) select.setMaxValues(spec.max);
    if (spec.disabled) select.setDisabled(true);
    if (type !== 'text') return select;
    select.addOptions(...(spec.options ?? []).slice(0, LIMITS.selectOptions).map(option => {
        const builder = new StringSelectMenuOptionBuilder()
            .setLabel(String(option.label).slice(0, LIMITS.selectLabel))
            .setValue(String(option.value).slice(0, LIMITS.selectLabel));
        if (option.description) builder.setDescription(String(option.description).slice(0, LIMITS.selectLabel));
        if (option.emoji) builder.setEmoji(emojiOrThrow(option.emoji, '選單選項'));
        if (option.default) builder.setDefault();
        return builder;
    }));
    return select;
}

// 元件列的純資料規格:每列是 { buttons: [按鈕…] } 或 { select: 下拉選單 }
export function rowsBuilder(components = []) {
    return components.slice(0, LIMITS.rows).map(row => {
        const actionRow = new ActionRowBuilder();
        if (Array.isArray(row.buttons)) actionRow.addComponents(...row.buttons.slice(0, LIMITS.buttonsPerRow).map(buttonBuilder));
        else if (row.select) actionRow.addComponents(selectBuilder(row.select));
        else throw fail('VALIDATION', '元件列必須是 { buttons: […] } 或 { select: {…} }');
        return actionRow;
    });
}

// 訊息的純資料組成 → 平台的送出選項:{ content?, embed?, components?, mentions? }
export function messageOptions({ content = '', embed = null, components = [], mentions = [] } = {}) {
    const options = { allowedMentions: allowedMentions(mentions) };
    if (content) options.content = String(content);
    if (embed) options.embeds = [embedBuilder(embed)];
    const rows = rowsBuilder(components);
    if (rows.length > 0) options.components = rows;
    return options;
}

// 表單的純資料規格:{ title, customId, fields: [{ customId, label, style?, required?, maxLength?, placeholder?, value? }] } → ModalBuilder
// value = 欄位的初始內容(編輯既有資料時預先填入)
export function modalBuilder({ title, customId, fields = [] }) {
    const modal = new ModalBuilder().setTitle(String(title).slice(0, LIMITS.modalTitle)).setCustomId(String(customId).slice(0, LIMITS.customId));
    for (const field of fields.slice(0, LIMITS.modalFields)) {
        const input = new TextInputBuilder()
            .setCustomId(String(field.customId).slice(0, LIMITS.customId))
            .setLabel(String(field.label).slice(0, LIMITS.modalTitle))
            .setStyle(field.style === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
            .setRequired(field.required !== false);
        if (field.maxLength) input.setMaxLength(Math.min(field.maxLength, LIMITS.inputLength));
        if (field.placeholder) input.setPlaceholder(String(field.placeholder).slice(0, 100));
        if (field.value != null) input.setValue(String(field.value).slice(0, Math.min(field.maxLength ?? LIMITS.inputLength, LIMITS.inputLength)));
        modal.addComponents(new ActionRowBuilder().addComponents(input));
    }
    return modal;
}
