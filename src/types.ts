import { Feature, Geometry } from "geojson";

export type ConnectionType = 'fixed' | 'mobile';
export type ViewType = 'municipality' | 'points';
export type MetricType = 'download' | 'upload' | 'ping';

export const NATIONAL_KEY = 'საქართველო';
export const UNKNOWN_MUNI = 'უცნობი მუნიციპალიტეტი';
export const MIN_RELIABLE_TESTS = 10;
export const PERIOD_ID_RE = /^\d{4}_Q[1-4]$/;
export const VALID_PERIOD_RE = /^(2019|20[2-9][0-9])_Q[1-4]$/;

export interface PeriodInfo {
  year: number;
  quarter: string;
}

export interface SpeedTestData {
  name: string;
  muni_name?: string;
  download: number | null;
  upload: number | null;
  ping: number | null;
  tests: number;
  devices?: number;
  reliable?: boolean;
  locations?: number;

  download_max?: number | null;
  download_min?: number | null;
  upload_max?: number | null;
  upload_min?: number | null;
  ping_max?: number | null;
  ping_min?: number | null;
  lat_down_ms?: number | null;
  lat_up_ms?: number | null;
}

export type MunicipalityFeature = Feature<Geometry, SpeedTestData>;

export interface TrendPoint {
  quarter: string;
  download: number | null;
  upload: number | null;
  ping: number | null;
  timestamp: number;
  tests?: number;
  reliable?: boolean;
}

export interface CombinedTrendPoint {
  quarter: string;
  timestamp?: number;
  fixedPing?: number | null;
  fixedTests?: number;
  mobilePing?: number | null;
  mobileTests?: number;
}

export interface TrendData {
  national: TrendPoint[];
  municipalities: Record<string, TrendPoint[]>;
}