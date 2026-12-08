// index.mjs — 對 up70 套件的唯一進口(與同資料夾的 env.mjs 合計)
// up70 目前沒有套件進入點(main 指向終端機殼、沒有 exports),下游只能以套件內部的路徑取用;
// 這些路徑只出現在本資料夾 —— 內核日後補上進入點時,整個 repo 只有這裡要改。
// 接入層相依於內核的只有三個契約:MessageCatch / StandardMessage / PlatformEndpoint(其餘供啟動殼與測試使用)

export { createKernel } from 'up70/src/core/Kernel.js';
export { default as MessageCatch } from 'up70/src/core/MessageCatch.js';
export { default as StandardMessage } from 'up70/src/core/StandardMessage.js';
export { default as PlatformEndpoint } from 'up70/src/core/endpoints/PlatformEndpoint.js';
export { ACTIVITY_KIND } from 'up70/src/core/box/entryFields.js';
export { atomicWrite } from 'up70/src/core/box/atomicWrite.js';           // 宿主服務 store 的落盤沿用內核的原子寫入
export { default as ContextBoxFile } from 'up70/src/core/box/ContextBoxFile.js';
export { default as EndpointsHub } from 'up70/src/core/endpoints/EndpointsHub.js';
export { default as MockCliCatch } from 'up70/src/adapters/mock-cli/MockCliCatch.js';
