// spec.mjs — 主控台的模組規格:功能插件向主控台描述自己的頁面(兩邊共用的唯一契約)
// 主控台是通用外殼,不認識任何功能。功能以一份純資料的規格加上幾個處理函式描述:
//   settings  設定頁籤:欄位定義(fields)與讀寫(get / set)
//   records   管理頁籤:記錄的欄位、狀態與狀態轉移,以及列表、儲存、刪除、轉移
//   actions   概覽頁籤上的按鈕(預覽、測試、發布……)
//   stats     概覽頁籤的統計卡
//   custom    外殼渲染不了的頁面(節點編輯器、圖表):插件自帶的腳本
// 處理函式收到的 env = { guildId }:目前選擇的伺服器。回傳純資料(會被序列化成 JSON),
// 失敗時拋 fail(碼, 訊息) —— 主控台據碼映射 HTTP 狀態。
// 本檔是葉節點(不 import 任何主控台或核心模組):插件登記時、外殼渲染前都以同一份規則驗證

import { fail } from '../shared/errors.mjs';

// 欄位型別:前六種是純資料,中間五種在表單上以真正的伺服器資料(頻道、語音頻道、身分組、成員)呈現。
// channel / voice / role / member 存 id;roles 存 id 陣列
// grants 是「每個對象開放給哪些身分組」的對照表(存 { 對象的 key: [身分組 id] }),對象來自主控台的模組清單,
//   可以用 skip 指定不列出的對象
export const FIELD_TYPES = Object.freeze(['text', 'textarea', 'number', 'select', 'toggle', 'datetime', 'channel', 'voice', 'role', 'roles', 'member', 'grants']);

// 需要伺服器資料才能渲染的欄位(外殼據此向主控台要頻道與身分組清單)
export const OBJECT_FIELDS = Object.freeze(['channel', 'voice', 'role', 'roles', 'member', 'grants']);

const KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const isFn = value => typeof value === 'function';
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

function validateField(field, where) {
    if (!field || typeof field !== 'object') throw fail('VALIDATION', `${where}:欄位必須是物件`);
    if (!KEY.test(field.key ?? '')) throw fail('VALIDATION', `${where}:欄位 key 不合法(${field.key})`);
    if (!text(field.label, 60)) throw fail('VALIDATION', `${where}:欄位名稱必須是 1–60 字(${field.key})`);
    if (!FIELD_TYPES.includes(field.type)) throw fail('VALIDATION', `${where}:欄位型別不合法(${field.key}:${field.type})`);
    if (field.type === 'select' && (!Array.isArray(field.choices) || field.choices.length === 0 || field.choices.length > 25
        || field.choices.some(choice => choice == null || typeof choice !== 'object' || !('value' in choice) || !text(choice.label, 60)))) {
        throw fail('VALIDATION', `${where}:下拉欄位需要 1–25 個選項(${field.key})`);
    }
    if (field.hint != null && (typeof field.hint !== 'string' || field.hint.length > 200)) throw fail('VALIDATION', `${where}:提示最多 200 字(${field.key})`);
    if (field.skip != null && (!Array.isArray(field.skip) || field.skip.some(key => typeof key !== 'string'))) {
        throw fail('VALIDATION', `${where}:skip 必須是字串陣列(${field.key})`);
    }
}

function validateFields(fields, where) {
    if (!Array.isArray(fields) || fields.length > 40) throw fail('VALIDATION', `${where}:fields 必須是陣列(最多 40 個欄位)`);
    const seen = new Set();
    for (const field of fields) {
        validateField(field, where);
        if (seen.has(field.key)) throw fail('VALIDATION', `${where}:欄位 key 重複(${field.key})`);
        seen.add(field.key);
    }
}

// 驗證規格並補上預設值;回傳可直接使用的規格
export function validateConsoleSpec(pluginId, spec) {
    const where = `主控台模組 ${pluginId}`;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw fail('VALIDATION', `${where}:規格必須是物件`);
    if (!text(spec.title, 40)) throw fail('VALIDATION', `${where}:title 必須是 1–40 字`);
    if (!text(spec.group, 20)) throw fail('VALIDATION', `${where}:group 必須是 1–20 字`);
    if (spec.description != null && (typeof spec.description !== 'string' || spec.description.length > 300)) {
        throw fail('VALIDATION', `${where}:description 最多 300 字`);
    }

    const settings = spec.settings;
    if (settings != null) {
        if (!isFn(settings.get)) throw fail('VALIDATION', `${where}:settings.get 必須是函數`);
        if (settings.set != null && !isFn(settings.set)) throw fail('VALIDATION', `${where}:settings.set 必須是函數`);
        validateFields(settings.fields ?? [], `${where}.settings`);
    }

    const records = spec.records;
    if (records != null) {
        if (!text(records.name, 20)) throw fail('VALIDATION', `${where}:records.name 必須是 1–20 字`);
        if (!isFn(records.list)) throw fail('VALIDATION', `${where}:records.list 必須是函數`);
        for (const name of ['save', 'remove', 'transition']) {
            if (records[name] != null && !isFn(records[name])) throw fail('VALIDATION', `${where}:records.${name} 必須是函數`);
        }
        if (!Array.isArray(records.statuses) || records.statuses.length === 0 || records.statuses.length > 12
            || records.statuses.some(status => !text(status, 20)) || new Set(records.statuses).size !== records.statuses.length) {
            throw fail('VALIDATION', `${where}:records.statuses 必須是 1–12 個不重複的狀態名稱`);
        }
        validateFields(records.fields ?? [], `${where}.records`);
        const transitions = records.transitions ?? [];
        if (!Array.isArray(transitions)) throw fail('VALIDATION', `${where}:records.transitions 必須是陣列`);
        const seen = new Set();
        for (const transition of transitions) {
            if (!transition || !records.statuses.includes(transition.from) || !records.statuses.includes(transition.to)) {
                throw fail('VALIDATION', `${where}:狀態轉移必須指向已定義的狀態(${transition?.from} → ${transition?.to})`);
            }
            if (!text(transition.label, 20)) throw fail('VALIDATION', `${where}:狀態轉移需要 1–20 字的 label(${transition.from} → ${transition.to})`);
            const key = `${transition.from}>${transition.to}`;
            if (seen.has(key)) throw fail('VALIDATION', `${where}:狀態轉移重複(${key})`);
            seen.add(key);
        }
    }

    for (const [key, action] of Object.entries(spec.actions ?? {})) {
        if (!KEY.test(key)) throw fail('VALIDATION', `${where}:動作 key 不合法(${key})`);
        if (!action || !isFn(action.run) || !text(action.label, 20)) throw fail('VALIDATION', `${where}:動作需要 label 與 run(${key})`);
        if (action.confirm != null && (typeof action.confirm !== 'string' || action.confirm.length > 200)) {
            throw fail('VALIDATION', `${where}:confirm 最多 200 字(${key})`);
        }
        if (action.fields != null) validateFields(action.fields, `${where}.actions.${key}`);
    }
    if (spec.stats != null && !isFn(spec.stats)) throw fail('VALIDATION', `${where}:stats 必須是函數`);

    const custom = spec.custom;
    if (custom != null) {
        if (typeof custom.script !== 'string' || custom.script.length === 0) throw fail('VALIDATION', `${where}:custom.script 必須是腳本的 URL`);
        if (!text(custom.tab ?? '自訂', 20)) throw fail('VALIDATION', `${where}:custom.tab 最多 20 字`);
    }

    return {
        pluginId, title: spec.title, group: spec.group, description: spec.description ?? '',
        settings: settings ? { fields: settings.fields ?? [], get: settings.get, set: settings.set ?? null } : null,
        records: records ? {
            name: records.name, description: records.description ?? '', fields: records.fields ?? [], statuses: [...records.statuses],
            transitions: (records.transitions ?? []).map(({ from, to, label }) => ({ from, to, label })),
            list: records.list, save: records.save ?? null, remove: records.remove ?? null, transition: records.transition ?? null
        } : null,
        actions: Object.fromEntries(Object.entries(spec.actions ?? {}).map(([key, action]) => [key, {
            label: action.label, confirm: action.confirm ?? null, fields: action.fields ?? [], run: action.run
        }])),
        stats: spec.stats ?? null,
        // 功能自帶的唯讀資料(GET /modules/<id>/data,自訂頁的腳本用)
        data: isFn(spec.data) ? spec.data : null,
        custom: custom ? { script: custom.script, tab: custom.tab ?? '自訂' } : null
    };
}
