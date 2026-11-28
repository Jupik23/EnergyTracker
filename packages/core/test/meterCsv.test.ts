import { describe, expect, it } from 'vitest';
import {
  MeterCsvError,
  decodeMeterFile,
  parseMeterCsv,
  parseNumber,
  parseStamp,
  warsawOffset,
  warsawToUtc,
} from '../src';

const H = 3_600_000;
const utc = (iso: string) => Date.parse(`${iso}Z`);
const pad = (n: number) => String(n).padStart(2, '0');
const comma = (x: number) => x.toFixed(3).replace('.', ',');

/** Hourly kWh for a wall-clock hour: 0.2 at night, 0.5 by day, 1.0 in the evening. */
const use = (hour: number): number => (hour < 6 ? 0.2 : hour < 17 ? 0.5 : hour < 22 ? 1 : 0.3);

/** Days of a month as [y, m, d]. */
function days(y: number, m: number, from = 1, to = new Date(Date.UTC(y, m, 0)).getUTCDate()) {
  return Array.from({ length: to - from + 1 }, (_, i) => [y, m, from + i] as const);
}

describe('helpers', () => {
  it('parses Polish and plain numbers', () => {
    expect(parseNumber('0,512')).toBe(0.512);
    expect(parseNumber('1 234,5')).toBe(1234.5);
    expect(parseNumber('1.234,5')).toBe(1234.5);
    expect(parseNumber('1,234.5')).toBe(1234.5);
    expect(parseNumber('0.25')).toBe(0.25);
    expect(parseNumber('pobór')).toBeUndefined();
    expect(parseNumber('01.01.2025')).toBeUndefined();
  });

  it('parses dates in the usual orders', () => {
    expect(parseStamp('2025-03-01 13:00')).toEqual({ y: 2025, m: 3, d: 1, minutes: 780 });
    expect(parseStamp('01.03.2025')).toEqual({ y: 2025, m: 3, d: 1 });
    expect(parseStamp('2025-03-01T00:15:00+01:00')).toEqual({ y: 2025, m: 3, d: 1, minutes: 15 });
    expect(parseStamp('2025-03-01 24:00')).toEqual({ y: 2025, m: 3, d: 1, minutes: 1440 });
    expect(parseStamp('13:00')).toBeUndefined();
  });

  it('maps Warsaw wall time to UTC across daylight saving', () => {
    expect(warsawToUtc(2025, 1, 15, 12 * 60)).toBe(utc('2025-01-15T11:00'));
    expect(warsawToUtc(2025, 7, 15, 12 * 60)).toBe(utc('2025-07-15T10:00'));
    expect(warsawOffset(utc('2025-03-30T00:59'))).toBe(H);
    expect(warsawOffset(utc('2025-03-30T01:00'))).toBe(2 * H);
    expect(warsawOffset(utc('2025-10-26T01:00'))).toBe(H);
  });

  it('decodes Windows-1250 when the bytes are not UTF-8', () => {
    // "Zużycie" with ż = 0xBF in Windows-1250.
    const bytes = new Uint8Array([0x5a, 0x75, 0xbf, 0x79, 0x63, 0x69, 0x65]);
    const text = decodeMeterFile(bytes);
    expect(text.startsWith('Zu')).toBe(true);
    expect(text.endsWith('ycie')).toBe(true);
  });
});

describe('long format, hour-ending stamps with 24:00 and a direction column', () => {
  // Shape like TAURON eLicznik: metadata, then "Data;Wartość kWh;Rodzaj;Status".
  const lines = ['Punkt poboru: 590000000000000000', '', 'Data;Wartość kWh;Rodzaj;Status'];
  for (const [y, m, d] of days(2025, 1)) {
    for (let h = 1; h <= 24; h++) {
      lines.push(`${y}-${pad(m)}-${pad(d)} ${pad(h)}:00;${comma(use(h - 1))};pobór;rzeczywista`);
      lines.push(`${y}-${pad(m)}-${pad(d)} ${pad(h)}:00;${comma(0.1)};oddanie;rzeczywista`);
    }
  }
  const r = parseMeterCsv(lines.join('\r\n'));

  it('reads every hour once and drops exported energy', () => {
    expect(r.format).toBe('long');
    expect(r.timeConvention).toBe('end');
    expect(r.intervalMinutes).toBe(60);
    expect(r.usage).toHaveLength(31 * 24);
    expect(r.exportRows).toBe(31 * 24);
    expect(r.coverage).toBe(1);
    expect(r.days).toBe(31);
  });

  it('places the hour ending 01:00 at midnight local time', () => {
    expect(r.from).toBe(utc('2024-12-31T23:00'));
    expect(r.usage[0]!.kwh).toBeCloseTo(0.2);
    // 18:00–19:00 local on 1 January is the evening peak.
    expect(r.usage.find((u) => u.t === utc('2025-01-01T17:00'))!.kwh).toBeCloseTo(1);
  });

  it('totals the month', () => {
    const daily = Array.from({ length: 24 }, (_, h) => use(h)).reduce((a, b) => a + b);
    expect(r.totalKwh).toBeCloseTo(daily * 31, 6);
  });
});

describe('long format with separate start/end times and import/export columns', () => {
  // Shape like "Data;Godzina od;Godzina do;Energia pobrana [kWh];Energia oddana [kWh]".
  const lines = ['Data;Godzina od;Godzina do;Energia czynna pobrana [kWh];Energia czynna oddana [kWh]'];
  for (const [y, m, d] of days(2025, 6, 1, 10)) {
    for (let h = 0; h < 24; h++) {
      lines.push(
        `${pad(d)}.${pad(m)}.${y};${pad(h)}:00;${pad((h + 1) % 24)}:00;${comma(use(h))};${comma(2)}`,
      );
    }
  }
  const r = parseMeterCsv(lines.join('\n'));

  it('uses the start time and the imported energy', () => {
    expect(r.timeConvention).toBe('start');
    expect(r.columns[r.valueColumn!]).toContain('pobrana');
    expect(r.valueCandidates).toHaveLength(2);
    expect(r.from).toBe(utc('2025-05-31T22:00')); // 00:00 CEST
    expect(r.usage).toHaveLength(240);
    expect(r.totalKwh).toBeLessThan(240); // not the 2 kWh/h export column
  });

  it('lets the user pick another column', () => {
    const other = parseMeterCsv(lines.join('\n'), { valueColumn: 4 });
    expect(other.totalKwh).toBeCloseTo(480);
  });
});

describe('wide format, one row per day', () => {
  // Shape like a daily table: "Data;1;2;…;24;Suma".
  const head = ['Data', ...Array.from({ length: 25 }, (_, i) => String(i + 1)), 'Suma'].join(';');
  const row = (date: string, hours: number) => {
    const vals = Array.from({ length: 25 }, (_, i) => (i < hours ? comma(0.5) : ''));
    return [date, ...vals, comma(0.5 * hours)].join(';');
  };
  const r = parseMeterCsv(
    [head, row('2025-10-25', 24), row('2025-10-26', 25), row('2025-10-27', 24)].join('\n'),
  );

  it('handles the 25-hour autumn day and ignores the total', () => {
    expect(r.format).toBe('wide');
    expect(r.usage).toHaveLength(24 + 25 + 24);
    expect(r.totalKwh).toBeCloseTo(0.5 * 73);
    expect(r.from).toBe(utc('2025-10-24T22:00'));
    expect(r.to).toBe(utc('2025-10-27T22:00'));
  });
});

describe('15-minute ISO stamps, comma separator', () => {
  const lines = ['timestamp,energy_kwh'];
  // 29–30 March 2025: clocks jump 02:00 → 03:00 on the 30th.
  let t = utc('2025-03-28T23:00'); // local midnight 29 March, CET
  const end = utc('2025-03-30T22:00'); // local midnight 31 March, CEST
  while (t < end) {
    const off = warsawOffset(t);
    const wall = new Date(t + off + 15 * 60_000); // interval end, wall clock
    const iso = wall.toISOString().slice(0, 16);
    lines.push(`${iso}:00+0${off / H}:00,0.05`);
    t += 15 * 60_000;
  }
  const r = parseMeterCsv(lines.join('\n'));

  it('sums quarters into hours across the spring change', () => {
    expect(r.intervalMinutes).toBe(15);
    expect(r.timeConvention).toBe('end');
    expect(r.usage).toHaveLength(24 + 23);
    expect(r.usage.every((u) => Math.abs(u.kwh - 0.2) < 1e-9)).toBe(true);
  });
});

describe('hour-number column and Wh values', () => {
  const lines = ['Data;Godzina;Zużycie [Wh]'];
  for (const [y, m, d] of days(2025, 2)) {
    for (let h = 1; h <= 24; h++) lines.push(`${y}-${pad(m)}-${pad(d)};${h};${use(h - 1) * 1000}`);
  }
  const r = parseMeterCsv(lines.join('\n'));

  it('treats 1..24 as hour numbers and converts Wh', () => {
    expect(r.timeConvention).toBe('end');
    expect(r.usage).toHaveLength(28 * 24);
    expect(r.from).toBe(utc('2025-01-31T23:00'));
    expect(r.usage[0]!.kwh).toBeCloseTo(0.2);
  });
});

describe('errors and warnings', () => {
  it('rejects files without dates', () => {
    expect(() => parseMeterCsv('a;b\n1;2\n3;4')).toThrow(MeterCsvError);
  });

  it('warns about short files and gaps', () => {
    const lines = ['Data;kWh'];
    for (let h = 0; h < 48; h += 2)
      lines.push(
        `2025-01-01 ${pad(h % 24)}:00;0,5`.replace('2025-01-01', h < 24 ? '2025-01-01' : '2025-01-02'),
      );
    const r = parseMeterCsv(lines.join('\n'));
    expect(r.warnings.some((w) => w.includes('4 tygodnie'))).toBe(true);
    expect(r.warnings.some((w) => w.includes('Brakuje'))).toBe(true);
  });

  it('detects values given in Wh without a unit', () => {
    const lines = ['Data;Wartosc'];
    for (let h = 0; h < 24; h++) lines.push(`2025-01-01 ${pad(h)}:00;${500 + h}`);
    const r = parseMeterCsv(lines.join('\n'));
    expect(r.totalKwh).toBeLessThan(20);
    expect(r.warnings.some((w) => w.includes('Wh'))).toBe(true);
  });
});
