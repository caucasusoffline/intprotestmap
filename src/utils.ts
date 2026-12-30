import {
  ConnectionType,
  MIN_RELIABLE_TESTS,
  MetricType,
  MunicipalityFeature,
  SpeedTestData,
  UNKNOWN_MUNI,
  ViewType,
} from "./types";
import { getDataApi } from "./lib/api";

export { MIN_RELIABLE_TESTS };
export const NO_DATA_COLOR = '#475569';
export const ZERO_DATA_COLOR = '#64748b';

export async function fetchGeoData(
  type: ConnectionType = 'fixed',
  view: ViewType = 'municipality',
  period?: string,
  signal?: AbortSignal
): Promise<{ features: MunicipalityFeature[]; nationalStats: SpeedTestData | null }> {
  const data = await getDataApi(type, view, period, signal);
  return {
    features: data.features?.features ?? [],
    nationalStats: data.nationalStats ?? null,
  };
}

export const THRESHOLDS: Readonly<Record<MetricType, Readonly<Record<ConnectionType, readonly [number, number, number]>>>> = {
  download: {
    mobile: [50, 30, 15],
    fixed: [100, 50, 20],
  },
  upload: {
    mobile: [20, 10, 5],
    fixed: [50, 20, 10],
  },
  ping: {
    mobile: [30, 50, 80],
    fixed: [20, 40, 80],
  },
};

export function getColor(
  value: number | null | undefined,
  metric: MetricType = 'download',
  connectionType: ConnectionType = 'fixed'
): string {
  if (value == null || !Number.isFinite(value)) return NO_DATA_COLOR;
  if (metric !== 'ping' && value <= 0) return ZERO_DATA_COLOR;
  if (metric === 'ping' && value < 0) return NO_DATA_COLOR;
  const t = THRESHOLDS[metric][connectionType];

  if (metric === 'ping') {
    if (value <= t[0]) return '#10b981';
    if (value <= t[1]) return '#fbbf24';
    if (value <= t[2]) return '#f97316';
    return '#ef4444';
  }

  if (metric === 'download') {
    if (value >= t[0]) return '#10b981';
    if (value >= t[1]) return '#fbbf24';
    if (value >= t[2]) return '#f97316';
  } else {
    if (value >= t[0]) return '#3b82f6';
    if (value >= t[1]) return '#8b5cf6';
    if (value >= t[2]) return '#f43f5e';
  }
  return '#ef4444';
}

export function hasData(
  properties: SpeedTestData | null | undefined,
  metric: MetricType = 'download'
): boolean {
  const value = properties?.[metric];
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  return metric === 'ping' ? value >= 0 : value > 0;
}

export function hasAnyData(properties: SpeedTestData | null | undefined): boolean {
  return hasData(properties, 'download') || hasData(properties, 'upload') || hasData(properties, 'ping');
}

function validBound(val: unknown, fallback: number, allowZero: boolean): number {
  if (typeof val === 'number' && Number.isFinite(val) && (allowZero ? val >= 0 : val > 0)) {
    return val;
  }
  return fallback;
}

export function getNationalAverage(data: MunicipalityFeature[]): SpeedTestData {
  if (!data || data.length === 0) {
    return {
      name: "ეროვნული საშუალო",
      download: null,
      upload: null,
      ping: null,
      tests: 0,
      devices: 0,
      reliable: false,
    };
  }

  let totalDownWt = 0,
    totalUpWt = 0,
    totalPingWt = 0;
  let downWeights = 0,
    upWeights = 0,
    pingWeights = 0;
  let totalTests = 0,
    totalDevices = 0,
    totalLocations = 0;

  let minDown = Infinity,
    maxDown = -Infinity;
  let minUp = Infinity,
    maxUp = -Infinity;
  let minPing = Infinity,
    maxPing = -Infinity;
  const seenMunis = new Set<string>();

  for (let i = 0; i < data.length; i++) {
    const f = data[i];
    const p = f.properties;
    if (!p || p.name === UNKNOWN_MUNI) continue;

    // Multi-polygon municipalities (e.g. Sokhumi) appear twice in municipality view
    if (f.geometry?.type !== 'Point' && p.name) {
      if (seenMunis.has(p.name)) continue;
      seenMunis.add(p.name);
    }

    const tests = typeof p.tests === 'number' && Number.isFinite(p.tests) && p.tests > 0 ? p.tests : 0;
    if (tests <= 0) continue;

    const validDown = hasData(p, 'download');
    const validUp = hasData(p, 'upload');
    const validPing = hasData(p, 'ping');
    if (!validDown && !validUp && !validPing) continue;

    if (validDown) {
      const dl = p.download as number;
      totalDownWt += dl * tests;
      downWeights += tests;
      const lo = validBound(p.download_min, dl, false);
      const hi = validBound(p.download_max, dl, false);
      minDown = Math.min(minDown, lo);
      maxDown = Math.max(maxDown, hi);
    }
    if (validUp) {
      const ul = p.upload as number;
      totalUpWt += ul * tests;
      upWeights += tests;
      const lo = validBound(p.upload_min, ul, false);
      const hi = validBound(p.upload_max, ul, false);
      minUp = Math.min(minUp, lo);
      maxUp = Math.max(maxUp, hi);
    }
    if (validPing) {
      const pg = p.ping as number;
      totalPingWt += pg * tests;
      pingWeights += tests;
      const lo = validBound(p.ping_min, pg, true);
      const hi = validBound(p.ping_max, pg, true);
      minPing = Math.min(minPing, lo);
      maxPing = Math.max(maxPing, hi);
    }

    totalTests += tests;
    totalDevices += typeof p.devices === 'number' && Number.isFinite(p.devices) && p.devices > 0 ? p.devices : 0;
    totalLocations += typeof p.locations === 'number' && Number.isFinite(p.locations) && p.locations > 0
      ? p.locations
      : f.geometry?.type === 'Point' ? 1 : 0;
  }

  return {
    name: "ეროვნული საშუალო",
    download: downWeights > 0 ? Math.round((totalDownWt / downWeights) * 10) / 10 : null,
    download_min: minDown === Infinity ? null : minDown,
    download_max: maxDown === -Infinity ? null : maxDown,
    upload: upWeights > 0 ? Math.round((totalUpWt / upWeights) * 10) / 10 : null,
    upload_min: minUp === Infinity ? null : minUp,
    upload_max: maxUp === -Infinity ? null : maxUp,
    ping: pingWeights > 0 ? Math.round(totalPingWt / pingWeights) : null,
    ping_min: minPing === Infinity ? null : minPing,
    ping_max: maxPing === -Infinity ? null : maxPing,
    tests: totalTests,
    devices: totalDevices,
    locations: totalLocations,
    reliable: totalTests >= MIN_RELIABLE_TESTS,
  };
}
