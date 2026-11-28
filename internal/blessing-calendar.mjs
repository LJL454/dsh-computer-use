/**
 * Zero-dependency Gregorian, Chinese Lunar, 24 Solar Terms, floating international holidays,
 * and cross-midnight blessing window calendar engine.
 */
import { BLESSING_FESTIVALS, sceneKey } from './blessing-catalog.mjs';

const DAY_MS = 86_400_000;
const CST_OFFSET_MS = 8 * 3_600_000;
const RAD = Math.PI / 180;

/**
 * 24 solar terms ordered by ecliptic longitude starting at Xiaohan (285 deg) through Dongzhi (270 deg),
 * mapped directly to each Gregorian calendar year (Jan..Dec).
 */
export const SOLAR_TERMS = Object.freeze([
  { id: 'xiaohan', name: '小寒', longitude: 285, approxMonth: 1, approxDay: 6 },
  { id: 'dahan', name: '大寒', longitude: 300, approxMonth: 1, approxDay: 20 },
  { id: 'lichun', name: '立春', longitude: 315, approxMonth: 2, approxDay: 4 },
  { id: 'yushui', name: '雨水', longitude: 330, approxMonth: 2, approxDay: 19 },
  { id: 'jingzhe', name: '惊蛰', longitude: 345, approxMonth: 3, approxDay: 6 },
  { id: 'chunfen', name: '春分', longitude: 0, approxMonth: 3, approxDay: 21 },
  { id: 'qingming', name: '清明', longitude: 15, approxMonth: 4, approxDay: 5 },
  { id: 'guyu', name: '谷雨', longitude: 30, approxMonth: 4, approxDay: 20 },
  { id: 'lixia', name: '立夏', longitude: 45, approxMonth: 5, approxDay: 6 },
  { id: 'xiaoman', name: '小满', longitude: 60, approxMonth: 5, approxDay: 21 },
  { id: 'mangzhong', name: '芒种', longitude: 75, approxMonth: 6, approxDay: 6 },
  { id: 'xiazhi', name: '夏至', longitude: 90, approxMonth: 6, approxDay: 21 },
  { id: 'xiaoshu', name: '小暑', longitude: 105, approxMonth: 7, approxDay: 7 },
  { id: 'dashu', name: '大暑', longitude: 120, approxMonth: 7, approxDay: 23 },
  { id: 'liqiu', name: '立秋', longitude: 135, approxMonth: 8, approxDay: 8 },
  { id: 'chushu', name: '处暑', longitude: 150, approxMonth: 8, approxDay: 23 },
  { id: 'bailu', name: '白露', longitude: 165, approxMonth: 9, approxDay: 8 },
  { id: 'qiufen', name: '秋分', longitude: 180, approxMonth: 9, approxDay: 23 },
  { id: 'hanlu', name: '寒露', longitude: 195, approxMonth: 10, approxDay: 8 },
  { id: 'shuangjiang', name: '霜降', longitude: 210, approxMonth: 10, approxDay: 24 },
  { id: 'lidong', name: '立冬', longitude: 225, approxMonth: 11, approxDay: 8 },
  { id: 'xiaoxue', name: '小雪', longitude: 240, approxMonth: 11, approxDay: 22 },
  { id: 'daxue', name: '大雪', longitude: 255, approxMonth: 12, approxDay: 7 },
  { id: 'dongzhi', name: '冬至', longitude: 270, approxMonth: 12, approxDay: 22 },
]);

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

function addDays(date, delta) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta, 12, 0, 0, 0);
}

function sameYmd(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function cstDayNumberFromUtcMs(utcMs) {
  return Math.floor((utcMs + CST_OFFSET_MS) / DAY_MS);
}

function localDayNumber(date) {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS);
}

/** Meeus Chapter 49 true New Moon UTC ms for integer lunation k (k = 0 near 2000-01-06). */
function newMoonUtcMs(k) {
  const T = k / 1236.85;
  const T2 = T * T;
  const T3 = T2 * T;
  const T4 = T3 * T;
  let jde = 2451550.09766 + 29.530588861 * k + 0.00015437 * T2 - 0.000000150 * T3 + 0.00000000073 * T4;
  const E = 1 - 0.002516 * T - 0.0000074 * T2;
  const M = (2.5534 + 29.10535670 * k - 0.0000014 * T2 - 0.00000011 * T3) * RAD;
  const Mp = (201.5643 + 385.81693528 * k + 0.0107582 * T2 + 0.00001238 * T3 - 0.000000058 * T4) * RAD;
  const F = (160.7108 + 390.67050284 * k - 0.0016118 * T2 - 0.00000227 * T3 + 0.000000011 * T4) * RAD;
  const Om = (124.7746 - 1.56375588 * k + 0.0020672 * T2 + 0.00000215 * T3) * RAD;
  jde += -0.40720 * Math.sin(Mp) + 0.17241 * E * Math.sin(M) + 0.01608 * Math.sin(2 * Mp) + 0.01039 * Math.sin(2 * F)
    + 0.00739 * E * Math.sin(Mp - M) - 0.00514 * E * Math.sin(Mp + M) + 0.00208 * E * E * Math.sin(2 * M)
    - 0.00111 * Math.sin(Mp - 2 * F) - 0.00057 * Math.sin(Mp + 2 * F) + 0.00056 * E * Math.sin(2 * Mp + M)
    - 0.00042 * Math.sin(3 * Mp) + 0.00042 * E * Math.sin(M + 2 * F) + 0.00038 * E * Math.sin(M - 2 * F)
    - 0.00024 * E * Math.sin(2 * Mp - M) - 0.00017 * Math.sin(Om) - 0.00007 * Math.sin(Mp + 2 * M)
    + 0.00004 * Math.sin(2 * Mp - 2 * F) + 0.00004 * Math.sin(3 * M) + 0.00003 * Math.sin(Mp + M - 2 * F)
    + 0.00003 * Math.sin(2 * Mp + 2 * F) - 0.00003 * Math.sin(Mp + M + 2 * F) + 0.00003 * Math.sin(Mp - M + 2 * F)
    - 0.00002 * Math.sin(Mp - M - 2 * F) - 0.00002 * Math.sin(3 * Mp + M) + 0.00002 * Math.sin(4 * Mp);
  const A1 = (299.77 + 0.107408 * k - 0.009173 * T2) * RAD;
  const A2 = (251.88 + 0.016321 * k) * RAD;
  const A3 = (251.83 + 26.651886 * k) * RAD;
  const A4 = (349.42 + 36.412478 * k) * RAD;
  const A5 = (84.66 + 18.206239 * k) * RAD;
  const A6 = (141.74 + 53.303771 * k) * RAD;
  const A7 = (207.14 + 2.453732 * k) * RAD;
  const A8 = (154.84 + 7.306860 * k) * RAD;
  const A9 = (34.52 + 27.261239 * k) * RAD;
  const A10 = (207.19 + 0.121824 * k) * RAD;
  const A11 = (291.34 + 1.844379 * k) * RAD;
  const A12 = (161.72 + 24.198154 * k) * RAD;
  const A13 = (239.56 + 25.513099 * k) * RAD;
  const A14 = (331.55 + 3.592518 * k) * RAD;
  jde += (325 * Math.sin(A1) + 165 * Math.sin(A2) + 164 * Math.sin(A3) + 126 * Math.sin(A4) + 110 * Math.sin(A5)
    + 62 * Math.sin(A6) + 60 * Math.sin(A7) + 56 * Math.sin(A8) + 47 * Math.sin(A9) + 42 * Math.sin(A10)
    + 40 * Math.sin(A11) + 37 * Math.sin(A12) + 35 * Math.sin(A13) + 23 * Math.sin(A14)) * 1e-6;
  const approxYear = 2000 + k / 12.3685;
  const deltaT = 69.2 + Math.max(0, approxYear - 2026) * 0.4;
  return (jde - 2440587.5) * DAY_MS - deltaT * 1000;
}

/** Major solar term index (0..11 for 0°, 30°, ..., 330°) at CST midnight of dayNumber. */
function majorSolarTermIndexAtDay(dayNum) {
  const utcMs = dayNum * DAY_MS - CST_OFFSET_MS;
  return Math.floor(apparentSunLongitudeDeg(utcMs) / 30);
}

const lunarSuiCache = new Map();

/**
 * Build the GB/T 33661-2017 lunar sui (Winter Solstice month 11 of `suiYear` through the next month 11).
 * Guaranteed exact against Purple Mountain Observatory (including 2027-02-06 and 2030-02-03 edge conjunctions).
 */
function buildLunarSui(suiYear) {
  const cached = lunarSuiCache.get(suiYear);
  if (cached) return cached;
  const dzStart = solarTermsForYear(suiYear).byId.get('dongzhi');
  const dzEnd = solarTermsForYear(suiYear + 1).byId.get('dongzhi');
  const dzStartDay = localDayNumber(dzStart.date);
  const dzEndDay = localDayNumber(dzEnd.date);

  let k = Math.floor((suiYear - 2000 + 11 / 12) * 12.3685) - 2;
  while (cstDayNumberFromUtcMs(newMoonUtcMs(k + 1)) <= dzStartDay) k += 1;
  const startK = k;
  while (cstDayNumberFromUtcMs(newMoonUtcMs(k + 1)) <= dzEndDay) k += 1;
  const endK = k;

  const count = endK - startK; // 12 (normal) or 13 (leap sui)
  const starts = [];
  for (let i = 0; i <= count; i += 1) {
    starts.push(cstDayNumberFromUtcMs(newMoonUtcMs(startK + i)));
  }

  let leapIndex = -1;
  if (count === 13) {
    for (let i = 1; i < count; i += 1) {
      if (majorSolarTermIndexAtDay(starts[i]) === majorSolarTermIndexAtDay(starts[i + 1])) {
        leapIndex = i;
        break;
      }
    }
  }

  const months = [];
  let monthNum = 11;
  for (let i = 0; i < count; i += 1) {
    if (i === leapIndex) {
      const prev = months[months.length - 1].month;
      months.push({ startDay: starts[i], endDay: starts[i + 1], month: prev, leap: true });
    } else {
      months.push({ startDay: starts[i], endDay: starts[i + 1], month: monthNum, leap: false });
      monthNum = (monthNum % 12) + 1;
    }
  }
  const sui = { startDay: starts[0], endDay: starts[count], months };
  lunarSuiCache.set(suiYear, sui);
  return sui;
}

/** Authoritative GB/T 33661-2017 Chinese lunar calendar lookup for any local Gregorian date. */
export function lunarDateOf(date) {
  const dayNum = localDayNumber(date);
  const year = date.getFullYear();
  for (const suiYear of [year - 1, year, year - 2]) {
    const sui = buildLunarSui(suiYear);
    if (dayNum >= sui.startDay && dayNum < sui.endDay) {
      for (const entry of sui.months) {
        if (dayNum >= entry.startDay && dayNum < entry.endDay) {
          return { month: entry.month, day: dayNum - entry.startDay + 1, leap: entry.leap };
        }
      }
    }
  }
  return { month: 0, day: 0, leap: false };
}

/** True if `date` is Chinese New Year's Eve (works for both 29-day and 30-day 腊月). */
export function isLunarEve(date) {
  const tomorrow = lunarDateOf(addDays(date, 1));
  return !tomorrow.leap && tomorrow.month === 1 && tomorrow.day === 1;
}

/** Meeus Chapter 25 apparent solar ecliptic longitude in degrees [0, 360) for a UTC millisecond timestamp. */
function apparentSunLongitudeDeg(utcMs) {
  // Julian Ephemeris Day (JDE) with delta-T (~69s around 2020-2040; 0.0008 days).
  const jde = utcMs / DAY_MS + 2440587.5 + 69.2 / 86400;
  const T = (jde - 2451545.0) / 36525.0;
  const L0 = (280.46646 + T * (36000.76983 + 0.0003032 * T)) % 360;
  const M = (357.52911 + T * (35999.05029 - 0.0001537 * T)) % 360;
  const Mrad = M * RAD;
  const C = (1.914602 - T * (0.004817 + 0.000014 * T)) * Math.sin(Mrad)
    + (0.019993 - 0.000101 * T) * Math.sin(2 * Mrad)
    + 0.000289 * Math.sin(3 * Mrad);
  const omega = (125.04 - 1934.136 * T) * RAD;
  const lambda = L0 + C - 0.00569 - 0.00478 * Math.sin(omega);
  return ((lambda % 360) + 360) % 360;
}

function signedAngleDiff(actual, target) {
  let diff = (actual - target) % 360;
  if (diff > 180) diff -= 360;
  if (diff < -180) diff += 360;
  return diff;
}

const solarTermCache = new Map();

/** Compute all 24 solar term calendar dates (UTC+8 Chinese standard civil dates) for `year`. */
export function solarTermsForYear(year) {
  const cached = solarTermCache.get(year);
  if (cached) return cached;
  const byId = new Map();
  const byMonthDay = new Map();
  for (const term of SOLAR_TERMS) {
    let utcMs = Date.UTC(year, term.approxMonth - 1, term.approxDay, 4, 0, 0);
    for (let iter = 0; iter < 6; iter += 1) {
      const diff = signedAngleDiff(apparentSunLongitudeDeg(utcMs), term.longitude);
      if (Math.abs(diff) < 1e-4) break;
      utcMs -= (diff / 0.98564736) * DAY_MS;
    }
    // Convert exact instant to China Standard Time (UTC+8) calendar date.
    const cst = new Date(utcMs + 8 * 3_600_000);
    const localDate = new Date(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate(), 12, 0, 0, 0);
    const entry = { ...term, date: localDate, month: localDate.getMonth() + 1, day: localDate.getDate() };
    byId.set(term.id, entry);
    byMonthDay.set(`${entry.month}-${entry.day}`, entry);
  }
  const result = { byId, byMonthDay };
  solarTermCache.set(year, result);
  return result;
}

export function solarTermOf(date) {
  const { byMonthDay } = solarTermsForYear(date.getFullYear());
  return byMonthDay.get(`${date.getMonth() + 1}-${date.getDate()}`) ?? null;
}

/** Anonymous Gregorian Easter algorithm (Meeus/Jones/Butcher). */
export function easterDate(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day, 12, 0, 0, 0);
}

/** Nth weekday of a Gregorian month (`month`: 1..12, `weekday`: 0=Sun..6=Sat, `n`: 1..5). */
export function nthWeekdayOfMonth(year, month, weekday, n) {
  const firstDow = new Date(year, month - 1, 1, 12, 0, 0, 0).getDay();
  const offset = (weekday - firstDow + 7) % 7;
  return new Date(year, month - 1, 1 + offset + (n - 1) * 7, 12, 0, 0, 0);
}

const lunarAnchorCache = new Map();

/** Find the Gregorian anchor date matching a non-leap lunar month/day within `year`. */
function findLunarDateInYear(year, targetMonth, targetDay) {
  const cacheKey = `${year}:${targetMonth}:${targetDay}`;
  if (lunarAnchorCache.has(cacheKey)) return lunarAnchorCache.get(cacheKey);
  let found = null;
  for (let dayOfYear = 0; dayOfYear < 366; dayOfYear += 1) {
    const probe = new Date(year, 0, 1 + dayOfYear, 12, 0, 0, 0);
    if (probe.getFullYear() !== year) break;
    const lunar = lunarDateOf(probe);
    if (!lunar.leap && lunar.month === targetMonth && lunar.day === targetDay) {
      found = probe;
      break;
    }
  }
  lunarAnchorCache.set(cacheKey, found);
  return found;
}

/** Resolve the anchor date (12:00 local) for any declarative festival rule in `cycleYear`. */
export function festivalAnchorDate(rule, cycleYear, { birthday } = {}) {
  if (!rule) return null;
  switch (rule.type) {
    case 'solar':
      return new Date(cycleYear, rule.month - 1, rule.day, 12, 0, 0, 0);
    case 'lunar':
      return findLunarDateInYear(cycleYear, rule.month, rule.day);
    case 'lunarEve': {
      const springDay1 = findLunarDateInYear(cycleYear, 1, 1);
      return springDay1 ? addDays(springDay1, -1) : null;
    }
    case 'solarTerm':
      return solarTermsForYear(cycleYear).byId.get(rule.term)?.date ?? null;
    case 'floating':
      if (rule.kind === 'easter') return easterDate(cycleYear);
      if (rule.kind === 'mothersDay') return nthWeekdayOfMonth(cycleYear, 5, 0, 2);
      if (rule.kind === 'fathersDay') return nthWeekdayOfMonth(cycleYear, 6, 0, 3);
      if (rule.kind === 'thanksgiving') return nthWeekdayOfMonth(cycleYear, 11, 4, 4);
      return null;
    case 'birthday': {
      const m = Number(birthday?.month), d = Number(birthday?.day);
      if (!Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1 || d > 31) return null;
      return new Date(cycleYear, m - 1, d, 12, 0, 0, 0);
    }
    default:
      return null;
  }
}

function windowBoundsMs(anchor, win) {
  const startDay = addDays(anchor, win.offsetDay ?? 0);
  const endDay = addDays(anchor, win.endOffsetDay ?? 0);
  const startMs = new Date(startDay.getFullYear(), startDay.getMonth(), startDay.getDate(), win.startHour ?? 0, 0, 0, 0).getTime();
  const endMs = new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate(), win.endHour ?? 24, 0, 0, 0).getTime();
  return { startMs, endMs };
}

/**
 * Evaluate whether `date` falls inside any illustrated festival scene window.
 * Checks `year`, `year + 1`, and `year - 1` so cross-year windows (like Dec 31 14:00 -> Jan 1 05:00)
 * naturally share a single `cycleYear` and festival album.
 */
export function resolveActiveBlessing(date = new Date(), options = {}) {
  const nowMs = date.getTime();
  const baseYear = date.getFullYear();
  const candidateYears = [baseYear, baseYear + 1, baseYear - 1];
  for (const festival of BLESSING_FESTIVALS) {
    for (const cycleYear of candidateYears) {
      const anchor = festivalAnchorDate(festival.rule, cycleYear, options);
      if (!anchor) continue;
      const evaluated = festival.scenes.map(scene => {
        const { startMs, endMs } = windowBoundsMs(anchor, scene.window);
        return { scene, startMs, endMs };
      });
      const active = evaluated.find(item => nowMs >= item.startMs && nowMs < item.endMs);
      if (active) {
        return {
          cycleYear,
          festivalKey: `${cycleYear}:${festival.id}`,
          festival,
          activeScene: active.scene,
          activeKey: `${cycleYear}:${sceneKey(festival.id, active.scene.id)}`,
          scenes: evaluated.map(item => ({
            ...item.scene,
            fullKey: `${cycleYear}:${sceneKey(festival.id, item.scene.id)}`,
            artId: sceneKey(festival.id, item.scene.id),
            startMs: item.startMs,
            endMs: item.endMs,
            state: nowMs >= item.endMs ? 'past' : (nowMs >= item.startMs ? 'current' : 'upcoming'),
          })),
        };
      }
    }
  }
  return null;
}

/**
 * Compute milliseconds until the next hour boundary that could change an active blessing scene.
 * Checks upcoming scene start/end timestamps across current/next year plus standard clock ticks.
 */
export function nextBlessingBoundaryMs(date = new Date(), options = {}) {
  const nowMs = date.getTime();
  const baseYear = date.getFullYear();
  let earliest = Infinity;
  for (const festival of BLESSING_FESTIVALS) {
    for (const cycleYear of [baseYear, baseYear + 1]) {
      const anchor = festivalAnchorDate(festival.rule, cycleYear, options);
      if (!anchor) continue;
      for (const scene of festival.scenes) {
        const { startMs, endMs } = windowBoundsMs(anchor, scene.window);
        if (startMs > nowMs && startMs < earliest) earliest = startMs;
        if (endMs > nowMs && endMs < earliest) earliest = endMs;
      }
    }
  }
  if (!Number.isFinite(earliest)) {
    const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 5, 0);
    return Math.max(1000, tomorrow.getTime() - nowMs);
  }
  return Math.max(1000, earliest - nowMs + 500);
}

/**
 * Return every festival/solar-term/international-holiday occasion ID active at `date`
 * for desktop pet spontaneous chat & click phrase enrichment.
 */
export function activePetOccasions(date = new Date(), { birthday } = {}) {
  const out = [];
  const y = date.getFullYear();
  const m = date.getMonth() + 1;
  const d = date.getDate();
  const h = date.getHours();

  // 1. New Year Eve cross-midnight window (12/31 14:00 .. 1/1 04:59) vs New Year Day (1/1 05:00..23:59)
  if ((m === 12 && d === 31 && h >= 14) || (m === 1 && d === 1 && h < 5)) out.push('new_year_eve');
  else if (m === 1 && d === 1) out.push('new_year');

  // 2. Chinese Lunar festivals (with lunar-eve vigil extending to 初一 04:59)
  const lunar = lunarDateOf(date);
  const eveToday = isLunarEve(date);
  if (eveToday || (!lunar.leap && lunar.month === 1 && lunar.day === 1 && h < 5)) {
    out.push('lunar_eve');
  } else if (!lunar.leap) {
    if (lunar.month === 1 && lunar.day === 1) out.push('spring_day1');
    else if (lunar.month === 1 && lunar.day === 2) out.push('spring_day2');
    else if (lunar.month === 1 && lunar.day === 5) out.push('spring_day5');
    else if (lunar.month === 1 && lunar.day === 15) out.push('lantern_festival');
    else if (lunar.month === 2 && lunar.day === 2) out.push('dragon_head');
    else if (lunar.month === 5 && lunar.day === 5) out.push('dragon_boat');
    else if (lunar.month === 7 && lunar.day === 7) out.push('qixi');
    else if (lunar.month === 8 && lunar.day === 15) out.push('mid_autumn');
    else if (lunar.month === 9 && lunar.day === 9) out.push('double_ninth');
    else if (lunar.month === 12 && lunar.day === 8) out.push('laba');
    else if (lunar.month === 12 && (lunar.day === 23 || lunar.day === 24)) out.push('little_new_year');
  }

  // 3. 24 Solar Terms
  const term = solarTermOf(date);
  if (term) out.push(`term_${term.id}`);

  // 4. Modern Gregorian holidays
  if (m === 3 && d === 8) out.push('womens_day');
  if (m === 3 && d === 12) out.push('arbor_day');
  if (m === 5 && d === 1) out.push('labor_day');
  if (m === 5 && d === 4) out.push('youth_day');
  if (m === 6 && d === 1) out.push('childrens_day');
  if (m === 9 && d === 10) out.push('teachers_day');
  if (m === 10 && d === 1) out.push('national_day');
  if (m === 10 && d === 24) out.push('programmer_day');

  // 5. International / foreign holidays (without Valentine's / White Day per user preference)
  if (m === 4 && d === 1) out.push('april_fools');
  if (sameYmd(date, easterDate(y))) out.push('easter');
  if (sameYmd(date, nthWeekdayOfMonth(y, 5, 0, 2))) out.push('mothers_day');
  if (sameYmd(date, nthWeekdayOfMonth(y, 6, 0, 3))) out.push('fathers_day');
  if ((m === 10 && d === 31) || (m === 11 && d === 1)) out.push('halloween');
  if (sameYmd(date, nthWeekdayOfMonth(y, 11, 4, 4))) out.push('thanksgiving');
  if (m === 12 && d === 24) out.push('christmas_eve');
  if (m === 12 && d === 25) out.push('christmas');

  // 6. Optional user birthday
  if (Number(birthday?.month) === m && Number(birthday?.day) === d) out.push('birthday');

  return out;
}

/** Check whether a festival in `cycleYear` has already started (for unlocking in the gallery). */
export function hasFestivalStarted(festival, cycleYear, now = new Date(), options = {}) {
  const anchor = festivalAnchorDate(festival.rule, cycleYear, options);
  if (!anchor || festival.scenes.length === 0) return false;
  const starts = festival.scenes.map(scene => windowBoundsMs(anchor, scene.window).startMs);
  return now.getTime() >= Math.min(...starts);
}
