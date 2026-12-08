// server.mjs — 主控台的 HTTP 監聽(node:http 薄層)
// 只做兩件事:把 node 的請求轉成 Request 交給 handler.mjs、把 Response 寫回 node;
// 以及決定綁哪個位址 —— 預設只綁本機迴圈(127.0.0.1),要從別的機器連線須明確設定 CONSOLE_ALLOW_REMOTE=1。
// 監聽不撐住行程(unref):行程的壽命由平台連線決定,主控台只是附屬的入口
// 測試直接呼叫 handler(Request);這裡的轉換以假的 req / res 驗證,不需要真的開埠

import http from 'node:http';
import { createAuth } from './auth.mjs';
import { createConsoleHandler } from './handler.mjs';
import { featuresDir as defaultFeaturesDir } from '../host/paths.mjs';

export const DEFAULT_PORT = 8787;
const LOOPBACK = '127.0.0.1';
const MAX_BODY = 256 * 1024 + 1;    // 比 handler.mjs 的上限多 1:讀到超過就知道太多了

const isOn = value => ['1', 'true'].includes(String(value ?? '').toLowerCase());

// 讀完請求本文。超過上限就不再保留內容(其餘的讀掉即丟),以 413 拒絕 ——
// 連線不能直接切斷:那樣呼叫端只看得到「連線中斷」,不知道是內容太大了
function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', chunk => {
            if (size > limit) return;
            size += chunk.length;
            if (size > limit) { chunks.length = 0; reject(Object.assign(new Error('請求本文過大'), { statusCode: 413 })); return; }
            chunks.push(chunk);
        });
        req.on('end', () => { if (size <= limit) resolve(Buffer.concat(chunks)); });
        req.on('error', reject);
    });
}

// node 的 req / res ↔ Request / Response
export function createNodeBridge(handle) {
    return async (req, res) => {
        try {
            const method = String(req.method ?? 'GET').toUpperCase();
            const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req, MAX_BODY);
            const request = new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, { method, headers: req.headers, body });
            const response = await handle(request);
            const headers = {};
            for (const [name, value] of response.headers) headers[name] = value;
            res.writeHead(response.status, headers);
            res.end(Buffer.from(await response.arrayBuffer()));
        } catch (error) {
            // 內容太大:回應之後就關掉這條連線(剩下的內容沒有要處理)
            const tooLarge = error?.statusCode === 413;
            if (!res.headersSent) res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json; charset=utf-8', ...(tooLarge ? { Connection: 'close' } : {}) });
            res.end(JSON.stringify({ error: { code: 'VALIDATION', message: tooLarge ? '請求內容超過上限' : '請求無法讀取' } }));
        }
    };
}

/**
 * 啟動主控台。回傳 { server, url, port, remote, close }
 * @param {object} options  password(必填)、store、events、registry、adapters、kernel,以及 env(主控台自己的設定);
 *   featuresDir 是內核實際載入功能插件的那個目錄(功能自帶的頁面腳本由此提供),未指定時用預設值
 */
export async function startConsole({
    password, store, events, registry, adapters = [], kernel = null, env = process.env, dryRun = false, groups = [], log = console.log,
    featuresDir = defaultFeaturesDir(undefined, env)
} = {}) {
    const remote = isOn(env.CONSOLE_ALLOW_REMOTE);
    const port = Number(env.CONSOLE_PORT ?? DEFAULT_PORT);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error(`CONSOLE_PORT 不合法(${env.CONSOLE_PORT})`);
    const auth = createAuth({ password });
    const handle = createConsoleHandler({
        auth, store, events, registry, adapters, kernel, remote, groups, dryRun, featuresDir,
        log: line => log(`[console] ${line}`)
    });
    const server = http.createServer(createNodeBridge(handle));
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, remote ? '::' : LOOPBACK, resolve);
    });
    server.unref();
    const actual = server.address().port;
    log(`[console] 主控台已啟動:${remote ? `http://<這台機器的位址>:${actual}/(允許從別的機器連線)` : `http://${LOOPBACK}:${actual}/(僅本機;要從別的機器連線請設 CONSOLE_ALLOW_REMOTE=1)`}`);
    return {
        server,
        port: actual,
        remote,
        close: () => new Promise(resolve => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        })
    };
}
