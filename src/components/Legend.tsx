import { memo, useId, useMemo, useState } from "react";
import { ConnectionType, MetricType, ViewType } from "../types";
import { THRESHOLDS } from "../utils";
import { ChevronDown, Layers } from "lucide-react";

interface LegendEntry {
  swatchClass: string;
  label: string;
}

const NO_DATA_SWATCH = "bg-slate-600"; // matches NO_DATA_COLOR (#475569)

const LEGEND_TOP_SWATCH: Record<MetricType, string> = {
  download: "bg-emerald-500",
  upload: "bg-blue-500",
  ping: "bg-emerald-500",
};

function buildLegendConfig(
  activeMetric: MetricType,
  connectionType: ConnectionType
): { title: string; items: LegendEntry[] } {
  const t = THRESHOLDS[activeMetric][connectionType];

  if (activeMetric === "upload") {
    return {
      title: "ატვირთვა (Mbps)",
      items: [
        { swatchClass: "bg-blue-500", label: `≥ ${t[0]} Mbps (სწრაფი)` },
        { swatchClass: "bg-violet-500", label: `${t[1]} – <${t[0]} Mbps (საშუალო)` },
        { swatchClass: "bg-rose-500", label: `${t[2]} – <${t[1]} Mbps (ნელი)` },
        { swatchClass: "bg-red-500", label: `< ${t[2]} Mbps (კრიტიკული)` },
        { swatchClass: NO_DATA_SWATCH, label: "მონაცემი არ არის" },
      ],
    };
  }

  if (activeMetric === "ping") {
    return {
      title: "დაყოვნება / Ping (ms)",
      items: [
        { swatchClass: "bg-emerald-500", label: `≤ ${t[0]} ms (იდეალური)` },
        { swatchClass: "bg-amber-400", label: `>${t[0]} – ${t[1]} ms (კარგი)` },
        { swatchClass: "bg-orange-500", label: `>${t[1]} – ${t[2]} ms (საშუალო)` },
        { swatchClass: "bg-red-500", label: `> ${t[2]} ms (ცუდი)` },
        { swatchClass: NO_DATA_SWATCH, label: "მონაცემი არ არის" },
      ],
    };
  }

  return {
    title: "ჩამოტვირთვა (Mbps)",
    items: [
      { swatchClass: "bg-emerald-500", label: `≥ ${t[0]} Mbps (სწრაფი)` },
      { swatchClass: "bg-amber-400", label: `${t[1]} – <${t[0]} Mbps (საშუალო)` },
      { swatchClass: "bg-orange-500", label: `${t[2]} – <${t[1]} Mbps (ნელი)` },
      { swatchClass: "bg-red-500", label: `< ${t[2]} Mbps (კრიტიკული)` },
      { swatchClass: NO_DATA_SWATCH, label: "მონაცემი არ არის" },
    ],
  };
}

export const Legend = memo(function Legend({
  activeMetric,
  connectionType,
  viewType = "municipality",
}: {
  activeMetric: MetricType;
  connectionType: ConnectionType;
  viewType?: ViewType;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const panelId = useId();

  const { title, items } = useMemo(
    () => buildLegendConfig(activeMetric, connectionType),
    [activeMetric, connectionType]
  );

  return (
    <div className="absolute bottom-3 right-2 md:bottom-4 md:right-4 z-[1000] rounded-xl bg-card/90 md:bg-card p-2 md:p-3 flex flex-col gap-1.5 border border-white/10 shadow-2xl backdrop-blur-xl text-white font-sans">
      <button
        type="button"
        onClick={() => setMobileOpen(prev => !prev)}
        aria-expanded={mobileOpen}
        aria-controls={panelId}
        className="flex md:hidden items-center justify-between gap-2 text-[10px] font-semibold text-gray-200 uppercase tracking-wider cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
      >
        <span className="flex items-center gap-1.5">
          <Layers size={11} className="text-primary shrink-0" />
          <span>ლეგენდა</span>
          <span
            aria-hidden="true"
            className={`w-2 h-2 rounded-sm ${LEGEND_TOP_SWATCH[activeMetric]}`}
          />
        </span>
        <ChevronDown
          size={12}
          className={`transition-transform ${mobileOpen ? "rotate-180" : ""}`}
        />
      </button>

      <h3 className="hidden md:block text-[10px] font-semibold text-gray-300 uppercase tracking-wider mb-0.5">
        {title}
      </h3>

      <div
        id={panelId}
        className={`${mobileOpen ? "flex" : "hidden"} md:flex flex-col gap-1 text-[10px] md:text-xs tabular-nums`}
      >
        <div className="md:hidden text-[9px] text-gray-400 font-semibold uppercase mb-0.5">
          {title}
        </div>
        {items.map(item => (
          <LegendItem key={item.label} swatchClass={item.swatchClass} label={item.label} />
        ))}
        {viewType === "points" && (
          <div className="pt-1 mt-0.5 border-t border-white/10 text-[9px] text-gray-400 leading-tight max-w-[175px]">
            წერტილი = zoom-16 tile (~460×610 მ) • ზომა = ტესტები
          </div>
        )}
      </div>
    </div>
  );
});

const LegendItem = memo(function LegendItem({ swatchClass, label }: LegendEntry) {
  return (
    <div className="flex items-center gap-1.5">
      <div className={`w-3 h-3 rounded shadow-sm shrink-0 ${swatchClass}`} />
      <span className="text-gray-200 whitespace-nowrap">{label}</span>
    </div>
  );
});
