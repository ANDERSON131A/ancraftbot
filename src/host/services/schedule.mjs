// schedule.mjs — 宿主服務 schedule:插件共用的計時器(零依賴)
// 內核沒有排程:什麼時候做什麼是插件的事,但「在這個時間呼叫我」需要一個放計時器的地方。
// 本服務以 createKernel({ services, publicServices }) 註冊,插件經 ctx.services.get('schedule') 取得。
//
// 計時器只在記憶體:行程重啟後不會自己回來。需要跨重啟的工作由插件存成文件(store),
// 啟動時重新排程 —— 時間的真相在文件,計時器只是「到點提醒」。
// 同一個鍵重複排程即取代先前的(鍵 = "<插件>:<名稱>",插件之間不互撞)。
// 工作拋錯只記錄:一個壞掉的工作不影響其他工作,也不讓行程結束

import { fail } from '../../shared/errors.mjs';

export function createSchedule({ setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, log = console.error } = {}) {
    const jobs = new Map();        // 鍵 → { timer, at, every, fn }
    // setTimeout 的延遲上限約 24.8 天(2^31 − 1 毫秒),超過會溢位成「立刻執行」:
    // 更遠的工作先排一段最長的等待,到點再重排剩下的時間
    const MAX_DELAY = 2 ** 31 - 1;

    async function run(key, fn) {
        try { await fn(); }
        catch (error) { log(`[schedule] 工作 ${key} 執行失敗:${error?.message ?? error}`); }
    }

    function arm(key, delay, at, every, fn) {
        if (jobs.has(key)) clearTimer(jobs.get(key).timer);
        if (delay > MAX_DELAY) {
            const timer = setTimer(() => arm(key, Math.max(0, at - now()), at, every, fn), MAX_DELAY);
            timer.unref?.();
            jobs.set(key, { timer, at, every, fn });
            return;
        }
        const timer = setTimer(() => {
            if (every) { jobs.delete(key); arm(key, every, now() + every, every, fn); }
            else jobs.delete(key);
            void run(key, fn);
        }, Math.max(0, delay));
        timer.unref?.();
        jobs.set(key, { timer, at, every, fn });
    }

    const schedule = {
        // 單次:在 time(毫秒時間戳)呼叫 fn;時間已過就立即呼叫
        at(time, key, fn) {
            if (typeof fn !== 'function') throw fail('VALIDATION', 'schedule.at:必須提供函數');
            if (!Number.isFinite(time)) throw fail('VALIDATION', `schedule.at:時間不合法(${key})`);
            arm(String(key), time - now(), time, 0, fn);
        },

        // 週期:每 ms 呼叫一次(每次做完才排下一次,誤差不累積)
        every(ms, key, fn) {
            if (typeof fn !== 'function') throw fail('VALIDATION', 'schedule.every:必須提供函數');
            if (!(ms > 0)) throw fail('VALIDATION', `schedule.every:間隔必須大於 0(${key})`);
            arm(String(key), ms, now() + ms, ms, fn);
        },

        cancel(key) {
            const job = jobs.get(String(key));
            if (!job) return false;
            clearTimer(job.timer);
            jobs.delete(String(key));
            return true;
        },

        // 觀測用:已排程的工作(鍵與下次時間)
        list() {
            return [...jobs].map(([key, job]) => ({ key, at: job.at, every: job.every }));
        },

        // 關機:清掉全部計時器
        stop() {
            for (const job of jobs.values()) clearTimer(job.timer);
            jobs.clear();
        }
    };
    return schedule;
}

// 內核服務的形狀:沒有啟動程序,關機時清掉計時器(排在插件卸載之後)
export function scheduleService(options) {
    const schedule = createSchedule(options);
    return { instance: schedule, dispose: () => schedule.stop() };
}
