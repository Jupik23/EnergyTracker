import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FORECAST_CONFIGS } from '../src/forecast/config';
import type { HourWeather, WeatherByLead } from '../src/forecast/openMeteo';
import {
  fromStoreFiles,
  mergeWeather,
  missingRanges,
  readWeatherStore,
  toStoreFiles,
  writeWeatherStore,
} from '../src/forecast/weatherStore';

const cfg = FORECAST_CONFIGS.find((c) => c.country === 'pl')!;
const HOUR = 3_600_000;
const LEADS = [1, 2, 3];

function hw(v: number): HourWeather {
  return { wind: cfg.wind.map(() => v), solar: cfg.area.map(() => v), temp: cfg.area.map(() => v) };
}

/** Hourly weather for every lead over [start, end) with value = f(t). */
function series(start: string, end: string, f: (t: number) => number = () => 1): WeatherByLead {
  const out: WeatherByLead = new Map();
  for (const lead of LEADS) {
    const hours = new Map<number, HourWeather>();
    for (let t = Date.parse(`${start}T00:00:00Z`); t < Date.parse(`${end}T00:00:00Z`); t += HOUR)
      hours.set(t, hw(f(t)));
    out.set(lead, hours);
  }
  return out;
}

describe('weather store', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('round-trips through yearly files', () => {
    const w = series('2024-12-30', '2025-01-03', (t) => t / HOUR);
    const files = toStoreFiles(cfg, w);
    expect(files.map((f) => f.year)).toEqual([2024, 2025]);
    expect(fromStoreFiles(cfg, files)).toEqual(w);
  });

  it('ignores files fetched for different weather points', () => {
    const files = toStoreFiles(cfg, series('2025-01-01', '2025-01-02'));
    files[0]!.wind[0] = { lat: 0, lon: 0 };
    expect(fromStoreFiles(cfg, files).size).toBe(0);
  });

  it('reads back what it wrote', async () => {
    dir = await mkdtemp(join(tmpdir(), 'wstore-'));
    const w = series('2025-06-01', '2025-06-03', (t) => (t / HOUR) % 7);
    await writeWeatherStore(dir, cfg, w);
    expect(await readdir(join(dir, 'pl'))).toEqual(['2025.json']);
    expect(await readWeatherStore(dir, cfg)).toEqual(w);
    expect((await readWeatherStore(join(dir, 'missing'), cfg)).size).toBe(0);
  });

  it('merges with the newer data winning', () => {
    const a = series('2025-01-01', '2025-01-03', () => 1);
    const b = series('2025-01-02', '2025-01-04', () => 2);
    const m = mergeWeather(a, b);
    const day = (d: string) => m.get(1)!.get(Date.parse(`${d}T00:00:00Z`))!.wind[0];
    expect(day('2025-01-01')).toBe(1);
    expect(day('2025-01-02')).toBe(2);
    expect(m.get(1)!.size).toBe(72);
    expect(a.get(1)!.get(Date.parse('2025-01-02T00:00:00Z'))!.wind[0]).toBe(1); // input untouched
  });
});

describe('missingRanges', () => {
  it('fetches everything when the store is empty', () => {
    expect(missingRanges(new Map(), LEADS, '2024-01-01', '2026-11-26')).toEqual([
      { start: '2024-01-01', end: '2026-11-26' },
    ]);
  });

  it('fetches only the tail, re-fetching the last week', () => {
    const stored = series('2024-01-01', '2026-11-20');
    expect(missingRanges(stored, LEADS, '2024-01-01', '2026-11-26')).toEqual([
      { start: '2026-11-12', end: '2026-11-26' },
    ]);
  });

  it('uses the shortest-covered lead', () => {
    const stored = series('2024-01-01', '2026-11-20');
    for (const t of [...stored.get(3)!.keys()])
      if (t >= Date.parse('2026-11-10T00:00:00Z')) stored.get(3)!.delete(t);
    expect(missingRanges(stored, LEADS, '2024-01-01', '2026-11-26')).toEqual([
      { start: '2026-11-02', end: '2026-11-26' },
    ]);
  });

  it('never refetches the front (the archive starts after `from`)', () => {
    const stored = series('2024-03-06', '2026-11-20');
    for (const t of [...stored.get(3)!.keys()])
      if (t < Date.parse('2024-03-12T00:00:00Z')) stored.get(3)!.delete(t);
    expect(missingRanges(stored, LEADS, '2024-01-01', '2026-11-26')).toEqual([
      { start: '2026-11-12', end: '2026-11-26' },
    ]);
  });

  it('refetches everything when a lead is missing entirely', () => {
    const stored = series('2024-01-01', '2026-11-20');
    stored.delete(2);
    expect(missingRanges(stored, LEADS, '2024-01-01', '2026-11-26')).toEqual([
      { start: '2024-01-01', end: '2026-11-26' },
    ]);
  });
});
