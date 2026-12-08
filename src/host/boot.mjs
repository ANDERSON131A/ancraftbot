// boot.mjs — 組裝:接入層 → 宿主服務 → 內核 → 插件 → 開始監聽;以及同一條路徑上的確定性關機
//
// 接入層慣例(host 只倚賴這幾件事;前四項來自內核的契約,後三項是 host 的兩段式啟動):
//   .platform                      平台名稱:登記表的鍵、StandardMessage.platform、平台端點的識別
//   .registerTo(hub)               註冊平台端點:認領「寫進本平台頻道」的 entry 並送達
//   .on('newMessage')              平台事件 → StandardMessage → emitMessage()
//   .close()                       關閉(內核關機流程呼叫)
//   .login()            可省略     登入;回傳 botId。ready 之後才有 botId,所以排在建內核之前
//   .startListening()   可省略     開始監聽;沒有這個方法的平台改呼叫 connect()(終端機接入層)——
//                                  核心就緒後才呼叫,組裝期間不漏訊息
//   .getHistoryProvider() 可省略   冷啟動的頻道歷史來源(契約見 history.mjs)
//   .syncCommands(快照) 可省略     插件宣告的指令有變動時,宿主把快照推送給支援指令的平台註冊
// 建構方式一律是 new Platform(options)。host 只會在 BOT_DRY_RUN 開啟時傳 { dryRun: true };
// 其餘設定由各平台自己讀取自己的環境變數。
//
// 宿主服務(store / schedule / commands / events / console):內核沒有、插件需要的機制,
// 以 createKernel({ services, publicServices }) 註冊 —— 內核明文允許的擴充點,
// 插件經 ctx.services.get(名稱) 取得,內核對服務內容零認知。
//
// 組裝順序:
//   1. 資料目錄上鎖(同一份資料同時只能有一個行程寫入)
//   2. 依點名的平台載入接入層(動態 import:沒點名的平台,其依賴一行都不載入)
//   3. 逐一登入(ready 之後才有 botId)
//   4. 建內核:宿主服務、歷史提供者(見 history.mjs)、插件目錄(內核第一方 → 本 repo 的功能 → 使用者)
//   5. 掛載接入層 → kernel.start()(服務啟動 → 載入插件)→ 指令同步 → 逐一開始監聽 → 主控台(設了通關密語才開)
// 任何一步失敗:已連上的部分一律收尾、鎖釋放,錯誤原樣拋回 —— 由啟動殼依進程壽命契約 exit 1
//
// 多平台時,內核的 botId 取第一個有 botId 的接入層。線上路徑只看訊息上的 author.isBot(各接入層自己標記);
// botId 只用於冷啟動時「本機器人的舊回覆留作上下文」—— 其餘平台的機器人舊回覆會被視為其他機器人略過

import { createKernel as defaultCreateKernel } from '../core/index.mjs';
import { loadPlatform as defaultLoadPlatform } from './platforms.mjs';
import { composeHistory } from './history.mjs';
import {
    dataDir as defaultDataDir, pluginsDir as defaultPluginsDir,
    firstPartyDir as defaultFirstPartyDir, featuresDir as defaultFeaturesDir
} from './paths.mjs';
import { acquireLock } from './lock.mjs';
import { storeService } from './services/store.mjs';
import { scheduleService } from './services/schedule.mjs';
import { commandsService } from './services/commands.mjs';
import { eventsService } from './services/events.mjs';
import { consoleService } from './services/console.mjs';
import { validateConsoleSpec } from '../console/spec.mjs';
import { startConsole } from '../console/server.mjs';
import { MODULE_GROUPS } from '../console/groups.mjs';

const isOn = value => ['1', 'true'].includes(String(value ?? '').toLowerCase());

// 公開給插件的宿主服務(內核預設只公開 logger;其餘內部服務對插件維持不可見)
export const PUBLIC_SERVICES = Object.freeze(['logger', 'store', 'schedule', 'commands', 'events', 'console']);

// 指令同步的合併延遲:插件在 setup 期間逐一宣告,連續的變動合成一次註冊
//(Discord 的指令註冊有每日次數上限,能少打就少打)。測試以選項調短
const COMMAND_SYNC_DELAY_MS = 2000;

// 建立宿主服務。store 的文件放在資料目錄之下(<資料目錄>/<集合>/<id>.json),與內核的話題容器同一份資料、同一個鎖
export function createHostServices({ dataDir, log = console.error }) {
    const store = storeService({ dir: dataDir, log });
    return {
        store,
        schedule: scheduleService({ log }),
        commands: commandsService({ log }),
        events: eventsService({ store: store.instance }),
        console: consoleService({ validate: validateConsoleSpec, log })
    };
}

// 插件的指令宣告有變動 → 延遲合併 → 把快照推送給支援指令的平台。
// 回傳停止追蹤的函數(關機時呼叫:之後的變動不再觸發註冊)
function watchCommands(commands, adapters, log, delayMs = COMMAND_SYNC_DELAY_MS) {
    let timer = null;
    const push = () => {
        const scopes = commands.guildScopes();
        const snapshot = { global: commands.list(), guilds: Object.fromEntries(scopes.map(id => [id, commands.owned(id)])) };
        for (const adapter of adapters) {
            if (typeof adapter.syncCommands !== 'function') continue;
            Promise.resolve().then(() => adapter.syncCommands(snapshot))
                .catch(error => log(`[host] 指令同步失敗(${adapter.platform}):${error?.message ?? error}`));
        }
    };
    const schedulePush = () => {
        if (timer !== null) return;
        timer = setTimeout(() => { timer = null; push(); }, delayMs);
        timer.unref?.();
    };
    const off = commands.onChange(schedulePush);
    schedulePush();
    return () => { off(); if (timer !== null) clearTimeout(timer); };
}

/**
 * @param {object} [options]
 * @param {string[]}  options.platforms      要上線的平台名稱(登記表的鍵,依序掛載)
 * @param {object}    [options.env]           環境變數(預設 process.env)
 * @param {object}    [options.paths]         { dataDir, pluginsDir, firstPartyDir, featuresDir }:未指定的項沿用環境變數與預設值
 *                                            (第一方插件目錄的預設 = 內核套件裡的 plugins.d;功能插件目錄的預設 = <repo>/src/features)
 * @param {Function}  [options.loadPlatform]  平台名稱 → 接入層類別(預設:登記表)
 * @param {Function}  [options.createKernel]  內核工廠(預設:up70 的 createKernel)
 * @param {Function}  [options.hostServices]  宿主服務工廠(預設:createHostServices)
 * @param {number}    [options.commandSyncDelayMs] 指令宣告變動後,合併再推送給平台的延遲(預設 2000;測試調短)
 * @param {object}    [options.kernelOptions] 其餘的內核選項(例如 logLevel、config);
 *                                            組裝自帶的鍵(資料與插件目錄、歷史提供者、botId、宿主服務)優先
 * @param {Function}  [options.log]           組裝過程的日誌輸出
 * @returns {Promise<{ kernel: object, adapters: object[], plugins: object[], services: object, dryRun: boolean, console: object|null, stop: Function }>}
 */
export async function boot({
    platforms,
    env = process.env,
    paths = {},
    loadPlatform = defaultLoadPlatform,
    createKernel = defaultCreateKernel,
    hostServices = createHostServices,
    commandSyncDelayMs = COMMAND_SYNC_DELAY_MS,
    kernelOptions = {},
    log = console.log
} = {}) {
    if (!Array.isArray(platforms) || platforms.length === 0) throw new Error('boot: 至少要點名一個平台');
    const dryRun = isOn(env.BOT_DRY_RUN);
    const dataDir = paths.dataDir ?? defaultDataDir(undefined, env);
    const releaseLock = await acquireLock(dataDir);

    const adapters = [];
    const attached = new Set();
    let kernel = null;
    let unwatch = null;
    let consoleServer = null;
    let stopping = null;
    try {
        // 1. 載入接入層類別
        const classes = [];
        for (const name of platforms) classes.push([name, await loadPlatform(name)]);

        // 2. 建立並登入
        for (const [name, Platform] of classes) {
            const adapter = new Platform(dryRun ? { dryRun: true } : {});
            if (adapter.platform !== name) {
                throw new Error(`平台「${name}」的接入層回報的名稱是「${adapter.platform}」(兩者必須相同)`);
            }
            if (typeof adapter.login === 'function') await adapter.login();
            adapters.push(adapter);
        }

        // 3. 宿主服務與內核(歷史提供者必須先於掛載組好:它對 newMessage 的登記要排在內核的監聽之前)。
        //    插件目錄依序 = 內核第一方(隨套件發佈)→ 本 repo 的功能 → 使用者插件
        const services = hostServices({ dataDir, log: line => log(`[host] ${line}`) });
        const featuresDir = paths.featuresDir ?? defaultFeaturesDir(undefined, env);
        const pluginDirs = [
            defaultFirstPartyDir(paths.firstPartyDir, env),
            featuresDir,
            paths.pluginsDir ?? defaultPluginsDir(undefined, env)
        ].filter(Boolean);
        kernel = createKernel({
            ...kernelOptions,
            dataDir,
            pluginsDirs: pluginDirs,
            historyProvider: composeHistory(adapters, { log: line => log(`[host] ${line}`) }),
            botId: adapters.find(adapter => adapter.botId)?.botId,
            services: { ...services, ...(kernelOptions.services ?? {}) },
            publicServices: [...new Set([...PUBLIC_SERVICES, ...(kernelOptions.publicServices ?? [])])]
        });

        // 4. 掛載 → 啟動 → 指令同步 → 監聽
        for (const adapter of adapters) {
            kernel.attachAdapter(adapter);
            attached.add(adapter);
        }
        const { plugins } = await kernel.start();
        unwatch = watchCommands(services.commands.instance, adapters, line => log(`[host] ${line}`), commandSyncDelayMs);
        for (const adapter of adapters) {
            if (typeof adapter.startListening === 'function') adapter.startListening();
            else if (typeof adapter.connect === 'function') await adapter.connect();
            else throw new Error(`平台「${adapter.platform}」的接入層必須提供 startListening() 或 connect()`);
        }

        // 5. 主控台:設了通關密語才啟動(沒設 = 不開,並說明怎麼開)
        if (env.CONSOLE_PASSWORD) {
            consoleServer = await startConsole({
                password: env.CONSOLE_PASSWORD, store: services.store.instance, events: services.events.instance,
                registry: services.console.instance, adapters, kernel, env, dryRun, groups: MODULE_GROUPS, featuresDir,
                log: line => log(`[host] ${line}`)
            });
        } else {
            log('[host] 未設定 CONSOLE_PASSWORD:主控台未啟動(要使用主控台,請在 .env 填入 CONSOLE_PASSWORD 後重新啟動)');
        }

        const online = adapters.map(adapter => (adapter.botId ? `${adapter.platform}(bot ${adapter.botId})` : adapter.platform)).join('、');
        log(`[host] 已上線:${online};已載入 ${plugins.length} 個插件:${plugins.map(p => p.id).join(', ') || '(無 — 純結構化模式)'}`);
        const instances = Object.fromEntries(Object.entries(services).map(([name, service]) => [name, service.instance]));

        // 確定性關機(防重入):停掉指令同步 → 關主控台 → 內核的關機序列(停接入層 → 落盤 → 卸載插件 → 釋放服務)→ 釋放資料目錄的鎖
        const stop = (reason = 'stop') => {
            if (!stopping) {
                stopping = (async () => {
                    unwatch?.();
                    await consoleServer?.close();
                    await kernel.stop(reason);
                    await releaseLock();
                })();
            }
            return stopping;
        };
        return { kernel, adapters, plugins, services: instances, dryRun, console: consoleServer, stop };
    } catch (error) {
        // 已連上的部分一律收尾:內核關機流程會關閉已掛載的接入層,還沒掛上的直接關閉。
        // 收尾自己的失敗不蓋過原始錯誤(順序同 stop:指令同步 → 主控台 → 內核)
        unwatch?.();
        await consoleServer?.close().catch(() => {});
        if (kernel) await kernel.stop('boot-failed').catch(() => {});
        for (const adapter of adapters) {
            if (attached.has(adapter)) continue;
            try { await adapter.close?.(); } catch { /* 同上 */ }
        }
        await releaseLock().catch(() => {});
        throw error;
    }
}
