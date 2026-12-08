// env.mjs — 載入 .env(副作用模組)
// 啟動殼把本檔排在 src/core/index.mjs 之前:.env 必須在任何內核模組求值前就緒
// (內核的 dataDir.js 在模組求值時讀環境變數)。載入的位置是相對於工作目錄的 .env,
// 所以啟動殼會先切換到 repo 根目錄。
// 之所以獨立成一檔:靜態 re-export 會讓內核模組先於本檔的任何陳述式被求值,
// 兩件事放在同一檔就保證不了順序。
import 'up70/src/core/envBootstrap.js';
