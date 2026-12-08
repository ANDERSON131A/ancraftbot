// next.mjs — 排程公告的時間計算(純函式):某個牆面時間(YYYY-MM-DDTHH:mm)在某個時區的下一個發布時刻。
// 「一天」依伺服器設定的時區;每天/每週的重複以該時區的牆面時間為準(跨日光節約也對準同一個幾點幾分)

const fieldOf = (timeZone, ts, type) =>
    Number(new Intl.DateTimeFormat('en', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date(ts)).find(part => part.type === type).value);

// 某個瞬間在某時區的 UTC 位移(毫秒):當地牆面時間當 UTC 讀 − 瞬間本身
export function tzOffset(ts, timeZone) {
    return Date.UTC(
        fieldOf(timeZone, ts, 'year'), fieldOf(timeZone, ts, 'month') - 1, fieldOf(timeZone, ts, 'day'),
        fieldOf(timeZone, ts, 'hour'), fieldOf(timeZone, ts, 'minute')
    ) - ts;
}

// 牆面時間 → 時區裡的瞬間(先猜 UTC,再用當地位移修正;兩輪涵蓋位移跳動)
export function wallTime(year, month, day, hour, minute, timeZone) {
    let ts = Date.UTC(year, month - 1, day, hour, minute);
    for (let round = 0; round < 2; round++) ts = Date.UTC(year, month - 1, day, hour, minute) - tzOffset(ts, timeZone);
    return ts;
}

const WHEN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
// 格式正確而且是真的存在的時間(Date.UTC 會把 13 月 40 日自動進位,要檢查回來的值)
export const isWhen = value => {
    const match = WHEN.exec(String(value ?? ''));
    if (!match) return false;
    const [year, month, day, hour, minute] = match.slice(1).map(Number);
    const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
    return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1
        && check.getUTCDate() === day && check.getUTCHours() === hour && check.getUTCMinutes() === minute;
};

const advanceDay = date => {
    const next = new Date(Date.UTC(date.year, date.month - 1, date.day) + 24 * 60 * 60 * 1000);
    return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
};

// 下一次發布的瞬間(epoch 毫秒)。once:牆面時間過了就是 null(過去);
// daily/weekly:從指定的牆面時間往後找,直到落在未來(weekly 的 weekday 以該時區的星期為準,0 = 週日)。
// 找不到(超過約 8 年,理論上到不了)回 null
export function nextAt({ when, repeat = 'once', weekday = null, timezone }, now = Date.now()) {
    if (!isWhen(when)) return null;
    const match = WHEN.exec(String(when));
    const [year, month, day, hour, minute] = match.slice(1).map(Number);
    if (repeat === 'once') {
        const ts = wallTime(year, month, day, hour, minute, timezone);
        return ts > now ? ts : null;
    }
    let date = { year, month, day };
    for (let guard = 0; guard < 3000; guard++) {
        const ts = wallTime(date.year, date.month, date.day, hour, minute, timezone);
        const local = ts + tzOffset(ts, timezone);
        if (ts > now && (repeat !== 'weekly' || new Date(local).getUTCDay() === Number(weekday))) return ts;
        date = advanceDay(date);
    }
    return null;
}
