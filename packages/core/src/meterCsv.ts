/**
 * Reads hourly or 15-minute consumption exported from a Polish grid operator's
 * customer portal (TAURON eLicznik, Energa Mój Licznik, PGE eBOK, Enea, Stoen)
 * or from CSIRE. Every operator uses its own layout and none publishes a
 * spec, so instead of one parser per operator this detects the shape:
 *
 *  - "long": one row per reading — a date (with or without a time), an
 *    optional separate time or hour-number column, and a kWh column;
 *  - "wide": one row per day — a date and 23–25 hourly or 92–100
 *    quarter-hour value columns in clock order.
 *
 * Handles `;`, `,` and tab separators, decimal commas, metadata lines above
 * the header, hour-ending stamps ("01:00" … "24:00"), Wh vs kWh, prosumer
 * files with exported energy (dropped), and Polish daylight-saving days.
 * Times are wall-clock Europe/Warsaw. Everything runs on the device.
 */
import type { HourUse } from './tariffs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export class MeterCsvError extends Error {}

export type TimeConvention = 'start' | 'end';

export interface MeterParseOptions {
  /** Column index to read kWh from, overriding detection (long format only). */
  valueColumn?: number;
  /** Whether stamps mark the start or the end of each interval, overriding detection. */
  timeConvention?: TimeConvention;
}

export interface MeterParseResult {
  /** Consumption per hour (hour start, UTC ms), sorted, gaps left out. */
  usage: HourUse[];
  format: 'long' | 'wide';
  /** Header cells (or "Kolumna N" when the file has no header). */
  columns: string[];
  /** Numeric columns the user may pick as the value column (long format). */
  valueCandidates: number[];
  valueColumn?: number;
  intervalMinutes: number;
  timeConvention: TimeConvention;
  totalKwh: number;
  /** First and last covered hour (UTC ms, hour starts). */
  from: number;
  to: number;
  days: number;
  /** Share of hours between `from` and `to` that have a reading. */
  coverage: number;
  /** Rows dropped as exported energy (prosumers). */
  exportRows: number;
  skippedRows: number;
  warnings: string[];
}

// ── Warsaw wall clock ───────────────────────────────────────────────────────

/** Last Sunday of a month at 01:00 UTC — when EU clocks change. */
function changeover(year: number, month: number): number {
  const last = new Date(Date.UTC(year, month, 0));
  return Date.UTC(year, month - 1, last.getUTCDate() - last.getUTCDay(), 1);
}

/** UTC offset of Poland at an instant, in ms. */
export function warsawOffset(utcMs: number): number {
  const y = new Date(utcMs).getUTCFullYear();
  return utcMs >= changeover(y, 3) && utcMs < changeover(y, 10) ? 2 * HOUR : HOUR;
}

/** Instant of a Warsaw wall-clock time; the repeated autumn hour maps to its first occurrence. */
export function warsawToUtc(y: number, m: number, d: number, minutes: number): number {
  const wall = Date.UTC(y, m - 1, d) + minutes * MIN;
  const summer = wall - 2 * HOUR;
  return warsawOffset(summer) === 2 * HOUR ? summer : wall - HOUR;
}

/** Instant of local midnight starting the day. */
function warsawMidnight(y: number, m: number, d: number): number {
  return warsawToUtc(y, m, d, 0);
}

// ── Cells ───────────────────────────────────────────────────────────────────

function splitLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else quoted = !quoted;
    } else if (c === sep && !quoted) {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function pickSeparator(lines: string[]): string {
  const sample = lines.slice(0, 200);
  let best = ';';
  let bestScore = -1;
  for (const sep of [';', '\t', ',', '|']) {
    const counts = sample.map((l) => splitLine(l, sep).length).filter((n) => n > 1);
    if (counts.length === 0) continue;
    // Most frequent column count, weighted by how many lines share it.
    const freq = new Map<number, number>();
    for (const n of counts) freq.set(n, (freq.get(n) ?? 0) + 1);
    const [, rows] = [...freq].sort((a, b) => b[1] - a[1])[0]!;
    const score = rows + (sep === ';' ? 0.5 : 0); // ";" wins ties: "," is the decimal mark
    if (score > bestScore) {
      best = sep;
      bestScore = score;
    }
  }
  return best;
}

/** Parses "1 234,56", "1234.56", "0,5"; undefined for anything else. */
export function parseNumber(cell: string): number | undefined {
  let s = cell.replace(/[\s ']/g, '');
  if (!/^[-+]?[\d.,]+$/.test(s) || !/\d/.test(s)) return undefined;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    // The later mark is the decimal one; the other groups thousands.
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma > -1) {
    s = s.replace(',', '.');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

interface Stamp {
  y: number;
  m: number;
  d: number;
  /** Minutes after midnight, if the cell carries a time (1440 for "24:00"). */
  minutes?: number;
}

const DATE_RE =
  /^(?:(\d{4})[-./](\d{1,2})[-./](\d{1,2})|(\d{1,2})[-./](\d{1,2})[-./](\d{4}))(?:[ T]+(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

export function parseStamp(cell: string): Stamp | undefined {
  const m = DATE_RE.exec(cell.trim());
  if (!m) return undefined;
  const y = Number(m[1] ?? m[6]);
  const mo = Number(m[2] ?? m[5]);
  const d = Number(m[3] ?? m[4]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return undefined;
  if (m[7] === undefined) return { y, m: mo, d };
  const minutes = Number(m[7]) * 60 + Number(m[8]);
  return minutes > 1440 ? undefined : { y, m: mo, d, minutes };
}

/** "13:00", "13:00:00", "13:00-14:00", "13:00 - 14:00" → minutes of the first time. */
function parseClock(cell: string): number | undefined {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*[-–]\s*\d{1,2}:\d{2}(?::\d{2})?)?$/.exec(cell.trim());
  if (!m) return undefined;
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  return minutes > 1440 ? undefined : minutes;
}

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l');

/** Header hints. Accents may be lost when a Windows-1250 file is read as UTF-8, so match on stems. */
const IMPORT_HINT = /pob|zu.?y|import|a\+|1\.8\.|kwh|warto|energ|ilos|zuzy|consum/;
const EXPORT_HINT = /odda|eksport|export|a-|2\.8\.|produk|generac/;
const NOT_VALUE_HINT = /status|stan|licznik|numer|\bnr\b|kod|ppe|ppg|taryf|strefa|jakos|flag|odczyt/;
const TOTAL_HEADER = /suma|razem|total|dob[ay]/;
const HOUR_HEADER = /godz|hour|^h$|okres|przedzia/;
const END_HEADER = /\bdo\b|koniec|\bto\b|\bend\b/;

// ── Parser ──────────────────────────────────────────────────────────────────

interface Reading {
  ms: number;
  kwh: number;
}

export function parseMeterCsv(text: string, opts: MeterParseOptions = {}): MeterParseResult {
  const lines = text
    .replace(/^﻿/, '')
    .split(/\r\n|\n|\r/)
    .filter((l) => l.trim() !== '');
  if (lines.length < 2) throw new MeterCsvError('Plik jest pusty albo ma tylko jeden wiersz.');

  const sep = pickSeparator(lines);
  const rows = lines.map((l) => splitLine(l, sep));

  // First row with a date cell starts the data; the closest row above it with text is the header.
  const firstData = rows.findIndex((r) => r.some((c) => parseStamp(c)));
  if (firstData < 0) {
    throw new MeterCsvError(
      'Nie znalazłem w pliku dat. Potrzebny jest eksport danych godzinowych (CSV) z serwisu operatora.',
    );
  }
  const width = Math.max(...rows.slice(firstData, firstData + 50).map((r) => r.length));
  let header: string[] | undefined;
  for (let i = firstData - 1; i >= 0 && i >= firstData - 3; i--) {
    const r = rows[i]!;
    if (r.length >= Math.min(width, 2) && r.some((c) => /[a-ząćęłńóśźż]/i.test(c))) {
      header = r;
      break;
    }
  }
  const columns = Array.from(
    { length: width },
    (_, i) => header?.[i]?.replace(/^"|"$/g, '') || `Kolumna ${i + 1}`,
  );
  const hdr = columns.map(norm);
  const data = rows.slice(firstData).filter((r) => r.some((c) => parseStamp(c)));
  const sample = data.slice(0, 200);

  // Column roles from the sample.
  const share = (col: number, test: (c: string) => boolean) =>
    sample.filter((r) => r[col] !== undefined && r[col] !== '' && test(r[col]!)).length /
    Math.max(1, sample.filter((r) => r[col] !== undefined && r[col] !== '').length);
  const filled = (col: number) => sample.filter((r) => (r[col] ?? '') !== '').length / sample.length;

  const dateCols = columns
    .map((_, i) => i)
    .filter((i) => filled(i) > 0.5 && share(i, (c) => !!parseStamp(c)) > 0.9);
  const dateCol = dateCols[0];
  if (dateCol === undefined) throw new MeterCsvError('Nie znalazłem kolumny z datą pomiaru.');
  const numericCols = columns
    .map((_, i) => i)
    .filter(
      (i) => !dateCols.includes(i) && filled(i) > 0.3 && share(i, (c) => parseNumber(c) !== undefined) > 0.9,
    );

  const warnings: string[] = [];
  const dateHasTime = share(dateCol, (c) => parseStamp(c)?.minutes !== undefined) > 0.9;

  // Wide: a date per row and a block of hourly or quarter-hour values.
  const wideCols = numericCols.filter((i) => i > dateCol && !TOTAL_HEADER.test(hdr[i]!));
  const isWide = !dateHasTime && wideCols.length >= 23;
  if (isWide) {
    const perDay = wideCols.length >= 92 ? 96 : 24;
    const interval = (24 * 60) / perDay;
    const readings: Reading[] = [];
    let skipped = 0;
    for (const r of data) {
      const st = parseStamp(r[dateCol]!);
      if (!st) {
        skipped++;
        continue;
      }
      const midnight = warsawMidnight(st.y, st.m, st.d);
      const dayLength = warsawMidnight(st.y, st.m, st.d + 1) - midnight;
      let slot = 0;
      for (const col of wideCols) {
        const v = parseNumber(r[col] ?? '');
        // Elapsed time since local midnight, so 23- and 25-hour days line up without clock maths.
        const ms = midnight + slot * interval * MIN;
        slot++;
        if (v === undefined || ms >= midnight + dayLength) continue;
        readings.push({ ms, kwh: v });
      }
    }
    return finish(readings, {
      format: 'wide',
      columns,
      valueCandidates: [],
      intervalMinutes: interval,
      timeConvention: 'start',
      unitFactor: unitFactor(hdr.join(' ')),
      exportRows: 0,
      skippedRows: skipped,
      warnings,
    });
  }

  // Long: find the time, the value and an optional import/export marker column.
  let timeCol: number | undefined;
  let hourNumberCol: number | undefined;
  if (!dateHasTime) {
    const clockCols = columns
      .map((_, i) => i)
      .filter((i) => i !== dateCol && share(i, (c) => parseClock(c) !== undefined) > 0.9);
    timeCol = clockCols[0];
    if (timeCol === undefined) {
      hourNumberCol = numericCols.find((i) => {
        if (!HOUR_HEADER.test(hdr[i]!)) return false;
        return (
          share(i, (c) => {
            const n = parseNumber(c);
            return n !== undefined && Number.isInteger(n) && n >= 0 && n <= 25;
          }) > 0.99
        );
      });
    }
  }

  const valueCandidates = numericCols.filter((i) => i !== hourNumberCol && !NOT_VALUE_HINT.test(hdr[i]!));
  const score = (i: number) =>
    (IMPORT_HINT.test(hdr[i]!) ? 2 : 0) - (EXPORT_HINT.test(hdr[i]!) ? 5 : 0) - i / 100;
  const valueCol =
    opts.valueColumn ?? [...valueCandidates].sort((a, b) => score(b) - score(a))[0] ?? numericCols[0];
  if (valueCol === undefined) {
    throw new MeterCsvError('Nie znalazłem kolumny ze zużyciem (liczb w kWh).');
  }

  // Prosumer files may mark each row as import or export in a text column.
  const directionCol = columns
    .map((_, i) => i)
    .find(
      (i) =>
        i !== dateCol &&
        i !== timeCol &&
        !numericCols.includes(i) &&
        sample.some((r) => EXPORT_HINT.test(norm(r[i] ?? ''))) &&
        sample.some((r) => !EXPORT_HINT.test(norm(r[i] ?? ''))),
    );

  // Interval and whether stamps mark the start or the end of it.
  /** `elapsed`: minutes count real time since local midnight (hour numbers), not the wall clock. */
  const raw: { y: number; m: number; d: number; minutes: number; kwh: number; elapsed: boolean }[] = [];
  let skipped = 0;
  let exportRows = 0;
  for (const r of data) {
    const st = parseStamp(r[dateCol]!);
    const kwh = parseNumber(r[valueCol] ?? '');
    if (directionCol !== undefined && EXPORT_HINT.test(norm(r[directionCol] ?? ''))) {
      exportRows++;
      continue;
    }
    let minutes = st?.minutes;
    if (timeCol !== undefined) minutes = parseClock(r[timeCol] ?? '');
    else if (hourNumberCol !== undefined) {
      const h = parseNumber(r[hourNumberCol] ?? '');
      minutes = h === undefined ? undefined : h * 60;
    }
    if (!st || minutes === undefined || kwh === undefined) {
      skipped++;
      continue;
    }
    raw.push({ y: st.y, m: st.m, d: st.d, minutes, kwh, elapsed: hourNumberCol !== undefined });
  }
  if (raw.length === 0) throw new MeterCsvError('Nie udało się odczytać żadnego pomiaru z pliku.');

  const steps = new Map<number, number>();
  for (let i = 1; i < Math.min(raw.length, 500); i++) {
    const a = raw[i - 1]!;
    const b = raw[i]!;
    if (a.y === b.y && a.m === b.m && a.d === b.d && b.minutes > a.minutes) {
      const step = b.minutes - a.minutes;
      steps.set(step, (steps.get(step) ?? 0) + 1);
    }
  }
  const interval = [...steps].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 60;
  if (![15, 30, 60].includes(interval)) {
    warnings.push(`Nietypowy odstęp między pomiarami (${interval} min) — sprawdź wynik.`);
  }

  let convention: TimeConvention;
  if (opts.timeConvention) convention = opts.timeConvention;
  else if (hourNumberCol !== undefined) {
    // "Godzina 1..24" counts hours; "0..23" names their start.
    convention = raw.some((x) => x.minutes === 0) ? 'start' : 'end';
  } else {
    // Exports cover whole days, so the first day shows the convention: readings from 00:00
    // name interval starts; from 00:15 / 01:00 they name ends (the last one being 24:00 or
    // the next day's 00:00).
    const first = raw[0]!;
    const firstDay = raw.filter((x) => x.y === first.y && x.m === first.m && x.d === first.d);
    const firstMinute = Math.min(...firstDay.map((x) => x.minutes));
    const hasMidnightEnd = raw.some((x) => x.minutes === 1440);
    const endHeader = timeCol !== undefined && END_HEADER.test(hdr[timeCol]!);
    convention = hasMidnightEnd || endHeader || firstMinute === interval ? 'end' : 'start';
  }

  const readings: Reading[] = [];
  let prev: number | undefined;
  for (const x of raw) {
    let ms = x.elapsed
      ? warsawMidnight(x.y, x.m, x.d) + x.minutes * MIN
      : warsawToUtc(x.y, x.m, x.d, x.minutes);
    if (convention === 'end') ms -= interval * MIN;
    // The repeated autumn hour: the second pass of the same wall time is an hour later.
    if (
      !x.elapsed &&
      prev !== undefined &&
      ms <= prev &&
      prev - ms < 2 * HOUR &&
      warsawOffset(ms) === 2 * HOUR
    ) {
      ms += HOUR;
    }
    readings.push({ ms, kwh: x.kwh });
    prev = ms;
  }

  return finish(readings, {
    format: 'long',
    columns,
    valueCandidates,
    valueColumn: valueCol,
    intervalMinutes: interval,
    timeConvention: convention,
    unitFactor: unitFactor(hdr[valueCol]!),
    exportRows,
    skippedRows: skipped,
    warnings,
  });
}

/** Wh columns are rare but exist; kW (average power) over 15 min is treated as energy only when labelled kWh. */
function unitFactor(header: string): number {
  return /(^|[^k])wh\b/.test(header) && !/kwh/.test(header) ? 1 / 1000 : 1;
}

function finish(
  readings: Reading[],
  meta: Omit<MeterParseResult, 'usage' | 'totalKwh' | 'from' | 'to' | 'days' | 'coverage'> & {
    unitFactor: number;
  },
): MeterParseResult {
  const { unitFactor: factor, warnings, ...rest } = meta;
  const byHour = new Map<number, number>();
  let negative = 0;
  for (const r of readings) {
    if (r.kwh < 0) {
      negative++;
      continue;
    }
    const h = Math.floor(r.ms / HOUR) * HOUR;
    byHour.set(h, (byHour.get(h) ?? 0) + r.kwh * factor);
  }
  if (byHour.size === 0) throw new MeterCsvError('Plik nie zawiera dodatnich wartości zużycia.');

  let usage: HourUse[] = [...byHour].map(([t, kwh]) => ({ t, kwh })).sort((a, b) => a.t - b.t);
  if (factor === 1) {
    const sorted = usage.map((u) => u.kwh).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    // No home uses 30 kWh in a typical hour: the file is in Wh.
    if (median > 30) {
      usage = usage.map((u) => ({ t: u.t, kwh: u.kwh / 1000 }));
      warnings.push('Wartości wyglądają na Wh — przeliczyłem na kWh.');
    }
  }
  if (negative > 0) warnings.push(`Pominąłem ${negative} ujemnych wartości.`);

  const from = usage[0]!.t;
  const to = usage[usage.length - 1]!.t;
  const hours = (to - from) / HOUR + 1;
  const coverage = usage.length / hours;
  const days = Math.round((to - from + HOUR) / DAY);
  if (days < 28) warnings.push('Plik obejmuje mniej niż 4 tygodnie — wynik może nie oddawać całego roku.');
  if (coverage < 0.95) {
    warnings.push(`Brakuje ${Math.round((1 - coverage) * 100)}% godzin w podanym okresie.`);
  }
  if (rest.skippedRows > 0) warnings.push(`Pominąłem ${rest.skippedRows} nieczytelnych wierszy.`);

  return {
    ...rest,
    usage,
    totalKwh: usage.reduce((s, u) => s + u.kwh, 0),
    from,
    to,
    days,
    coverage,
    warnings,
  };
}

/** Decodes file bytes: UTF-8 when valid, otherwise Windows-1250 (common in Polish exports) if the runtime supports it. */
export function decodeMeterFile(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('windows-1250').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}
