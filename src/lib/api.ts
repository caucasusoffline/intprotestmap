import muniNameMap from '../muni_mapping.json';
import {
  ConnectionType,
  MIN_RELIABLE_TESTS,
  MunicipalityFeature,
  NATIONAL_KEY,
  PERIOD_ID_RE,
  PeriodInfo,
  SpeedTestData,
  TrendData,
  TrendPoint,
  UNKNOWN_MUNI,
  ViewType,
} from '../types';
import {
  BBox,
  Feature,
  FeatureCollection,
  GeoJsonProperties,
  Geometry,
  MultiPolygon,
  Polygon,
} from 'geojson';

const MAX_NEAR_BOUNDARY_DISTANCE_M = 500;
const MAX_NEAR_BOUNDARY_DISTANCE_SQ = MAX_NEAR_BOUNDARY_DISTANCE_M * MAX_NEAR_BOUNDARY_DISTANCE_M;
const METERS_PER_DEG_LAT = 110574;
const METERS_PER_DEG_LON_EQ = 111320;
const MAX_CACHED_AGG = 12;
const MAX_CACHED_POINTS = 4;

let cacheAccessCounter = 0;
function nextAccessTick(): number {
  cacheAccessCounter += 1;
  return cacheAccessCounter;
}

export function normalizeMuniName(name: string): string {
  if (!name) return UNKNOWN_MUNI;
  const cleaned = name.trim();
  if (!cleaned) return UNKNOWN_MUNI;
  const n = cleaned.replace(/\s+(რაიონი|მუნიციპალიტეტი)$/, "").trim();
  return Object.prototype.hasOwnProperty.call(muniNameMap, n)
    ? (muniNameMap as Record<string, string>)[n]
    : n;
}

export interface GeoCacheMetadata {
  mobile: string[];
  fixed: string[];
  generated_at: string;
  periods_info?: Record<string, PeriodInfo>;
  period_schema?: { mobile?: Record<string, number>; fixed?: Record<string, number> };
  methodology?: { schema_version?: number; note?: string; [key: string]: unknown };
}

interface CachedAggEntry {
  agg: FeatureCollection<Geometry, SpeedTestData>;
  nationalStats: SpeedTestData | null;
  lastAccessed: number;
}

interface CachedPointsEntry {
  points: FeatureCollection<Geometry, SpeedTestData>;
  lastAccessed: number;
}

type PolygonFeature = Feature<Polygon | MultiPolygon, GeoJsonProperties>;

interface MuniBboxEntry {
  name: string;
  bbox: BBox;
  polygon: PolygonFeature;
}

interface GeoCache {
  meta: GeoCacheMetadata | null;
  rawMuni: FeatureCollection<Geometry, GeoJsonProperties> | null;
  muniBboxes: MuniBboxEntry[];
  aggPeriods: Record<string, CachedAggEntry>;
  pointsPeriods: Record<string, CachedPointsEntry>;
  trendFixed: TrendData | null;
  trendMobile: TrendData | null;
  ready: boolean;
  trendPromises: Record<ConnectionType, Promise<void> | null>;
}

const geoCache: GeoCache = {
  meta: null,
  rawMuni: null,
  muniBboxes: [],
  aggPeriods: {},
  pointsPeriods: {},
  trendFixed: null,
  trendMobile: null,
  ready: false,
  trendPromises: { fixed: null, mobile: null },
};

const activeAggLoads: Record<string, Promise<CachedAggEntry>> = {};
const activePointsLoads: Record<string, Promise<CachedPointsEntry>> = {};
const DEFAULT_DATA_REPO_URL = "https://raw.githubusercontent.com/caucasusoffline/intprotestmap/main/";

function resolveRepoBaseUrl(): string {
  const configured = import.meta.env.VITE_DATA_REPO_URL;
  if (typeof configured === "string" && configured.trim() !== "") {
    const trimmed = configured.trim();
    if (/^(https?:\/\/|\.\/|\/)/.test(trimmed)) {
      return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
    }
  }
  return DEFAULT_DATA_REPO_URL;
}

const repoBaseUrl = resolveRepoBaseUrl();
const baseUrl = `${repoBaseUrl}data/`;
const municipalityUrl = `${repoBaseUrl}municipality.geojson`;

class HttpError extends Error {
  status: number;
  constructor(status: number, url: string) {
    super(status === 404 ? `404 Not Found: ${url}` : `HTTP error! status: ${status}`);
    this.name = 'HttpError';
    this.status = status;
  }
}

function isValidPeriodId(periodId: string): boolean {
  return PERIOD_ID_RE.test(periodId);
}

function toPositiveNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function toNonNegativeNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : fallback;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function isNonRetryableHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function parseRetryAfterMs(res: Response | null, fallbackMs: number): number {
  const header = res?.headers.get('Retry-After');
  if (!header) return fallbackMs;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 5000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(dateMs - Date.now(), 0), 5000);
  }
  return fallbackMs;
}

// Race a shared deduplicated promise against a caller's AbortSignal without canceling the shared load
function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

const DATA_CACHE_NAME = 'ookla-georgia-data-v1';
const RAW_GH_RE = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/;

function getCacheTtlMs(url: string): number {
  if (url.endsWith('/metadata.json')) return 10 * 60 * 1000; // 10 min
  if (url.endsWith('/municipality.geojson')) return 7 * 24 * 60 * 60 * 1000; // 7 days
  if (/\/trend_(fixed|mobile)\.json$/.test(url)) return 6 * 60 * 60 * 1000; // 6 hours
  return 24 * 60 * 60 * 1000; // 24 hours for immutable quarterly slices
}

function toJsDelivrFallbackUrl(url: string): string | null {
  const match = url.match(RAW_GH_RE);
  if (!match) return null;
  const [, owner, repo, branch, path] = match;
  return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${path}`;
}

async function readPersistentCache<T>(
  url: string
): Promise<{ data: T; isFresh: boolean } | null> {
  if (typeof window === 'undefined' || !('caches' in window)) return null;
  try {
    const cache = await window.caches.open(DATA_CACHE_NAME);
    const hit = await cache.match(url);
    if (!hit) return null;
    const cachedAt = Number(hit.headers.get('x-cached-at') || '0');
    const isFresh = Number.isFinite(cachedAt) && cachedAt > 0 && Date.now() - cachedAt < getCacheTtlMs(url);
    const data = (await hit.json()) as T;
    return { data, isFresh };
  } catch {
    return null;
  }
}

async function writePersistentCache(url: string, rawText: string): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    const cache = await window.caches.open(DATA_CACHE_NAME);
    const response = new Response(rawText, {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-cached-at': String(Date.now()),
      },
    });
    await cache.put(url, response);
  } catch {
    // Ignore storage quota or restricted-context errors
  }
}

async function fetchTextWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 15000
): Promise<{ text: string; response: Response }> {
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: timeoutController.signal });
    if (!response.ok) {
      throw new HttpError(response.status, url);
    }
    const text = await response.text();
    return { text, response };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchJsonWithRetry<T>(
  url: string,
  options: RequestInit = {},
  retries = 2,
  delay = 1200
): Promise<T> {
  const cached = await readPersistentCache<T>(url);
  if (cached?.isFresh) {
    return cached.data;
  }

  const candidates = [url];
  const fallbackUrl = toJsDelivrFallbackUrl(url);
  if (fallbackUrl) candidates.push(fallbackUrl);

  let lastError: unknown = null;
  let lastResponse: Response | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    for (let c = 0; c < candidates.length; c++) {
      const targetUrl = candidates[c];
      try {
        const { text, response } = await fetchTextWithTimeout(targetUrl, options);
        lastResponse = response;
        const parsed = JSON.parse(text) as T;
        void writePersistentCache(url, text);
        return parsed;
      } catch (err: unknown) {
        lastError = err;
        // Never retry or fall back on hard 404/400 (except 403/408/429 which can be rate limits)
        if (
          err instanceof HttpError &&
          isNonRetryableHttpStatus(err.status) &&
          err.status !== 403
        ) {
          throw err;
        }
        // On 429 or 403 from primary, immediately try CDN mirror instead of retrying primary
        if (c < candidates.length - 1) {
          continue;
        }
      }
    }

    if (attempt < retries) {
      const isRateLimited =
        lastError instanceof HttpError && (lastError.status === 429 || lastError.status === 403);
      if (isRateLimited) {
        // Avoid hammering rate-limited endpoints
        break;
      }
      const waitMs = parseRetryAfterMs(lastResponse, delay * Math.pow(1.5, attempt));
      console.warn(`Fetch failed for ${url}. Retrying in ${waitMs}ms...`, lastError);
      await new Promise<void>(resolve => setTimeout(resolve, waitMs));
    }
  }

  // Graceful stale-while-error fallback so a transient 429/outage never blanks out the map
  if (cached) {
    console.warn(`Serving stale cached copy for ${url} due to fetch error.`, lastError);
    return cached.data;
  }

  if (lastError instanceof HttpError && lastError.status === 429) {
    throw new Error('მოთხოვნების ლიმიტი ამოიწურა (429) — სცადეთ ცოტა ხანში');
  }
  if (isAbortError(lastError)) {
    throw new Error(`Request timed out after multiple retries: ${url}`);
  }
  throw lastError;
}

function isValidCoordPair(coord: unknown): coord is number[] {
  return (
    Array.isArray(coord) &&
    coord.length >= 2 &&
    typeof coord[0] === 'number' &&
    Number.isFinite(coord[0]) &&
    coord[0] >= -180 &&
    coord[0] <= 180 &&
    typeof coord[1] === 'number' &&
    Number.isFinite(coord[1]) &&
    coord[1] >= -90 &&
    coord[1] <= 90
  );
}

function closeRingCoords(ring: number[][]): void {
  if (!Array.isArray(ring) || ring.length === 0) return;
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (!isValidCoordPair(first) || !isValidCoordPair(last)) return;
  if (first[0] !== last[0] || first[1] !== last[1]) {
    ring.push([first[0], first[1]]);
  }
}

function closeRings(
  geojson: FeatureCollection | Feature | Geometry | null | undefined
): void {
  if (!geojson) return;

  if (geojson.type === "FeatureCollection" && Array.isArray(geojson.features)) {
    for (let i = 0; i < geojson.features.length; i++) {
      closeRings(geojson.features[i]);
    }
  } else if (geojson.type === "Feature") {
    closeRings(geojson.geometry);
  } else if (geojson.type === "Polygon" && Array.isArray(geojson.coordinates)) {
    for (let i = 0; i < geojson.coordinates.length; i++) {
      closeRingCoords(geojson.coordinates[i]);
    }
  } else if (geojson.type === "MultiPolygon" && Array.isArray(geojson.coordinates)) {
    for (let i = 0; i < geojson.coordinates.length; i++) {
      const poly = geojson.coordinates[i];
      if (!Array.isArray(poly)) continue;
      for (let j = 0; j < poly.length; j++) {
        closeRingCoords(poly[j]);
      }
    }
  }
}

function isPolygonFeature(f: Feature<Geometry, GeoJsonProperties>): f is PolygonFeature {
  return f.geometry?.type === 'Polygon' || f.geometry?.type === 'MultiPolygon';
}

function evictOldestIfFull<T extends { lastAccessed: number }>(
  cache: Record<string, T>,
  maxEntries: number
): void {
  while (true) {
    const keys = Object.keys(cache);
    if (keys.length < maxEntries) return;
    let oldestKey = keys[0];
    let oldestTime = cache[oldestKey].lastAccessed;
    for (let i = 1; i < keys.length; i++) {
      const key = keys[i];
      if (cache[key].lastAccessed < oldestTime) {
        oldestTime = cache[key].lastAccessed;
        oldestKey = key;
      }
    }
    delete cache[oldestKey];
  }
}

function sanitizePeriodList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item === 'string' && isValidPeriodId(item)) {
      unique.add(item);
    }
  }
  return Array.from(unique);
}

function sanitizeStats(name: string, raw: Partial<SpeedTestData> | undefined): SpeedTestData {
  if (!raw || typeof raw !== 'object') {
    return emptyStats(name);
  }
  return {
    name,
    muni_name: typeof raw.muni_name === 'string' ? normalizeMuniName(raw.muni_name) : name,
    download: toPositiveNumberOrNull(raw.download),
    download_max: toPositiveNumberOrNull(raw.download_max),
    download_min: toPositiveNumberOrNull(raw.download_min),
    upload: toPositiveNumberOrNull(raw.upload),
    upload_max: toPositiveNumberOrNull(raw.upload_max),
    upload_min: toPositiveNumberOrNull(raw.upload_min),
    ping: toNonNegativeNumberOrNull(raw.ping),
    ping_max: toNonNegativeNumberOrNull(raw.ping_max),
    ping_min: toNonNegativeNumberOrNull(raw.ping_min),
    lat_down_ms: toNonNegativeNumberOrNull(raw.lat_down_ms),
    lat_up_ms: toNonNegativeNumberOrNull(raw.lat_up_ms),
    tests: toNonNegativeInt(raw.tests, 0),
    devices: raw.devices !== undefined ? toNonNegativeInt(raw.devices, 0) : 0,
    locations: raw.locations !== undefined ? toNonNegativeInt(raw.locations, 0) : 0,
    reliable: typeof raw.reliable === 'boolean' ? raw.reliable : false,
  };
}

// Per-metric weighted merge so a missing metric on one side never dilutes the other side's average
function mergeAggStats(a: Partial<SpeedTestData>, b: Partial<SpeedTestData>): Partial<SpeedTestData> {
  const ta = toNonNegativeInt(a.tests, 0);
  const tb = toNonNegativeInt(b.tests, 0);
  const totalTests = ta + tb;

  const pickWeighted = (va: unknown, vb: unknown, allowZero: boolean): number | null => {
    const parse = allowZero ? toNonNegativeNumberOrNull : toPositiveNumberOrNull;
    const na = parse(va);
    const nb = parse(vb);
    if (na == null && nb == null) return null;
    if (na != null && nb == null) return na;
    if (na == null && nb != null) return nb;
    const sumW = ta + tb;
    return sumW > 0 ? ((na as number) * ta + (nb as number) * tb) / sumW : ((na as number) + (nb as number)) / 2;
  };
  const pickMin = (va: unknown, vb: unknown, allowZero: boolean): number | null => {
    const parse = allowZero ? toNonNegativeNumberOrNull : toPositiveNumberOrNull;
    const na = parse(va);
    const nb = parse(vb);
    if (na != null && nb != null) return Math.min(na, nb);
    return na ?? nb;
  };
  const pickMax = (va: unknown, vb: unknown, allowZero: boolean): number | null => {
    const parse = allowZero ? toNonNegativeNumberOrNull : toPositiveNumberOrNull;
    const na = parse(va);
    const nb = parse(vb);
    if (na != null && nb != null) return Math.max(na, nb);
    return na ?? nb;
  };

  const dl = pickWeighted(a.download, b.download, false);
  const ul = pickWeighted(a.upload, b.upload, false);
  const pg = pickWeighted(a.ping, b.ping, true);
  const ld = pickWeighted(a.lat_down_ms, b.lat_down_ms, true);
  const lu = pickWeighted(a.lat_up_ms, b.lat_up_ms, true);

  return {
    download: dl != null ? Math.round(dl * 10) / 10 : null,
    download_min: pickMin(a.download_min, b.download_min, false),
    download_max: pickMax(a.download_max, b.download_max, false),
    upload: ul != null ? Math.round(ul * 10) / 10 : null,
    upload_min: pickMin(a.upload_min, b.upload_min, false),
    upload_max: pickMax(a.upload_max, b.upload_max, false),
    ping: pg != null ? Math.round(pg) : null,
    ping_min: pickMin(a.ping_min, b.ping_min, true),
    ping_max: pickMax(a.ping_max, b.ping_max, true),
    lat_down_ms: ld != null ? Math.round(ld) : null,
    lat_up_ms: lu != null ? Math.round(lu) : null,
    tests: totalTests,
    devices: toNonNegativeInt(a.devices, 0) + toNonNegativeInt(b.devices, 0),
    locations: toNonNegativeInt(a.locations, 0) + toNonNegativeInt(b.locations, 0),
    reliable: totalTests >= MIN_RELIABLE_TESTS,
  };
}

let initPromise: Promise<void> | null = null;

export async function initClientData(): Promise<void> {
  if (geoCache.ready) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const [metaRaw, rawMuniRaw] = await Promise.all([
      fetchJsonWithRetry<Partial<GeoCacheMetadata> | null>(baseUrl + "metadata.json"),
      fetchJsonWithRetry<FeatureCollection<Geometry, GeoJsonProperties>>(municipalityUrl),
    ]);

    const periodsInfo: Record<string, PeriodInfo> = {};
    if (metaRaw?.periods_info && typeof metaRaw.periods_info === 'object') {
      for (const key of Object.keys(metaRaw.periods_info)) {
        if (!isValidPeriodId(key)) continue;
        const entry = metaRaw.periods_info[key];
        if (
          entry &&
          typeof entry.year === 'number' &&
          Number.isFinite(entry.year) &&
          typeof entry.quarter === 'string' &&
          /^Q[1-4]$/.test(entry.quarter)
        ) {
          periodsInfo[key] = { year: entry.year, quarter: entry.quarter };
        }
      }
    }

    geoCache.meta = {
      mobile: sanitizePeriodList(metaRaw?.mobile),
      fixed: sanitizePeriodList(metaRaw?.fixed),
      generated_at: typeof metaRaw?.generated_at === 'string' ? metaRaw.generated_at : '',
      periods_info: Object.keys(periodsInfo).length > 0 ? periodsInfo : undefined,
      period_schema: metaRaw?.period_schema && typeof metaRaw.period_schema === 'object' ? metaRaw.period_schema : undefined,
      methodology: metaRaw?.methodology && typeof metaRaw.methodology === 'object' ? metaRaw.methodology : undefined,
    };

    closeRings(rawMuniRaw);

    const validFeatures: Feature<Geometry, GeoJsonProperties>[] = [];
    const muniBboxes: MuniBboxEntry[] = [];

    if (Array.isArray(rawMuniRaw?.features)) {
      for (let i = 0; i < rawMuniRaw.features.length; i++) {
        const f = rawMuniRaw.features[i];
        const props = f?.properties;
        if (!props) continue;

        const rawName = props.NAME_2 || props.NAME_1 || props.name;
        if (typeof rawName !== 'string' || rawName.trim() === '') continue;

        const normalized = normalizeMuniName(rawName);
        props.muni_name = normalized;
        validFeatures.push(f);

        if (isPolygonFeature(f)) {
          const box = computePolygonBbox(f);
          if (box) {
            muniBboxes.push({
              name: normalized,
              bbox: box,
              polygon: f,
            });
          }
        }
      }
      rawMuniRaw.features = validFeatures;
    }

    muniBboxes.sort((a, b) => {
      const areaA = Math.abs((a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1]));
      const areaB = Math.abs((b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]));
      return areaA - areaB;
    });

    geoCache.rawMuni = rawMuniRaw;
    geoCache.muniBboxes = muniBboxes;
    geoCache.ready = true;
  })().catch(err => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

export function getCachedMetadata(): GeoCacheMetadata | null {
  return geoCache.meta;
}

export async function getMetadataApi(): Promise<GeoCacheMetadata | null> {
  await initClientData();
  return geoCache.meta;
}

function emptyStats(name: string): SpeedTestData {
  return {
    name,
    download: null,
    download_max: null,
    download_min: null,
    upload: null,
    upload_max: null,
    upload_min: null,
    ping: null,
    ping_max: null,
    ping_min: null,
    tests: 0,
    devices: 0,
    locations: 0,
    reliable: false,
  };
}

function computePolygonBbox(feature: PolygonFeature): BBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const geom = feature.geometry;
  const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  if (!Array.isArray(polygons)) return null;

  for (let p = 0; p < polygons.length; p++) {
    const rings = polygons[p];
    if (!Array.isArray(rings)) continue;
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      if (!Array.isArray(ring)) continue;
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i];
        if (!isValidCoordPair(pt)) continue;
        const x = pt[0];
        const y = pt[1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
}

function pointInRing(px: number, py: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersects =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPolygonFeature(px: number, py: number, feature: PolygonFeature): boolean {
  const geom = feature.geometry;
  const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  for (let p = 0; p < polygons.length; p++) {
    const rings = polygons[p];
    if (!rings || rings.length === 0 || !pointInRing(px, py, rings[0])) continue;
    let inHole = false;
    for (let h = 1; h < rings.length; h++) {
      if (pointInRing(px, py, rings[h])) {
        inHole = true;
        break;
      }
    }
    if (!inHole) return true;
  }
  return false;
}

function pointToSegmentDistanceSqMeters(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  metersPerDegLon: number
): number {
  const dx = (bx - ax) * metersPerDegLon;
  const dy = (by - ay) * METERS_PER_DEG_LAT;
  const wx = (px - ax) * metersPerDegLon;
  const wy = (py - ay) * METERS_PER_DEG_LAT;
  const denom = dx * dx + dy * dy;
  if (denom === 0) return wx * wx + wy * wy;
  const t = Math.max(0, Math.min(1, (wx * dx + wy * dy) / denom));
  const rx = wx - dx * t;
  const ry = wy - dy * t;
  return rx * rx + ry * ry;
}

function minDistanceToPolygonSqMeters(
  px: number,
  py: number,
  feature: PolygonFeature,
  metersPerDegLon: number
): number {
  let bestSq = Infinity;
  const geom = feature.geometry;
  const polygons = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;

  for (let p = 0; p < polygons.length; p++) {
    const rings = polygons[p];
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r];
      for (let i = 0; i < ring.length - 1; i++) {
        const a = ring[i];
        const b = ring[i + 1];
        const dSq = pointToSegmentDistanceSqMeters(px, py, a[0], a[1], b[0], b[1], metersPerDegLon);
        if (dSq < bestSq) bestSq = dSq;
      }
    }
  }
  return bestSq;
}

function findMuniForCoordinates(coords: number[]): string {
  if (!isValidCoordPair(coords)) return UNKNOWN_MUNI;
  const [x, y] = coords;

  // 1. Exact containment check (matches all inland tile centroids)
  for (let j = 0; j < geoCache.muniBboxes.length; j++) {
    const m = geoCache.muniBboxes[j];
    const [minX, minY, maxX, maxY] = m.bbox;
    if (x >= minX && x <= maxX && y >= minY && y <= maxY) {
      if (pointInPolygonFeature(x, y, m.polygon)) {
        return m.name;
      }
    }
  }

  // 2. Nearest-boundary fallback for near-shore sea tiles (e.g. Black Sea coastline)
  //    and sub-meter border slits between adjacent municipality polygons.
  const metersPerDegLon = METERS_PER_DEG_LON_EQ * Math.max(Math.cos((y * Math.PI) / 180), 0.1);
  const padLat = MAX_NEAR_BOUNDARY_DISTANCE_M / METERS_PER_DEG_LAT;
  const padLon = MAX_NEAR_BOUNDARY_DISTANCE_M / metersPerDegLon;

  let nearestName = UNKNOWN_MUNI;
  let nearestDistSq = MAX_NEAR_BOUNDARY_DISTANCE_SQ;

  for (let j = 0; j < geoCache.muniBboxes.length; j++) {
    const m = geoCache.muniBboxes[j];
    const [minX, minY, maxX, maxY] = m.bbox;
    if (
      x < minX - padLon ||
      x > maxX + padLon ||
      y < minY - padLat ||
      y > maxY + padLat
    ) {
      continue;
    }
    const distSq = minDistanceToPolygonSqMeters(x, y, m.polygon, metersPerDegLon);
    if (distSq <= nearestDistSq) {
      nearestDistSq = distSq;
      nearestName = m.name;
    }
  }

  return nearestName;
}

function loadAggPeriod(type: ConnectionType, periodId: string): Promise<CachedAggEntry> {
  const cacheKey = `${type}_${periodId}`;
  const cached = geoCache.aggPeriods[cacheKey];
  if (cached) {
    cached.lastAccessed = nextAccessTick();
    return Promise.resolve(cached);
  }

  if (cacheKey in activeAggLoads) {
    return activeAggLoads[cacheKey];
  }

  const loadPromise = (async (): Promise<CachedAggEntry> => {
    const aggRaw = await fetchJsonWithRetry<Record<string, Partial<SpeedTestData>> | null>(
      baseUrl + `georgia_${type}_${periodId}_agg.json`
    );
    const aggDict: Record<string, Partial<SpeedTestData>> =
      aggRaw && typeof aggRaw === 'object' ? aggRaw : {};

    const normalizedAggDict: Record<string, Partial<SpeedTestData>> = {};
    let nationalRaw: Partial<SpeedTestData> | undefined;
    for (const rawKey of Object.keys(aggDict)) {
      const entry = aggDict[rawKey];
      if (!entry || typeof entry !== 'object') continue;
      const trimmedKey = rawKey.trim();
      if (!trimmedKey) continue;
      if (trimmedKey === NATIONAL_KEY) {
        nationalRaw = entry;
        continue;
      }
      const normKey = normalizeMuniName(trimmedKey);
      if (Object.prototype.hasOwnProperty.call(normalizedAggDict, normKey)) {
        normalizedAggDict[normKey] = mergeAggStats(normalizedAggDict[normKey], entry);
      } else {
        normalizedAggDict[normKey] = entry;
      }
    }

    const nationalStats: SpeedTestData | null = nationalRaw
      ? sanitizeStats(NATIONAL_KEY, nationalRaw)
      : null;

    const muniFeatures: MunicipalityFeature[] = [];
    if (geoCache.rawMuni?.features) {
      const rawFeatures = geoCache.rawMuni.features;
      for (let i = 0; i < rawFeatures.length; i++) {
        const m = rawFeatures[i];
        const rawProps = m.properties ?? {};
        const muniName = typeof rawProps.muni_name === 'string'
          ? rawProps.muni_name
          : UNKNOWN_MUNI;
        const stats = Object.prototype.hasOwnProperty.call(normalizedAggDict, muniName)
          ? normalizedAggDict[muniName]
          : undefined;

        muniFeatures.push({
          type: "Feature",
          id: m.id,
          geometry: m.geometry,
          properties: sanitizeStats(muniName, stats),
        });
      }
    }

    const entry: CachedAggEntry = {
      agg: { type: "FeatureCollection", features: muniFeatures },
      nationalStats,
      lastAccessed: nextAccessTick(),
    };

    evictOldestIfFull(geoCache.aggPeriods, MAX_CACHED_AGG);
    geoCache.aggPeriods[cacheKey] = entry;
    return entry;
  })().finally(() => {
    delete activeAggLoads[cacheKey];
  });

  activeAggLoads[cacheKey] = loadPromise;
  return loadPromise;
}

function loadPointsPeriod(type: ConnectionType, periodId: string): Promise<CachedPointsEntry> {
  const cacheKey = `${type}_${periodId}`;
  const cached = geoCache.pointsPeriods[cacheKey];
  if (cached) {
    cached.lastAccessed = nextAccessTick();
    return Promise.resolve(cached);
  }

  if (cacheKey in activePointsLoads) {
    return activePointsLoads[cacheKey];
  }

  const loadPromise = (async (): Promise<CachedPointsEntry> => {
    const parsedPoints = await fetchJsonWithRetry<FeatureCollection<
      Geometry,
      Partial<SpeedTestData>
    >>(baseUrl + `georgia_${type}_${periodId}.geojson`);

    const pointFeatures: MunicipalityFeature[] = [];
    const muniPointCounts = new Map<string, number>();
    if (parsedPoints && Array.isArray(parsedPoints.features)) {
      for (let i = 0; i < parsedPoints.features.length; i++) {
        const feature = parsedPoints.features[i];
        if (!feature || !feature.geometry) continue;
        if (feature.geometry.type === 'Point' && !isValidCoordPair(feature.geometry.coordinates)) {
          continue;
        }
        const props = feature.properties ?? {};
        let resolvedMuni =
          typeof props.muni_name === 'string' && props.muni_name.trim() !== ''
            ? normalizeMuniName(props.muni_name)
            : undefined;
        let name = typeof props.name === 'string' && props.name.trim() !== '' ? props.name : '';

        if ((!resolvedMuni || resolvedMuni === UNKNOWN_MUNI) && feature.geometry.type === 'Point') {
          resolvedMuni = findMuniForCoordinates(feature.geometry.coordinates);
        }
        const labelMuni = resolvedMuni || UNKNOWN_MUNI;
        const nextNum = (muniPointCounts.get(labelMuni) ?? 0) + 1;
        muniPointCounts.set(labelMuni, nextNum);

        if (!name || !name.includes('#') || (labelMuni !== UNKNOWN_MUNI && name.startsWith(UNKNOWN_MUNI))) {
          name = `${labelMuni} #${nextNum}`;
        }

        pointFeatures.push({
          ...feature,
          properties: {
            name,
            muni_name: resolvedMuni,
            download: toPositiveNumberOrNull(props.download),
            upload: toPositiveNumberOrNull(props.upload),
            ping: toNonNegativeNumberOrNull(props.ping),
            lat_down_ms: toNonNegativeNumberOrNull(props.lat_down_ms),
            lat_up_ms: toNonNegativeNumberOrNull(props.lat_up_ms),
            tests: toNonNegativeInt(props.tests, 0),
            devices: props.devices !== undefined ? toNonNegativeInt(props.devices, 0) : undefined,
            reliable: typeof props.reliable === 'boolean' ? props.reliable : undefined,
            locations: props.locations !== undefined ? toNonNegativeInt(props.locations, 1) : 1,
          },
        });
      }
    }

    const entry: CachedPointsEntry = {
      points: { type: "FeatureCollection", features: pointFeatures },
      lastAccessed: nextAccessTick(),
    };

    evictOldestIfFull(geoCache.pointsPeriods, MAX_CACHED_POINTS);
    geoCache.pointsPeriods[cacheKey] = entry;
    return entry;
  })().finally(() => {
    delete activePointsLoads[cacheKey];
  });

  activePointsLoads[cacheKey] = loadPromise;
  return loadPromise;
}

export async function getDataApi(
  type: ConnectionType,
  view: ViewType,
  periodId?: string,
  externalSignal?: AbortSignal
): Promise<{
  features: FeatureCollection<Geometry, SpeedTestData> | null;
  nationalStats: SpeedTestData | null;
}> {
  await withAbort(initClientData(), externalSignal);
  const available = geoCache.meta?.[type] ?? [];
  const targetPeriod = periodId || available[0];

  if (!targetPeriod || !isValidPeriodId(targetPeriod)) {
    throw new Error(`No valid period available for ${type}`);
  }

  // Only download heavy points GeoJSON when points view is explicitly requested
  if (view === 'points') {
    const cacheKey = `${type}_${targetPeriod}`;
    const [pointsData, aggData] = await withAbort(
      Promise.all([
        loadPointsPeriod(type, targetPeriod),
        geoCache.aggPeriods[cacheKey]
          ? Promise.resolve(geoCache.aggPeriods[cacheKey])
          : loadAggPeriod(type, targetPeriod).catch(() => null),
      ]),
      externalSignal
    );
    return {
      features: pointsData.points,
      nationalStats: aggData?.nationalStats ?? null,
    };
  }

  const aggData = await withAbort(loadAggPeriod(type, targetPeriod), externalSignal);
  return {
    features: aggData.agg,
    nationalStats: aggData.nationalStats,
  };
}

function isValidTrendData(value: unknown): value is TrendData {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    Array.isArray(obj.national) &&
    obj.municipalities !== null &&
    typeof obj.municipalities === 'object' &&
    !Array.isArray(obj.municipalities)
  );
}

function countValidTrendPoints(series: TrendPoint[]): number {
  let count = 0;
  for (let i = 0; i < series.length; i++) {
    const p = series[i];
    if (
      p &&
      ((typeof p.download === 'number' && Number.isFinite(p.download) && p.download > 0) ||
        (typeof p.upload === 'number' && Number.isFinite(p.upload) && p.upload > 0) ||
        (typeof p.ping === 'number' && Number.isFinite(p.ping) && p.ping >= 0))
    ) {
      count += 1;
    }
  }
  return count;
}

export async function getTrendApi(type: ConnectionType): Promise<TrendData | null> {
  await initClientData();

  const existing = type === 'fixed' ? geoCache.trendFixed : geoCache.trendMobile;
  if (existing) return existing;

  if (!geoCache.trendPromises[type]) {
    const file = type === 'fixed' ? 'trend_fixed.json' : 'trend_mobile.json';
    geoCache.trendPromises[type] = fetchJsonWithRetry<unknown>(baseUrl + file)
      .then(data => {
        if (!isValidTrendData(data)) {
          throw new Error(`Invalid trend data format in ${file}`);
        }
        const normalizedMunis: TrendData['municipalities'] = {};
        const validCounts: Record<string, number> = {};
        for (const rawKey of Object.keys(data.municipalities)) {
          const trimmedKey = rawKey.trim();
          if (!trimmedKey) continue;
          const series = data.municipalities[rawKey];
          if (!Array.isArray(series)) continue;
          const normKey = normalizeMuniName(trimmedKey);
          const nextValid = countValidTrendPoints(series);
          const hasExisting = Object.prototype.hasOwnProperty.call(normalizedMunis, normKey);
          if (
            !hasExisting ||
            nextValid > validCounts[normKey] ||
            (nextValid === validCounts[normKey] && series.length > normalizedMunis[normKey].length)
          ) {
            normalizedMunis[normKey] = series;
            validCounts[normKey] = nextValid;
          }
        }
        const normalizedTrend: TrendData = {
          national: data.national,
          municipalities: normalizedMunis,
        };
        if (type === 'fixed') geoCache.trendFixed = normalizedTrend;
        else geoCache.trendMobile = normalizedTrend;
      })
      .catch(err => {
        geoCache.trendPromises[type] = null;
        throw err;
      });
  }

  await geoCache.trendPromises[type];
  return type === 'fixed' ? geoCache.trendFixed : geoCache.trendMobile;
}
