// lock.mjs — 資料目錄的單一行程鎖
// 內核的話題容器、使用者統計,與宿主服務的 JSON 文件都假設同一份資料目錄只有一個行程在寫。
// 第二個行程啟動時在這裡明白失敗,而不是兩邊互相覆蓋 —— 失敗訊息說明是誰持有、該怎麼處理。
// 鎖的內容是持有者的 pid:持有者已經不在(當機、強制結束)就視為殘留,直接接管

import fs from 'node:fs';
import path from 'node:path';
import { fail } from '../shared/errors.mjs';

// 行程還在嗎:對該 pid 送 0 號訊號只做存在檢查,不影響它
function alive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';       // 存在,但沒有權限對它送訊號
    }
}

async function readHolder(file) {
    try {
        const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

// 取得鎖;回傳釋放的函數。資料目錄不存在時一併建立
export async function acquireLock(dataDir, { pid = process.pid, isAlive = alive } = {}) {
    const file = path.join(dataDir, 'bot.lock');
    await fs.promises.mkdir(dataDir, { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            await fs.promises.writeFile(file, JSON.stringify({ pid, at: Date.now() }), { flag: 'wx' });
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const holder = await readHolder(file);
            if (holder && holder.pid !== pid && isAlive(holder.pid)) {
                throw fail('LOCKED', `資料目錄已被另一個行程使用中(pid ${holder.pid}):同一份資料同時只能有一個行程寫入`, {
                    pid: holder.pid, file
                });
            }
            await fs.promises.rm(file, { force: true });      // 殘留的鎖:持有者已不在(或內容無法辨識)
            continue;
        }
        return async function release() {
            // 只釋放自己持有的鎖(內容已被別人接管時不動它)
            if ((await readHolder(file))?.pid === pid) await fs.promises.rm(file, { force: true });
        };
    }
    throw fail('LOCKED', `無法取得資料目錄的鎖(${file})`);
}
