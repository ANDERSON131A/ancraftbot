// _no-net.mjs — 零網路守衛(每個測試檔的第一個 import)
// fetch / http / https / net / dns 一律擋下並計數,檔案結束時斷言計數為 0 ——
// 測試期間出現任何網路呼叫意圖都會讓測試失敗(與 up70 的 test/_no-net.js 同一做法)

import { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const guarded = { count: 0 };
const block = () => { guarded.count++; throw new Error('測試禁止網路請求'); };

globalThis.fetch = block;
require('node:http').request = block;
require('node:https').request = block;
require('node:net').Socket.prototype.connect = block;
require('node:dns').lookup = block;

after(() => {
    assert.equal(guarded.count, 0, '測試過程中出現網路呼叫意圖');
});
