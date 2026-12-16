// timeParse.js
//
// Turns what someone typed ("in 2h30m", "tomorrow 18:00", "friday 9am",
// "2026-12-25 09:00", "25 dec 18:00") into a moment in time, for alarms.
//
// Clock times are read in the server's timezone (set with /alarm timezone; UTC by
// default, which is the game's clock) unless the text says "UTC" / "GMT".
// Everything is stored as an exact UTC timestamp, so a restart or a timezone
// change later never moves an alarm that is already set.

const { parseDuration, UserInputError, UNITS } = require("../channelTools/duration");

const MIN_SECONDS = 10;
const MAX_SECONDS = 2 * 365 * 86400; // two years ahead
const MINUTE = 60000;
const DAY = 86400000;

const EXAMPLES = "Examples: `in 2h`, `45m`, `tomorrow 18:00`, `friday 9am`, `2026-12-25 09:00`, `25 dec 18:00`.";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const monthIndex = (word) => MONTHS.indexOf(String(word).slice(0, 3));
const weekdayIndex = (word) => WEEKDAYS.indexOf(String(word).slice(0, 3));

// Clock fields (in the chosen timezone) -> exact UTC milliseconds.
function toUtc(y, m, d, hour, minute, offsetMinutes) {
  return Date.UTC(y, m, d, hour, minute) - offsetMinutes * MINUTE;
}

// The calendar fields of a UTC moment as seen in the chosen timezone.
function localFields(ms, offsetMinutes) {
  const shifted = new Date(ms + offsetMinutes * MINUTE);
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth(), d: shifted.getUTCDate(), dow: shifted.getUTCDay(), hour: shifted.getUTCHours(), minute: shifted.getUTCMinutes() };
}

function validDate(y, m, d) {
  const probe = new Date(Date.UTC(y, m, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m && probe.getUTCDate() === d;
}

// Returns { at (UTC ms), assumedTime } or throws UserInputError.
function parseWhen(input, { now = Date.now(), offsetMinutes = 0 } = {}) {
  let text = String(input ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!text) throw new UserInputError(`When should it go off? ${EXAMPLES}`);

  let offset = offsetMinutes;
  if (/\b(utc|gmt)\b/.test(text)) {
    offset = 0;
    text = text.replace(/\b(utc|gmt)\b/g, "").replace(/\s+/g, " ").trim();
  }
  text = text.replace(/^(in|after)\s+/, "");

  const check = (at, assumedTime = false) => {
    if (at < now + MIN_SECONDS * 1000) throw new UserInputError("That time has already passed (or is too close). Pick a time in the future.");
    if (at > now + MAX_SECONDS * 1000) throw new UserInputError("Alarms can be set at most 2 years ahead.");
    return { at, assumedTime };
  };

  // 1) a length of time: "2h30m", "45 minutes", "1w"
  const pairs = [...text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)];
  const leftover = text.replace(/(\d+(?:\.\d+)?)\s*([a-z]+)/g, " ").replace(/\band\b|[,\s]/g, "");
  if (pairs.length > 0 && leftover === "" && pairs.every((p) => UNITS[p[2]])) {
    const seconds = parseDuration(text, { min: MIN_SECONDS, max: MAX_SECONDS });
    return check(now + seconds * 1000);
  }

  // 2) a time of day: "18:00", "6pm", "6:30 pm" (optionally "at")
  let hour = null;
  let minute = 0;
  const clock = /\b(?:at\s+)?(\d{1,2}):(\d{2})\s*(am|pm)?\b/.exec(text) || /\b(?:at\s+)?(\d{1,2})\s*(am|pm)\b/.exec(text);
  if (clock) {
    const hasMinutes = clock[2] !== undefined && /^\d{2}$/.test(clock[2]);
    hour = Number(clock[1]);
    minute = hasMinutes ? Number(clock[2]) : 0;
    const meridiem = hasMinutes ? clock[3] : clock[2];
    if (meridiem) {
      if (hour < 1 || hour > 12) throw new UserInputError(`"${clock[0].trim()}" isn't a valid time.`);
      hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
    }
    if (hour > 23 || minute > 59) throw new UserInputError(`"${clock[0].trim()}" isn't a valid time.`);
    text = text.replace(clock[0], " ").replace(/\s+/g, " ").trim();
  }

  const nowLocal = localFields(now, offset);
  const atLocal = (y, m, d, h, mi) => toUtc(y, m, d, h, mi, offset);

  // 3) the date part
  const rest = text.replace(/\bat\b/g, "").replace(/\s+/g, " ").trim();
  let match;
  if (rest === "" ) {
    if (hour === null) throw new UserInputError(`I couldn't read "${input}" as a time. ${EXAMPLES}`);
    let at = atLocal(nowLocal.y, nowLocal.m, nowLocal.d, hour, minute);
    if (at <= now + MIN_SECONDS * 1000) at += DAY; // "18:00" after 18:00 means tomorrow
    return check(at);
  }
  const base = (offsetDays) => {
    const day = new Date(Date.UTC(nowLocal.y, nowLocal.m, nowLocal.d + offsetDays));
    return { y: day.getUTCFullYear(), m: day.getUTCMonth(), d: day.getUTCDate() };
  };
  const h = hour === null ? 9 : hour;
  const assumed = hour === null;

  if (rest === "today" || rest === "tomorrow") {
    const day = base(rest === "today" ? 0 : 1);
    return check(atLocal(day.y, day.m, day.d, h, minute), assumed);
  }
  if ((match = /^(?:next |this )?(mon|tue|wed|thu|fri|sat|sun)[a-z]*$/.exec(rest))) {
    const target = weekdayIndex(match[1]);
    let ahead = (target - nowLocal.dow + 7) % 7;
    let day = base(ahead);
    if (atLocal(day.y, day.m, day.d, h, minute) <= now + MIN_SECONDS * 1000) {
      ahead += 7;
      day = base(ahead);
    }
    return check(atLocal(day.y, day.m, day.d, h, minute), assumed);
  }
  if ((match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(rest))) {
    const [y, m, d] = [Number(match[1]), Number(match[2]) - 1, Number(match[3])];
    if (!validDate(y, m, d)) throw new UserInputError(`"${rest}" isn't a real date.`);
    return check(atLocal(y, m, d, h, minute), assumed);
  }
  // "25 dec", "25 dec 2026", "dec 25", "december 25 2026"
  const dayMonth = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]{3,9})(?: (\d{4}))?$/.exec(rest);
  const monthDay = /^([a-z]{3,9}) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(rest);
  if (dayMonth || monthDay) {
    const d = Number(dayMonth ? dayMonth[1] : monthDay[2]);
    const m = monthIndex(dayMonth ? dayMonth[2] : monthDay[1]);
    const explicitYear = (dayMonth ? dayMonth[3] : monthDay[3]) ? Number(dayMonth ? dayMonth[3] : monthDay[3]) : null;
    if (m < 0) {
      const word = dayMonth ? dayMonth[2] : monthDay[1];
      if (/^(year|years|yr|yrs|month|months|mo)$/.test(word)) {
        throw new UserInputError("Months and years aren't supported as a length of time. Use days or weeks (e.g. `90d`), or give a date like `2027-03-01 09:00`.");
      }
      throw new UserInputError(`I don't know the month in "${rest}". ${EXAMPLES}`);
    }
    let y = explicitYear ?? nowLocal.y;
    if (!validDate(y, m, d)) throw new UserInputError(`"${rest}" isn't a real date.`);
    let at = atLocal(y, m, d, h, minute);
    if (!explicitYear && at <= now + MIN_SECONDS * 1000) {
      y += 1; // "25 dec" after 25 December means next year
      if (!validDate(y, m, d)) throw new UserInputError(`"${rest}" isn't a real date.`);
      at = atLocal(y, m, d, h, minute);
    }
    return check(at, assumed);
  }
  throw new UserInputError(`I couldn't read "${input}" as a time. ${EXAMPLES}`);
}

// --- repeating alarms ----------------------------------------------------------------------

const REPEATS = { daily: "daily", weekly: "weekly", monthly: "monthly" };

// The first occurrence of a repeating alarm that is after `after`.
function nextOccurrence(at, repeat, after, offsetMinutes = 0) {
  if (repeat === "daily" || repeat === "weekly") {
    const step = repeat === "daily" ? DAY : 7 * DAY;
    if (at > after) return at;
    return at + Math.ceil((after - at + 1) / step) * step;
  }
  if (repeat === "monthly") {
    const start = localFields(at, offsetMinutes);
    let n = 0;
    let candidate = at;
    while (candidate <= after && n < 1200) {
      n += 1;
      const monthTotal = start.m + n;
      const y = start.y + Math.floor(monthTotal / 12);
      const m = monthTotal % 12;
      const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      candidate = toUtc(y, m, Math.min(start.d, lastDay), start.hour, start.minute, offsetMinutes);
    }
    return candidate;
  }
  return null;
}

// "Fri 25 Dec 2026, 18:00 (UTC+1)" - used where a Discord timestamp can't be.
function formatLocal(ms, offsetMinutes = 0) {
  const f = localFields(ms, offsetMinutes);
  const pad = (n) => String(n).padStart(2, "0");
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const zone = `UTC${sign}${Math.floor(abs / 60)}${abs % 60 ? `:${pad(abs % 60)}` : ""}`;
  return `${WEEKDAYS[f.dow].replace(/^./, (c) => c.toUpperCase())} ${f.d} ${MONTHS[f.m].replace(/^./, (c) => c.toUpperCase())} ${f.y}, ${pad(f.hour)}:${pad(f.minute)} (${zone})`;
}

module.exports = { parseWhen, nextOccurrence, formatLocal, localFields, toUtc, REPEATS, EXAMPLES, UserInputError, MIN_SECONDS, MAX_SECONDS };
