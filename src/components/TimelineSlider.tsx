import React, { memo, useCallback } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface TimelineSliderProps {
  periods: string[];
  selectedPeriod: string;
  onSelectPeriod: (period: string) => void;
  className?: string;
}

const PERIOD_RE = /^(\d{4})_(Q[1-4])$/;

function formatPeriodLabel(p: string): string {
  const match = p.match(PERIOD_RE);
  return match ? `${match[1]} ${match[2]}` : p;
}

export const TimelineSlider = memo(function TimelineSlider({
  periods,
  selectedPeriod,
  onSelectPeriod,
  className,
}: TimelineSliderProps) {
  const rawIndex = periods.indexOf(selectedPeriod);
  const currentIndex = rawIndex !== -1 ? rawIndex : 0;
  const maxIndex = Math.max(periods.length - 1, 0);

  const handleSliderChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const index = parseInt(e.target.value, 10);
      if (Number.isFinite(index) && index >= 0 && index < periods.length) {
        onSelectPeriod(periods[index]);
      }
    },
    [periods, onSelectPeriod]
  );

  const handlePrev = useCallback(() => {
    if (currentIndex > 0) {
      onSelectPeriod(periods[currentIndex - 1]);
    }
  }, [currentIndex, periods, onSelectPeriod]);

  const handleNext = useCallback(() => {
    if (currentIndex < periods.length - 1) {
      onSelectPeriod(periods[currentIndex + 1]);
    }
  }, [currentIndex, periods, onSelectPeriod]);

  if (!periods || periods.length === 0) return null;

  const activePeriod = periods[currentIndex];
  const activeLabel = formatPeriodLabel(activePeriod);
  const progressPercent = periods.length <= 1 ? 100 : (currentIndex / maxIndex) * 100;
  const isFirst = currentIndex <= 0;
  const isLatest = currentIndex >= maxIndex;

  const defaultClasses =
    'absolute bottom-6 left-1/2 -translate-x-1/2 z-[1000] w-[92%] md:w-[760px] bg-card/95 border border-white/10 rounded-2xl p-3 shadow-2xl backdrop-blur-xl';
  const containerClasses = className || defaultClasses;

  return (
    <div className={`${containerClasses} font-sans flex items-center gap-2 sm:gap-3 text-white min-w-0`}>
      <div className="hidden sm:block text-[10px] md:text-xs font-bold text-gray-400 uppercase tracking-widest shrink-0">
        კვარტალი
      </div>

      <button
        type="button"
        onClick={handlePrev}
        disabled={isFirst}
        aria-label="წინა კვარტალი"
        title="წინა კვარტალი"
        className="shrink-0 p-1 rounded-md text-gray-300 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
      >
        <ChevronLeft size={14} />
      </button>

      <div className="relative flex-1 flex items-center min-w-[90px] sm:min-w-[160px] h-5">
        <div
          aria-hidden="true"
          className="absolute inset-x-0 h-2 rounded-lg bg-gray-700 overflow-hidden pointer-events-none"
        >
          <div
            className="h-full bg-emerald-500 transition-[width] duration-100"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
        <input
          type="range"
          min={0}
          max={maxIndex}
          step={1}
          value={currentIndex}
          onChange={handleSliderChange}
          disabled={periods.length <= 1}
          aria-label="კვარტალის არჩევა"
          aria-valuetext={activeLabel}
          className="relative z-10 w-full h-5 bg-transparent appearance-none cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70 disabled:opacity-50 disabled:cursor-not-allowed [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-primary [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-white [&::-webkit-slider-thumb]:shadow-md [&::-webkit-slider-thumb]:transition-transform hover:[&::-webkit-slider-thumb]:scale-110 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:bg-primary [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-white [&::-moz-range-thumb]:shadow-md"
        />
      </div>

      <button
        type="button"
        onClick={handleNext}
        disabled={isLatest}
        aria-label="შემდეგი კვარტალი"
        title="შემდეგი კვარტალი"
        className="shrink-0 p-1 rounded-md text-gray-300 hover:text-white hover:bg-white/10 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
      >
        <ChevronRight size={14} />
      </button>

      <div className="flex items-center gap-2 shrink-0 min-w-[68px] sm:min-w-[116px] justify-end">
        <span className="font-bold text-xs md:text-sm tracking-wide text-primary whitespace-nowrap tabular-nums">
          {activeLabel}
        </span>
        {isLatest && (
          <span className="hidden sm:inline-block text-[10px] bg-primary/20 text-primary border border-primary/30 px-2 py-0.5 rounded-full font-bold whitespace-nowrap">
            უახლესი
          </span>
        )}
      </div>
    </div>
  );
});
