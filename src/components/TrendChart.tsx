import { memo, useCallback, useId, useMemo } from 'react';
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import { Activity } from 'lucide-react';
import { CombinedTrendPoint, TrendPoint } from '../types';

type ChartDatum = TrendPoint | CombinedTrendPoint;

interface TrendChartProps {
  title: string;
  data: ChartDatum[];
  pingValue: string;
  dotColor: string;
  primaryColor: string;
  secondaryColor: string;
  primaryLabel: string;
  secondaryLabel: string;
  primaryValue: string;
  secondaryValue: string;
  primaryKey: string;
  secondaryKey: string;
  unit: string;
}

function formatCompactAxis(value: number): string {
  if (!Number.isFinite(value)) return '';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) {
    const m = value / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (abs >= 1_000) {
    const k = value / 1_000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return `${value}`;
}

function formatPeriodLabel(label: unknown): string {
  return typeof label === 'string' ? label.replace('_', ' ') : String(label ?? '');
}

const CHART_MARGIN = { top: 8, right: 14, left: 0, bottom: 0 };
const X_AXIS_PADDING = { left: 4, right: 4 };
const AXIS_TICK_STYLE = { fontSize: 9, fill: '#9ca3af' };
const TOOLTIP_CONTENT_STYLE = {
  backgroundColor: '#1f2937',
  borderColor: '#374151',
  fontSize: '11px',
  borderRadius: '8px',
  whiteSpace: 'nowrap' as const,
  fontVariantNumeric: 'tabular-nums',
};
const TOOLTIP_WRAPPER_STYLE = {
  pointerEvents: 'none' as const,
  zIndex: 20,
  outline: 'none',
};
const ALLOW_ESCAPE_VIEW_BOX = { x: false, y: false };
const ACTIVE_DOT_CONFIG = { r: 4 };

export const TrendChart = memo(function TrendChart({
  title,
  data,
  pingValue,
  dotColor,
  primaryColor,
  secondaryColor,
  primaryLabel,
  secondaryLabel,
  primaryValue,
  secondaryValue,
  primaryKey,
  secondaryKey,
  unit,
}: TrendChartProps) {
  const uid = useId().replace(/:/g, '');
  const idPrimary = `grad-${uid}-${primaryKey}`;
  const idSecondary = `grad-${uid}-${secondaryKey}`;

  const hasRenderableData = useMemo(() => {
    for (let i = 0; i < data.length; i++) {
      const row = data[i] as unknown as Record<string, unknown>;
      const v1 = row[primaryKey];
      const v2 = row[secondaryKey];
      if (
        (typeof v1 === 'number' && Number.isFinite(v1)) ||
        (typeof v2 === 'number' && Number.isFinite(v2))
      ) {
        return true;
      }
    }
    return false;
  }, [data, primaryKey, secondaryKey]);

  const tooltipFormatter = useCallback(
    (
      value: number | string | ReadonlyArray<number | string> | undefined,
      name: string | number | undefined
    ) => {
      const raw = Array.isArray(value) ? value[0] : value;
      const num =
        raw === '' || raw == null
          ? NaN
          : typeof raw === 'number'
            ? raw
            : Number(raw);
      const formattedValue =
        !Number.isFinite(num)
          ? '—'
          : unit === ''
            ? Math.round(num).toLocaleString()
            : unit === 'ms'
              ? `${Math.round(num)} ${unit}`
              : `${num.toFixed(1)} ${unit}`;
      return [formattedValue, String(name ?? '')] as [string, string];
    },
    [unit]
  );

  return (
    <div className="bg-[#161b22] border border-white/10 rounded-xl p-2.5 flex flex-col min-h-0 min-w-0 overflow-hidden">
      <div className="flex justify-between items-center mb-1 gap-2 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <div className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} />
          <h3 className="font-bold text-xs truncate" title={title}>
            {title}
          </h3>
        </div>
        {pingValue && (
          <div className="text-[11px] bg-white/5 px-1.5 py-0.5 rounded text-gray-300 flex items-center gap-1 font-bold shrink-0 tabular-nums">
            <Activity size={11} /> {pingValue}
          </div>
        )}
      </div>

      <div className="flex justify-between gap-2 text-[10px] text-gray-400 font-bold uppercase mb-1.5 tabular-nums min-w-0">
        <div className="truncate min-w-0">
          {primaryLabel}{' '}
          <span className="text-sm ml-1" style={{ color: primaryColor }}>
            {primaryValue}
          </span>
          {unit && primaryValue !== '—' ? ` ${unit}` : ''}
        </div>
        <div className="truncate min-w-0 text-right">
          {secondaryLabel}{' '}
          <span className="text-sm ml-1" style={{ color: secondaryColor }}>
            {secondaryValue}
          </span>
          {unit && secondaryValue !== '—' ? ` ${unit}` : ''}
        </div>
      </div>

      <div className="relative flex-1 min-h-0 min-w-0 overflow-hidden">
        {!hasRenderableData ? (
          <div className="w-full h-full flex items-center justify-center text-[11px] text-gray-400">
            მონაცემები არ არის
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={100} debounce={50}>
            <AreaChart data={data} margin={CHART_MARGIN} accessibilityLayer={false}>
              <defs>
                <linearGradient id={idPrimary} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={primaryColor} stopOpacity={0.3} />
                  <stop offset="95%" stopColor={primaryColor} stopOpacity={0} />
                </linearGradient>
                <linearGradient id={idSecondary} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={secondaryColor} stopOpacity={0.3} />
                  <stop offset="95%" stopColor={secondaryColor} stopOpacity={0} />
                </linearGradient>
              </defs>
              <XAxis
                dataKey="quarter"
                tickFormatter={formatPeriodLabel}
                tick={AXIS_TICK_STYLE}
                axisLine={false}
                tickLine={false}
                minTickGap={24}
                padding={X_AXIS_PADDING}
              />
              <YAxis
                width={46}
                domain={[0, 'auto']}
                tickFormatter={formatCompactAxis}
                tick={AXIS_TICK_STYLE}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                isAnimationActive={false}
                offset={12}
                allowEscapeViewBox={ALLOW_ESCAPE_VIEW_BOX}
                labelFormatter={formatPeriodLabel}
                formatter={tooltipFormatter}
                contentStyle={TOOLTIP_CONTENT_STYLE}
                wrapperStyle={TOOLTIP_WRAPPER_STYLE}
              />
              <Area
                type="monotone"
                dataKey={primaryKey}
                name={primaryLabel}
                stroke={primaryColor}
                fillOpacity={1}
                fill={`url(#${idPrimary})`}
                strokeWidth={2}
                activeDot={ACTIVE_DOT_CONFIG}
                isAnimationActive={false}
                connectNulls={false}
              />
              <Area
                type="monotone"
                dataKey={secondaryKey}
                name={secondaryLabel}
                stroke={secondaryColor}
                fillOpacity={1}
                fill={`url(#${idSecondary})`}
                strokeWidth={2}
                activeDot={ACTIVE_DOT_CONFIG}
                isAnimationActive={false}
                connectNulls={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
});
