import { memo, useMemo, type ReactNode } from 'react';
import { SpeedTestData, TrendData } from '../types';
import { hasData } from '../utils';
import { Download, Upload, Activity, Hash, Laptop } from 'lucide-react';

interface PeriodInfo {
  year: number;
  quarter: string;
}

interface HeaderCardsProps {
  data: SpeedTestData | null;
  trendData: TrendData | null;
  selectedPeriod: string;
  periodsInfo?: Record<string, PeriodInfo>;
  isNational: boolean;
}

const PERIOD_RE = /^(\d{4})_(Q[1-4])$/;
const GAUGE_RADIUS = 30;
const GAUGE_CIRCUMFERENCE = 2 * Math.PI * GAUGE_RADIUS;
const GAUGE_MAX_MBPS = 200;

function parsePeriod(period: string): PeriodInfo | null {
  const match = period.match(PERIOD_RE);
  if (!match) return null;
  return { year: parseInt(match[1], 10), quarter: match[2] };
}

function normalizeQuarter(q: string): string {
  return q.replace('_', ' ');
}

function calcPercent(
  current: number | null | undefined,
  prev: number | null | undefined,
  allowZeroCurrent = false
): number | null {
  if (
    current == null ||
    prev == null ||
    !Number.isFinite(current) ||
    !Number.isFinite(prev) ||
    prev <= 0
  ) {
    return null;
  }
  if (allowZeroCurrent ? current < 0 : current <= 0) {
    return null;
  }
  return Math.round(((current - prev) / prev) * 100);
}

interface YoYDeltaProps {
  value: number | null | undefined;
  reverseColors?: boolean;
}

const YoYDelta = memo(function YoYDelta({ value, reverseColors = false }: YoYDeltaProps) {
  if (value == null) return null;
  const isPositive = value > 0;
  const isZero = value === 0;

  let colorClass = 'text-gray-400';
  if (!isZero) {
    colorClass = reverseColors
      ? isPositive
        ? 'text-red-400'
        : 'text-emerald-400'
      : isPositive
        ? 'text-emerald-400'
        : 'text-red-400';
  }

  const sign = isPositive ? '+' : '';
  const title = `წლიური ცვლილება: ${sign}${value}%${
    reverseColors && !isZero ? (isPositive ? ' (უარესი)' : ' (უკეთესი)') : ''
  }`;

  return (
    <span title={title} className={`text-[10px] font-bold ${colorClass} whitespace-nowrap tabular-nums`}>
      {sign}
      {value}% წლ.
    </span>
  );
});

interface MetricChipProps {
  icon: ReactNode;
  label: string;
  valueClass: string;
  value: string;
  unit?: string;
  yoy?: number | null;
  reverseYoyColors?: boolean;
}

const MetricChip = memo(function MetricChip({
  icon,
  label,
  valueClass,
  value,
  unit,
  yoy,
  reverseYoyColors = false,
}: MetricChipProps) {
  return (
    <div className="bg-slate-800/50 border border-white/5 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5 whitespace-nowrap">
      {icon}
      <span className="text-[10px] text-gray-400 font-bold uppercase">{label}</span>
      <span className={`text-xs md:text-[13px] font-black ${valueClass} leading-none tabular-nums`}>
        {value}
        {unit && value !== '—' && <span className="text-[9px] font-bold"> {unit}</span>}
      </span>
      <YoYDelta value={yoy} reverseColors={reverseYoyColors} />
    </div>
  );
});

export const HeaderCards = memo(function HeaderCards({
  data,
  trendData,
  selectedPeriod,
  periodsInfo,
  isNational,
}: HeaderCardsProps) {
  const currentTrendList = useMemo(() => {
    if (!trendData) return [];
    if (isNational) return trendData.national || [];
    const name = data?.name;
    if (!name || !trendData.municipalities) return [];
    return Object.prototype.hasOwnProperty.call(trendData.municipalities, name)
      ? trendData.municipalities[name]
      : [];
  }, [trendData, isNational, data?.name]);

  const yoyData = useMemo(() => {
    if (currentTrendList.length === 0 || !selectedPeriod || !data) return null;

    const info =
      periodsInfo && Object.prototype.hasOwnProperty.call(periodsInfo, selectedPeriod)
        ? periodsInfo[selectedPeriod]
        : parsePeriod(selectedPeriod);
    if (!info) return null;

    const prevPeriodString = `${info.year - 1} ${info.quarter}`;
    const prevData = currentTrendList.find(t => normalizeQuarter(t.quarter) === prevPeriodString);
    if (!prevData) return null;

    return {
      download: calcPercent(data.download, prevData.download, false),
      upload: calcPercent(data.upload, prevData.upload, false),
      ping: calcPercent(data.ping, prevData.ping, true),
    };
  }, [currentTrendList, selectedPeriod, periodsInfo, data]);

  if (!data) return null;

  const downloadValid = hasData(data, 'download');
  const uploadValid = hasData(data, 'upload');
  const pingValid = hasData(data, 'ping');

  const downloadValue = downloadValid ? (data.download as number) : 0;
  const dlPercent = downloadValid
    ? Math.min(Math.max((downloadValue / GAUGE_MAX_MBPS) * 100, 0), 100)
    : 0;
  const strokeDashoffset = GAUGE_CIRCUMFERENCE - (dlPercent / 100) * GAUGE_CIRCUMFERENCE;

  const testsCount =
    typeof data.tests === 'number' && Number.isFinite(data.tests) && data.tests > 0 ? data.tests : 0;
  const devicesCount =
    typeof data.devices === 'number' && Number.isFinite(data.devices) && data.devices > 0
      ? data.devices
      : 0;

  const heading = isNational ? 'საქართველოს' : data.name || 'ეროვნული საშუალო';

  return (
    <div className="flex flex-row items-center justify-between w-full bg-card px-3 md:px-4 py-1 gap-3 overflow-x-auto hide-scrollbar">
      {/* Title & Compact Circular Gauge */}
      <div className="flex items-center gap-2 shrink-0">
        <div
          className="relative w-9 h-9 flex items-center justify-center shrink-0"
          role="img"
          aria-label={`ჩამოტვირთვის სიჩქარე: ${downloadValid ? `${downloadValue.toFixed(1)} Mbps` : 'მონაცემი არ არის'}`}
          title={`ჩამოტვირთვა: ${downloadValid ? `${downloadValue.toFixed(1)} Mbps` : '—'} (სკალა: 0–${GAUGE_MAX_MBPS} Mbps)`}
        >
          <svg className="w-full h-full transform -rotate-90" viewBox="0 0 80 80">
            <circle
              cx="40"
              cy="40"
              r={GAUGE_RADIUS}
              fill="transparent"
              stroke="rgba(255,255,255,0.1)"
              strokeWidth="6"
            />
            {downloadValid && (
              <circle
                cx="40"
                cy="40"
                r={GAUGE_RADIUS}
                fill="transparent"
                stroke="#10b981"
                strokeWidth="6"
                strokeDasharray={GAUGE_CIRCUMFERENCE}
                strokeDashoffset={strokeDashoffset}
                strokeLinecap="round"
                className="transition-all duration-700 ease-out"
              />
            )}
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className="text-[11px] font-bold text-white leading-none tabular-nums">
              {downloadValid ? Math.round(downloadValue) : '—'}
            </span>
          </div>
        </div>

        <div className="flex flex-col justify-center leading-tight">
          <h2
            title={heading}
            className="text-sm md:text-[15px] font-bold text-white tracking-tight whitespace-nowrap"
          >
            {heading}
          </h2>
          <span className="text-[9px] font-bold text-gray-400 whitespace-nowrap">
            Speedtest დაშბორდი
          </span>
        </div>
      </div>

      {/* Single-Line Metric Cards */}
      <div className="flex items-center gap-1.5 shrink-0">
        <MetricChip
          icon={<Download size={11} className="text-emerald-400 shrink-0" />}
          label="ჩამოტვირთვა"
          valueClass="text-emerald-400"
          value={downloadValid ? downloadValue.toFixed(1) : '—'}
          unit="Mbps"
          yoy={yoyData?.download}
        />

        <MetricChip
          icon={<Upload size={11} className="text-blue-400 shrink-0" />}
          label="ატვირთვა"
          valueClass="text-blue-400"
          value={uploadValid ? (data.upload as number).toFixed(1) : '—'}
          unit="Mbps"
          yoy={yoyData?.upload}
        />

        <MetricChip
          icon={<Activity size={11} className="text-purple-400 shrink-0" />}
          label="Ping"
          valueClass="text-purple-400"
          value={pingValid ? String(Math.round(data.ping as number)) : '—'}
          unit="ms"
          yoy={yoyData?.ping}
          reverseYoyColors
        />

        <MetricChip
          icon={<Hash size={11} className="text-orange-400 shrink-0" />}
          label="ტესტები"
          valueClass="text-orange-400"
          value={testsCount.toLocaleString()}
        />

        {devicesCount > 0 && (
          <MetricChip
            icon={<Laptop size={11} className="text-cyan-400 shrink-0" />}
            label="მოწყ."
            valueClass="text-cyan-400"
            value={devicesCount.toLocaleString()}
          />
        )}
      </div>
    </div>
  );
});
