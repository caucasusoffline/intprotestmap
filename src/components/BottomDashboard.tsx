import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CombinedTrendPoint,
  ConnectionType,
  MunicipalityFeature,
  SpeedTestData,
  TrendData,
  TrendPoint,
} from '../types';
import { Search, Map as MapIcon, X } from 'lucide-react';
import { TrendChart } from './TrendChart';

const KA_COLLATOR = new Intl.Collator('ka', { sensitivity: 'base' });
const EXCLUDED_MUNI_NAMES = new Set(['საქართველო', 'უცნობი მუნიციპალიტეტი']);
const QUARTER_RE = /^(\d{4})\s+(Q[1-4])$/;

interface BottomDashboardProps {
  geoData: MunicipalityFeature[];
  trendFixed: TrendData | null;
  trendMobile: TrendData | null;
  trendError?: string | null;
  onRetryTrends?: () => void;
  selectedMuni: string | null;
  onSelectMuni: (name: string) => void;
  onClearMuni?: () => void;
  connectionType: ConnectionType;
  setConnectionType: (type: ConnectionType) => void;
  lastUpdated?: string;
}

type SortKey = keyof SpeedTestData;
type SortDirection = 'asc' | 'desc';

interface SortConfig {
  key: SortKey;
  direction: SortDirection;
}

function hasAnyMetric(entry: TrendPoint): boolean {
  return entry.download != null || entry.upload != null || entry.ping != null;
}

function lookupMuniSeries(trend: TrendData | null, muni: string | null): TrendPoint[] | null {
  if (!muni || !trend?.municipalities) return null;
  return Object.prototype.hasOwnProperty.call(trend.municipalities, muni)
    ? trend.municipalities[muni]
    : null;
}

function buildQuarterKey(year: number, q: number): string {
  return `${year} Q${q}`;
}

function quarterStartUtcMs(year: number, q: number): number {
  return Date.UTC(year, (q - 1) * 3, 1);
}

function alignSeriesToQuarters(list: TrendPoint[], reference: TrendPoint[]): TrendPoint[] {
  if (list.length === 0 && reference.length === 0) return [];

  const byQuarter = new Map<string, TrendPoint>();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const existing = byQuarter.get(item.quarter);
    if (!existing || (!hasAnyMetric(existing) && hasAnyMetric(item))) {
      byQuarter.set(item.quarter, item);
    }
  }

  // Build ordered continuous calendar spine from reference (falling back to list)
  const spineSource = reference.length > 0 ? reference : list;
  const parsed: Array<{ year: number; q: number }> = [];
  for (let i = 0; i < spineSource.length; i++) {
    const m = spineSource[i].quarter.match(QUARTER_RE);
    if (m) {
      parsed.push({ year: Number(m[1]), q: Number(m[2][1]) });
    }
  }

  if (parsed.length === 0) {
    return reference.length > 0
      ? reference.map(ref => byQuarter.get(ref.quarter) ?? {
          quarter: ref.quarter,
          download: null,
          upload: null,
          ping: null,
          tests: 0,
          reliable: false,
          timestamp: ref.timestamp,
        })
      : list;
  }

  parsed.sort((a, b) => a.year - b.year || a.q - b.q);
  const start = parsed[0];
  const end = parsed[parsed.length - 1];

  const refTimestamps = new Map<string, number>();
  for (let i = 0; i < reference.length; i++) {
    refTimestamps.set(reference[i].quarter, reference[i].timestamp);
  }

  const aligned: TrendPoint[] = [];
  let y = start.year;
  let q = start.q;
  while (y < end.year || (y === end.year && q <= end.q)) {
    const key = buildQuarterKey(y, q);
    const existing = byQuarter.get(key);
    if (existing) {
      aligned.push(existing);
    } else {
      aligned.push({
        quarter: key,
        download: null,
        upload: null,
        ping: null,
        tests: 0,
        reliable: false,
        timestamp: refTimestamps.get(key) ?? quarterStartUtcMs(y, q),
      });
    }
    q += 1;
    if (q > 4) {
      q = 1;
      y += 1;
    }
  }
  return aligned;
}

function findLatestValid(list: TrendPoint[]): TrendPoint | undefined {
  for (let i = list.length - 1; i >= 0; i--) {
    if (hasAnyMetric(list[i])) return list[i];
  }
  return undefined;
}

function findLatestWithTests(list: TrendPoint[]): TrendPoint | undefined {
  for (let i = list.length - 1; i >= 0; i--) {
    if ((list[i].tests ?? 0) > 0) return list[i];
  }
  return undefined;
}

function formatQuarterPair(a: TrendPoint | undefined, b: TrendPoint | undefined): string {
  const qa = a?.quarter;
  const qb = b?.quarter;
  if (!qa && !qb) return '';
  if (qa && !qb) return ` (${qa})`;
  if (!qa && qb) return ` (${qb})`;
  if (qa === qb) return ` (${qa})`;
  return ` (${qa} / ${qb})`;
}

function formatSeriesTitle(selectedMuni: string | null, isFallback: boolean): string {
  if (!selectedMuni) return 'საქართველო';
  return isFallback ? `${selectedMuni} (ეროვნული საშუალო)` : selectedMuni;
}

function formatUpdatedDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return d.toLocaleDateString('ka-GE', { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

interface MuniRowProps {
  muni: SpeedTestData;
  isSelected: boolean;
  onSelect: (name: string) => void;
  rowRef?: (el: HTMLTableRowElement | null) => void;
}

const MuniRow = memo(function MuniRow({ muni, isSelected, onSelect, rowRef }: MuniRowProps) {
  const handleSelect = useCallback(() => {
    onSelect(muni.name);
  }, [onSelect, muni.name]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTableRowElement>) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onSelect(muni.name);
      }
    },
    [onSelect, muni.name]
  );

  return (
    <tr
      ref={rowRef}
      tabIndex={0}
      aria-current={isSelected ? 'true' : undefined}
      onClick={handleSelect}
      onKeyDown={handleKeyDown}
      className={`border-b border-white/5 cursor-pointer hover:bg-white/5 focus:outline-none focus-visible:bg-white/10 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/60 transition-colors ${
        isSelected ? 'bg-primary/10 shadow-[inset_2px_0_0_#14b8a6]' : ''
      }`}
    >
      <td className="px-2.5 py-1.5 font-semibold truncate max-w-[130px]" title={muni.name}>
        {muni.name}
      </td>
      <td className="px-1.5 py-1.5 text-right text-emerald-400 font-bold whitespace-nowrap tabular-nums">
        {muni.download != null ? muni.download.toFixed(1) : '—'}
      </td>
      <td className="px-1.5 py-1.5 text-right text-blue-400 whitespace-nowrap tabular-nums">
        {muni.upload != null ? muni.upload.toFixed(1) : '—'}
      </td>
      <td className="px-1.5 py-1.5 text-right text-purple-400 whitespace-nowrap tabular-nums">
        {muni.ping != null ? muni.ping.toFixed(0) : '—'}
      </td>
      <td className="px-2.5 py-1.5 text-right text-gray-400 whitespace-nowrap tabular-nums">
        {(muni.tests || 0).toLocaleString()}
      </td>
    </tr>
  );
});

interface SortHeaderProps {
  label: string;
  sortKey: SortKey;
  sortConfig: SortConfig;
  onSort: (key: SortKey) => void;
  align?: 'left' | 'right';
  className?: string;
  buttonPadding: string;
}

function SortHeader({
  label,
  sortKey,
  sortConfig,
  onSort,
  align = 'right',
  className = '',
  buttonPadding,
}: SortHeaderProps) {
  const isActive = sortConfig.key === sortKey;
  const arrow = isActive ? (sortConfig.direction === 'asc' ? ' ↑' : ' ↓') : '';
  const ariaSort = isActive ? (sortConfig.direction === 'asc' ? 'ascending' : 'descending') : 'none';

  return (
    <th
      scope="col"
      aria-sort={ariaSort}
      className={`p-0 whitespace-nowrap ${align === 'right' ? 'text-right' : 'text-left'} ${className}`}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={`w-full ${buttonPadding} ${
          align === 'right' ? 'text-right' : 'text-left'
        } cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/60 transition-colors ${
          isActive ? 'text-white' : 'text-inherit'
        }`}
      >
        {label}
        {arrow && <span className="text-primary">{arrow}</span>}
      </button>
    </th>
  );
}

export const BottomDashboard = memo(function BottomDashboard({
  geoData,
  trendFixed,
  trendMobile,
  trendError,
  onRetryTrends,
  selectedMuni,
  onSelectMuni,
  onClearMuni,
  connectionType,
  setConnectionType,
  lastUpdated,
}: BottomDashboardProps) {
  const [search, setSearch] = useState('');
  const [sortConfig, setSortConfig] = useState<SortConfig>({ key: 'download', direction: 'desc' });
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const selectedRowElRef = useRef<HTMLTableRowElement | null>(null);

  const uniqueMunis = useMemo(() => {
    const uniqueMap = new Map<string, SpeedTestData>();
    for (let i = 0; i < geoData.length; i++) {
      const m = geoData[i].properties;
      const name = m?.name;
      if (name && !EXCLUDED_MUNI_NAMES.has(name) && !uniqueMap.has(name)) {
        uniqueMap.set(name, m);
      }
    }
    return Array.from(uniqueMap.values());
  }, [geoData]);

  const munis = useMemo(() => {
    const searchLower = search.trim().toLowerCase();
    const filtered = searchLower
      ? uniqueMunis.filter(m => m.name.toLowerCase().includes(searchLower))
      : uniqueMunis;

    const dir = sortConfig.direction === 'asc' ? 1 : -1;
    const key = sortConfig.key;

    return [...filtered].sort((a, b) => {
      const aVal = a[key];
      const bVal = b[key];
      if (key === 'name') {
        return KA_COLLATOR.compare(String(aVal ?? ''), String(bVal ?? '')) * dir;
      }
      const aValid = typeof aVal === 'number' && Number.isFinite(aVal);
      const bValid = typeof bVal === 'number' && Number.isFinite(bVal);
      if (!aValid && !bValid) return 0;
      if (!aValid) return 1;
      if (!bValid) return -1;
      if (aVal < bVal) return -dir;
      if (aVal > bVal) return dir;
      return KA_COLLATOR.compare(a.name, b.name);
    });
  }, [uniqueMunis, search, sortConfig]);

  const handleSort = useCallback((key: SortKey) => {
    setSortConfig(current => {
      if (current.key === key) {
        return { key, direction: current.direction === 'desc' ? 'asc' : 'desc' };
      }
      return { key, direction: key === 'name' || key === 'ping' ? 'asc' : 'desc' };
    });
  }, []);

  const handleSearchKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' && e.currentTarget.value) {
      e.preventDefault();
      setSearch('');
    }
  }, []);

  const bindSelectedRowRef = useCallback((el: HTMLTableRowElement | null) => {
    selectedRowElRef.current = el;
  }, []);

  // Scroll only inside the municipality table container (never scroll the outer page)
  useEffect(() => {
    const container = tableScrollRef.current;
    const row = selectedRowElRef.current;
    if (!selectedMuni || !container || !row) return;

    const headerEl = container.querySelector('thead');
    const headerHeight = headerEl ? headerEl.getBoundingClientRect().height : 0;
    const cRect = container.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    const topGap = rRect.top - (cRect.top + headerHeight);
    const bottomGap = rRect.bottom - cRect.bottom;

    if (topGap < 0) {
      container.scrollTop += topGap - 4;
    } else if (bottomGap > 0) {
      container.scrollTop += bottomGap + 4;
    }
  }, [selectedMuni]);

  const chartModel = useMemo(() => {
    const natFixed = trendFixed?.national || [];
    const natMobile = trendMobile?.national || [];

    const fixedRaw = lookupMuniSeries(trendFixed, selectedMuni);
    const mobileRaw = lookupMuniSeries(trendMobile, selectedMuni);

    const isFixedFallback = Boolean(selectedMuni && trendFixed && !fixedRaw?.some(hasAnyMetric));
    const isMobileFallback = Boolean(selectedMuni && trendMobile && !mobileRaw?.some(hasAnyMetric));
    const bothCombinedFallback = Boolean(selectedMuni && isFixedFallback && isMobileFallback);

    const currentFixedTrend = !trendFixed
      ? []
      : selectedMuni && fixedRaw && !isFixedFallback
        ? alignSeriesToQuarters(fixedRaw, natFixed)
        : natFixed;

    const currentMobileTrend = !trendMobile
      ? []
      : selectedMuni && mobileRaw && !isMobileFallback
        ? alignSeriesToQuarters(mobileRaw, natMobile)
        : natMobile;

    const combinedFixedSrc = bothCombinedFallback
      ? natFixed
      : selectedMuni && isFixedFallback
        ? []
        : currentFixedTrend;

    const combinedMobileSrc = bothCombinedFallback
      ? natMobile
      : selectedMuni && isMobileFallback
        ? []
        : currentMobileTrend;

    const trendMap = new Map<string, CombinedTrendPoint>();
    for (let i = 0; i < combinedFixedSrc.length; i++) {
      const t = combinedFixedSrc[i];
      trendMap.set(t.quarter, {
        quarter: t.quarter,
        timestamp: t.timestamp,
        fixedPing: t.ping,
        fixedTests: t.tests ?? 0,
      });
    }
    for (let i = 0; i < combinedMobileSrc.length; i++) {
      const t = combinedMobileSrc[i];
      const existing = trendMap.get(t.quarter);
      if (existing) {
        existing.timestamp = existing.timestamp ?? t.timestamp;
        existing.mobilePing = t.ping;
        existing.mobileTests = t.tests ?? 0;
      } else {
        trendMap.set(t.quarter, {
          quarter: t.quarter,
          timestamp: t.timestamp,
          mobilePing: t.ping,
          mobileTests: t.tests ?? 0,
        });
      }
    }

    const combinedTrend = Array.from(trendMap.values()).sort((a, b) => {
      if (a.timestamp != null && b.timestamp != null) return a.timestamp - b.timestamp;
      return a.quarter.localeCompare(b.quarter);
    });

    const latestFixed = findLatestValid(currentFixedTrend);
    const latestMobile = findLatestValid(currentMobileTrend);
    const latestCombinedFixed = findLatestValid(combinedFixedSrc);
    const latestCombinedMobile = findLatestValid(combinedMobileSrc);
    const latestCombinedFixedTests = findLatestWithTests(combinedFixedSrc);
    const latestCombinedMobileTests = findLatestWithTests(combinedMobileSrc);

    return {
      currentFixedTrend,
      currentMobileTrend,
      combinedTrend,
      latestFixed,
      latestMobile,
      latestCombinedFixed,
      latestCombinedMobile,
      latestCombinedFixedTests,
      latestCombinedMobileTests,
      fixedTitle: formatSeriesTitle(selectedMuni, isFixedFallback),
      mobileTitle: formatSeriesTitle(selectedMuni, isMobileFallback),
      combinedTitle: formatSeriesTitle(selectedMuni, bothCombinedFallback),
    };
  }, [trendFixed, trendMobile, selectedMuni]);

  const formattedUpdated = useMemo(() => formatUpdatedDate(lastUpdated), [lastUpdated]);
  const isFiltered = search.trim().length > 0;

  return (
    <div className="w-full h-auto md:h-[430px] shrink-0 bg-[#0d1117] flex flex-col md:flex-row border-t border-white/10 z-[1000] text-white">
      {/* Left Panel: Municipalities */}
      <div className="w-full md:w-[370px] h-[320px] md:h-full border-b md:border-b-0 md:border-r border-white/10 flex flex-col shrink-0 bg-[#0d1117]">
        <div className="p-2.5 border-b border-white/10 flex flex-col gap-2 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-bold text-sm min-w-0">
              <MapIcon className="w-4 h-4 text-gray-400 shrink-0" />
              <span className="truncate">მუნიციპალიტეტები</span>
              {uniqueMunis.length > 0 && (
                <span className="text-[10px] font-semibold text-gray-500 tabular-nums shrink-0">
                  {isFiltered ? `${munis.length}/${uniqueMunis.length}` : uniqueMunis.length}
                </span>
              )}
            </div>
            {selectedMuni && onClearMuni && (
              <button
                type="button"
                onClick={onClearMuni}
                className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-primary/15 border border-primary/30 text-primary text-[10px] font-semibold hover:bg-primary/25 transition-colors cursor-pointer shrink-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/70"
                title="საქართველოს შეჯამებაზე დაბრუნება"
              >
                <span className="max-w-[110px] truncate">{selectedMuni}</span>
                <X size={11} />
              </button>
            )}
          </div>

          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-500 pointer-events-none" />
            <input
              type="text"
              aria-label="მუნიციპალიტეტის ძებნა"
              placeholder="მოძებნე ქალაქი/რეგიონი..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              className="w-full bg-[#161b22] border border-white/10 rounded-lg pl-8 pr-7 py-1.5 text-xs focus:outline-none focus:border-primary transition-colors"
            />
            {search && (
              <button
                type="button"
                aria-label="ძებნის გასუფთავება"
                onClick={() => setSearch('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-white cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>

          <div className="flex bg-[#161b22] rounded-lg p-0.5">
            <button
              type="button"
              aria-pressed={connectionType === 'fixed'}
              onClick={() => setConnectionType('fixed')}
              className={`flex-1 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 ${
                connectionType === 'fixed'
                  ? 'bg-[#004d26] text-[#22c55e]'
                  : 'text-gray-400 hover:text-white'
              }`}
            >
              ფიქსირებული
            </button>
            <button
              type="button"
              aria-pressed={connectionType === 'mobile'}
              onClick={() => setConnectionType('mobile')}
              className={`flex-1 py-1 text-[11px] font-semibold rounded-md transition-colors cursor-pointer focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/60 ${
                connectionType === 'mobile'
                  ? 'bg-[#003366] text-[#3b82f6]'
                  : 'text-gray-400 hover:text-white'
              }`}
            >
              მობილური
            </button>
          </div>
        </div>

        <div ref={tableScrollRef} className="flex-1 overflow-y-auto overflow-x-auto">
          <table className="w-full text-[11px] text-left">
            <thead className="sticky top-0 bg-[#0d1117] border-b border-white/10 text-gray-500 uppercase font-bold text-[10px] z-10">
              <tr>
                <SortHeader
                  label="სახელი"
                  sortKey="name"
                  sortConfig={sortConfig}
                  onSort={handleSort}
                  align="left"
                  buttonPadding="px-2.5 py-2"
                  className="hover:text-white"
                />
                <SortHeader
                  label="DOWN"
                  sortKey="download"
                  sortConfig={sortConfig}
                  onSort={handleSort}
                  buttonPadding="px-1.5 py-2"
                  className="text-emerald-500 hover:text-emerald-400"
                />
                <SortHeader
                  label="UP"
                  sortKey="upload"
                  sortConfig={sortConfig}
                  onSort={handleSort}
                  buttonPadding="px-1.5 py-2"
                  className="text-blue-500 hover:text-blue-400"
                />
                <SortHeader
                  label="PING"
                  sortKey="ping"
                  sortConfig={sortConfig}
                  onSort={handleSort}
                  buttonPadding="px-1.5 py-2"
                  className="text-purple-500 hover:text-purple-400"
                />
                <SortHeader
                  label="ტესტ."
                  sortKey="tests"
                  sortConfig={sortConfig}
                  onSort={handleSort}
                  buttonPadding="px-2.5 py-2"
                  className="hover:text-white"
                />
              </tr>
            </thead>
            <tbody>
              {munis.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-gray-500">
                    შედეგი არ მოიძებნა
                  </td>
                </tr>
              )}
              {munis.map(m => {
                const isSelected = selectedMuni === m.name;
                return (
                  <MuniRow
                    key={m.name}
                    muni={m}
                    isSelected={isSelected}
                    onSelect={onSelectMuni}
                    rowRef={isSelected ? bindSelectedRowRef : undefined}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Right Panel: Charts + Footer */}
      <div className="flex-1 flex flex-col bg-[#0d1117] min-h-0 overflow-hidden">
        {trendError && (
          <div className="mx-2.5 mt-2 px-3 py-1.5 rounded-lg bg-red-900/20 border border-red-500/30 flex items-center justify-between gap-2 text-[11px] text-red-300 shrink-0">
            <span>{trendError}</span>
            {onRetryTrends && (
              <button
                type="button"
                onClick={onRetryTrends}
                className="px-2 py-0.5 rounded bg-red-500/20 hover:bg-red-500/30 text-red-200 font-semibold transition-colors cursor-pointer"
              >
                ხელახლა
              </button>
            )}
          </div>
        )}
        <div className="flex-1 p-2.5 grid grid-cols-1 md:grid-cols-2 md:grid-rows-2 auto-rows-[200px] md:auto-rows-auto gap-2.5 overflow-y-auto overflow-x-hidden min-h-0">
          <TrendChart
            title={`${chartModel.fixedTitle} - ფიქსირებული${chartModel.latestFixed?.quarter ? ` (${chartModel.latestFixed.quarter})` : ''}`}
            data={chartModel.currentFixedTrend}
            pingValue={chartModel.latestFixed?.ping != null ? `${chartModel.latestFixed.ping.toFixed(0)} ms` : '—'}
            dotColor="bg-emerald-500"
            primaryColor="#10b981"
            secondaryColor="#f59e0b"
            primaryLabel="Download"
            secondaryLabel="Upload"
            primaryValue={chartModel.latestFixed?.download != null ? chartModel.latestFixed.download.toFixed(1) : '—'}
            secondaryValue={chartModel.latestFixed?.upload != null ? chartModel.latestFixed.upload.toFixed(1) : '—'}
            primaryKey="download"
            secondaryKey="upload"
            unit="Mbps"
          />
          <TrendChart
            title={`${chartModel.mobileTitle} - მობილური${chartModel.latestMobile?.quarter ? ` (${chartModel.latestMobile.quarter})` : ''}`}
            data={chartModel.currentMobileTrend}
            pingValue={chartModel.latestMobile?.ping != null ? `${chartModel.latestMobile.ping.toFixed(0)} ms` : '—'}
            dotColor="bg-blue-500"
            primaryColor="#3b82f6"
            secondaryColor="#ec4899"
            primaryLabel="Download"
            secondaryLabel="Upload"
            primaryValue={chartModel.latestMobile?.download != null ? chartModel.latestMobile.download.toFixed(1) : '—'}
            secondaryValue={chartModel.latestMobile?.upload != null ? chartModel.latestMobile.upload.toFixed(1) : '—'}
            primaryKey="download"
            secondaryKey="upload"
            unit="Mbps"
          />
          <TrendChart
            title={`${chartModel.combinedTitle} - Ping დინამიკა${formatQuarterPair(chartModel.latestCombinedFixed, chartModel.latestCombinedMobile)}`}
            data={chartModel.combinedTrend}
            pingValue=""
            dotColor="bg-yellow-500"
            primaryColor="#eab308"
            secondaryColor="#ec4899"
            primaryLabel="Fixed Ping"
            secondaryLabel="Mobile Ping"
            primaryValue={chartModel.latestCombinedFixed?.ping != null ? chartModel.latestCombinedFixed.ping.toFixed(0) : '—'}
            secondaryValue={chartModel.latestCombinedMobile?.ping != null ? chartModel.latestCombinedMobile.ping.toFixed(0) : '—'}
            primaryKey="fixedPing"
            secondaryKey="mobilePing"
            unit="ms"
          />
          <TrendChart
            title={`${chartModel.combinedTitle} - ტესტების დინამიკა${formatQuarterPair(chartModel.latestCombinedFixedTests, chartModel.latestCombinedMobileTests)}`}
            data={chartModel.combinedTrend}
            pingValue=""
            dotColor="bg-purple-500"
            primaryColor="#10b981"
            secondaryColor="#3b82f6"
            primaryLabel="ფიქს. ტესტები"
            secondaryLabel="მობ. ტესტები"
            primaryValue={chartModel.latestCombinedFixedTests?.tests != null ? chartModel.latestCombinedFixedTests.tests.toLocaleString() : '—'}
            secondaryValue={chartModel.latestCombinedMobileTests?.tests != null ? chartModel.latestCombinedMobileTests.tests.toLocaleString() : '—'}
            primaryKey="fixedTests"
            secondaryKey="mobileTests"
            unit=""
          />
        </div>
        <div className="px-4 py-1.5 border-t border-white/5 flex flex-wrap items-center justify-between gap-2 text-[10px] text-gray-500 shrink-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            <span>
              წყარო:{' '}
              <a
                href="https://github.com/teamookla/ookla-open-data"
                target="_blank"
                rel="noopener noreferrer"
                className="text-gray-400 hover:text-primary underline underline-offset-2"
              >
                Ookla Open Data
              </a>
            </span>
            <span
              className="text-gray-500"
              title="Ookla-ს Open Data იძლევა zoom-16 tile-ების საშუალოებს (Speedtest Global Index-ში მედიანა გამოიყენება). მოწყობილობები შეჯამებულია tile-ების დონეზე."
            >
              ტესტებით შეწონილი საშუალო • მოწყ. = tile-ების ჯამი
            </span>
          </div>
          {formattedUpdated && <span>განახლებულია: {formattedUpdated}</span>}
        </div>
      </div>
    </div>
  );
});