/**
 * Persistent store of archived weather forecasts (leads 1..7), kept on the
 * `models` branch next to the trained models:
 *
 *   weather/<country>/<year>.json
 *
 * Open-Meteo's previous-runs API is slow or unreachable from GitHub Actions
 * runners for multi-year requests, so the weekly training job only fetches the
 * days missing from the store (normally the last week or two) and writes the
 * merged result back. The `models` branch is written only by the training job,
 * so nothing else can overwrite the store.
 */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ForecastConfig, WeatherPoint } from './config';
import type { HourWeather, WeatherByLead } from './openMeteo';

const DAY = 86_400_000;

interface StoredLead {
  /** Hour starts, UTC ms, ascending. */
  t: number[];
  wind: number[][];
  solar: number[][];
  temp: number[][];
}

export interface StoredWeatherYear {
  schemaVersion: 1;
  country: string;
  year: number;
  /** Points the values were fetched for; a config change invalidates the file. */
  wind: Pick<WeatherPoint, 'lat' | 'lon'>[];
  area: Pick<WeatherPoint, 'lat' | 'lon'>[];
  leads: Record<string, StoredLead>;
}

const coords = (ps: WeatherPoint[] | Pick<WeatherPoint, 'lat' | 'lon'>[]) =>
  ps.map((p) => `${p.lat},${p.lon}`).join(';');

/** Splits weather by UTC year into store files. */
export function toStoreFiles(cfg: ForecastConfig, weather: WeatherByLead): StoredWeatherYear[] {
  const years = new Map<number, StoredWeatherYear>();
  for (const [lead, hours] of weather) {
    for (const t of [...hours.keys()].sort((a, b) => a - b)) {
      const w = hours.get(t)!;
      const year = new Date(t).getUTCFullYear();
      let file = years.get(year);
      if (!file) {
        file = {
          schemaVersion: 1,
          country: cfg.country,
          year,
          wind: cfg.wind.map(({ lat, lon }) => ({ lat, lon })),
          area: cfg.area.map(({ lat, lon }) => ({ lat, lon })),
          leads: {},
        };
        years.set(year, file);
      }
      const l = (file.leads[lead] ??= { t: [], wind: [], solar: [], temp: [] });
      l.t.push(t);
      l.wind.push(w.wind);
      l.solar.push(w.solar);
      l.temp.push(w.temp);
    }
  }
  return [...years.values()].sort((a, b) => a.year - b.year);
}

/** Inverse of toStoreFiles; files fetched for other points are ignored. */
export function fromStoreFiles(cfg: ForecastConfig, files: StoredWeatherYear[]): WeatherByLead {
  const out: WeatherByLead = new Map();
  for (const f of files) {
    if (f.schemaVersion !== 1 || coords(f.wind) !== coords(cfg.wind) || coords(f.area) !== coords(cfg.area))
      continue;
    for (const [lead, l] of Object.entries(f.leads)) {
      const hours = out.get(Number(lead)) ?? new Map<number, HourWeather>();
      l.t.forEach((t, i) => hours.set(t, { wind: l.wind[i]!, solar: l.solar[i]!, temp: l.temp[i]! }));
      out.set(Number(lead), hours);
    }
  }
  return out;
}

/** Merges `b` into a copy of `a`; `b` wins for hours present in both. */
export function mergeWeather(a: WeatherByLead, b: WeatherByLead): WeatherByLead {
  const out: WeatherByLead = new Map([...a].map(([lead, hours]) => [lead, new Map(hours)]));
  for (const [lead, hours] of b) {
    const target = out.get(lead) ?? new Map<number, HourWeather>();
    for (const [t, w] of hours) target.set(t, w);
    out.set(lead, target);
  }
  return out;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, n: number) => dayOf(Date.parse(`${day}T00:00:00Z`) + n * DAY);

/**
 * Day ranges (inclusive, YYYY-MM-DD) still to fetch for [from, to]. An empty
 * store (or one missing a lead) is fetched in full; otherwise only the days
 * after the shortest-covered lead's last hour, plus the last `refreshDays`
 * stored days again, since archived runs for recent hours can still fill in.
 * The front is never refetched: Open-Meteo's archive starts in March 2024,
 * later than `from`, and isolated holes are the archive's own.
 */
export function missingRanges(
  stored: WeatherByLead,
  leads: number[],
  from: string,
  to: string,
  refreshDays = 7,
): { start: string; end: string }[] {
  let last = Infinity;
  for (const lead of leads) {
    const hours = stored.get(lead);
    if (!hours || hours.size === 0) return [{ start: from, end: to }];
    let max = -Infinity;
    for (const t of hours.keys()) if (t > max) max = t;
    last = Math.min(last, max);
  }
  let tail = addDays(dayOf(last), -refreshDays);
  if (tail < from) tail = from;
  return tail <= to ? [{ start: tail, end: to }] : [];
}

export async function readWeatherStore(dir: string, cfg: ForecastConfig): Promise<WeatherByLead> {
  const countryDir = join(dir, cfg.country);
  let names: string[];
  try {
    names = (await readdir(countryDir)).filter((n) => /^\d{4}\.json$/.test(n));
  } catch {
    return new Map();
  }
  const files = await Promise.all(
    names.map(async (n) => JSON.parse(await readFile(join(countryDir, n), 'utf8')) as StoredWeatherYear),
  );
  return fromStoreFiles(cfg, files);
}

export async function writeWeatherStore(
  dir: string,
  cfg: ForecastConfig,
  weather: WeatherByLead,
): Promise<void> {
  const countryDir = join(dir, cfg.country);
  await mkdir(countryDir, { recursive: true });
  for (const f of toStoreFiles(cfg, weather)) {
    await writeFile(join(countryDir, `${f.year}.json`), JSON.stringify(f) + '\n');
  }
}
