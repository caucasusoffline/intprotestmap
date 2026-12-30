import { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { BottomDashboard } from "./components/BottomDashboard";
import { Legend } from "./components/Legend";
import { MapComponent } from "./components/MapComponent";
import { TimelineSlider } from "./components/TimelineSlider";
import { HeaderCards } from "./components/HeaderCards";
import {
  ConnectionType,
  MetricType,
  MunicipalityFeature,
  SpeedTestData,
  TrendData,
  UNKNOWN_MUNI,
  VALID_PERIOD_RE,
  ViewType,
} from "./types";
import { fetchGeoData, getNationalAverage } from "./utils";
import { Layers } from "lucide-react";
import { GeoCacheMetadata, getMetadataApi, getTrendApi } from "./lib/api";

const CONTROL_FOCUS_CLASS =
  "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70";

function isAbortLikeError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function readInitialUrlState() {
  const params = new URLSearchParams(window.location.search);
  const rawType = params.get('type');
  const rawView = params.get('view');
  const rawMetric = params.get('metric');
  const rawPeriod = params.get('period');
  const rawMuni = params.get('muni');

  const connectionType: ConnectionType =
    rawType === 'mobile' || rawType === 'fixed' ? rawType : 'fixed';
  const viewType: ViewType =
    rawView === 'points' || rawView === 'municipality' ? rawView : 'municipality';
  const activeMetric: MetricType =
    rawMetric === 'upload' || rawMetric === 'ping' || rawMetric === 'download'
      ? rawMetric
      : 'download';
  const selectedPeriod = rawPeriod && VALID_PERIOD_RE.test(rawPeriod) ? rawPeriod : '';
  const selectedMuni =
    rawMuni && rawMuni.trim().length > 0 && rawMuni.trim().length <= 80
      ? rawMuni.trim()
      : null;

  return { connectionType, viewType, activeMetric, selectedPeriod, selectedMuni };
}

export default function App() {
  const initialUrl = useMemo(() => readInitialUrlState(), []);
  const [connectionType, setConnectionType] = useState<ConnectionType>(initialUrl.connectionType);
  const [viewType, setViewType] = useState<ViewType>(initialUrl.viewType);
  const [activeSettings, setActiveSettings] = useState<{
    connectionType: ConnectionType;
    viewType: ViewType;
    period: string;
  }>({
    connectionType: initialUrl.connectionType,
    viewType: initialUrl.viewType,
    period: initialUrl.selectedPeriod,
  });
  const [metadata, setMetadata] = useState<GeoCacheMetadata | null>(null);
  const [geoData, setGeoData] = useState<MunicipalityFeature[]>([]);
  const [baseMuniData, setBaseMuniData] = useState<MunicipalityFeature[]>([]);
  const [nationalStats, setNationalStats] = useState<SpeedTestData | null>(null);
  const [selectedDataName, setSelectedDataName] = useState<string | null>(initialUrl.selectedMuni);
  const [isPinned, setIsPinned] = useState(Boolean(initialUrl.selectedMuni));
  const [isMetaLoading, setIsMetaLoading] = useState(true);
  const [isDataLoading, setIsDataLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeMetric, setActiveMetric] = useState<MetricType>(initialUrl.activeMetric);
  const [selectedPeriod, setSelectedPeriod] = useState<string>(initialUrl.selectedPeriod);
  const [retryKey, setRetryKey] = useState(0);
  const [trendFixed, setTrendFixed] = useState<TrendData | null>(null);
  const [trendMobile, setTrendMobile] = useState<TrendData | null>(null);
  const [trendError, setTrendError] = useState<string | null>(null);

  const metadataRef = useRef(metadata);
  const trendFixedRef = useRef(trendFixed);
  const trendMobileRef = useRef(trendMobile);
  const selectedDataNameRef = useRef(selectedDataName);
  const isPinnedRef = useRef(isPinned);
  const viewTypeRef = useRef(viewType);
  const activeViewRef = useRef(activeSettings.viewType);

  metadataRef.current = metadata;
  trendFixedRef.current = trendFixed;
  trendMobileRef.current = trendMobile;
  selectedDataNameRef.current = selectedDataName;
  isPinnedRef.current = isPinned;
  viewTypeRef.current = viewType;
  activeViewRef.current = activeSettings.viewType;

  // Fetch metadata once (and retry only if it failed to load)
  useEffect(() => {
    if (metadataRef.current) return;
    let ignore = false;
    setIsMetaLoading(true);
    setLoadError(null);
    getMetadataApi()
      .then(meta => {
        if (ignore) return;
        setMetadata(meta);
        if (!meta) {
          setLoadError("მეტადატა ცარიელია");
        }
        setIsMetaLoading(false);
      })
      .catch(err => {
        if (ignore) return;
        console.error("Failed to load metadata", err);
        setLoadError("მეტადატის ჩატვირთვა ვერ მოხერხდა");
        setIsMetaLoading(false);
      });

    return () => {
      ignore = true;
    };
  }, [retryKey]);

  const availablePeriods = useMemo(() => {
    const raw = metadata?.[connectionType] ?? [];
    const unique = new Set<string>();
    for (let i = 0; i < raw.length; i++) {
      if (VALID_PERIOD_RE.test(raw[i])) {
        unique.add(raw[i]);
      }
    }
    return Array.from(unique).sort();
  }, [metadata, connectionType]);

  const reversedPeriods = useMemo(
    () => [...availablePeriods].reverse(),
    [availablePeriods]
  );

  // Synchronously derive a valid period so switching connectionType never triggers a doomed fetch
  const effectivePeriod = useMemo(() => {
    if (availablePeriods.length === 0) return '';
    return selectedPeriod && availablePeriods.includes(selectedPeriod)
      ? selectedPeriod
      : availablePeriods[availablePeriods.length - 1];
  }, [availablePeriods, selectedPeriod]);

  // Keep selectedPeriod aligned when switching connectionType hides a previously selected quarter
  useEffect(() => {
    if (availablePeriods.length > 0 && selectedPeriod && !availablePeriods.includes(selectedPeriod)) {
      setSelectedPeriod(effectivePeriod);
    }
  }, [availablePeriods, selectedPeriod, effectivePeriod]);

  // Fetch trend data once (and retry any missing series when user retries)
  useEffect(() => {
    const needFixed = !trendFixedRef.current;
    const needMobile = !trendMobileRef.current;
    if (!needFixed && !needMobile) return;
    let ignore = false;
    async function loadTrends() {
      let fixedFailed = false;
      let mobileFailed = false;
      try {
        const [tFixed, tMobile] = await Promise.all([
          needFixed
            ? getTrendApi('fixed').catch(() => {
                fixedFailed = true;
                return null;
              })
            : Promise.resolve(null),
          needMobile
            ? getTrendApi('mobile').catch(() => {
                mobileFailed = true;
                return null;
              })
            : Promise.resolve(null),
        ]);
        if (!ignore) {
          if (tFixed) setTrendFixed(tFixed);
          if (tMobile) setTrendMobile(tMobile);
          if (fixedFailed || mobileFailed) {
            setTrendError("ტრენდების ჩატვირთვა ვერ მოხერხდა");
          } else {
            setTrendError(null);
          }
        }
      } catch (e) {
        console.error("Trend endpoint error", e);
        if (!ignore) setTrendError("ტრენდების ჩატვირთვა ვერ მოხერხდა");
      }
    }
    loadTrends();
    return () => {
      ignore = true;
    };
  }, [retryKey]);

  useEffect(() => {
    let ignore = false;
    const controller = new AbortController();

    async function loadData() {
      if (isMetaLoading) return;
      if (!effectivePeriod) {
        setGeoData([]);
        setBaseMuniData([]);
        setNationalStats(null);
        setIsDataLoading(false);
        return;
      }

      setIsDataLoading(true);
      setLoadError(null);
      try {
        let geoDataRes: MunicipalityFeature[];
        let muniDataRes: MunicipalityFeature[] = [];
        let fetchedNationalStats: SpeedTestData | null = null;

        if (viewType === 'points') {
          const [pointsRes, muniRes] = await Promise.all([
            fetchGeoData(connectionType, 'points', effectivePeriod, controller.signal),
            fetchGeoData(connectionType, 'municipality', effectivePeriod, controller.signal),
          ]);
          geoDataRes = pointsRes.features;
          muniDataRes = muniRes.features;
          fetchedNationalStats = muniRes.nationalStats;
        } else {
          const res = await fetchGeoData(connectionType, 'municipality', effectivePeriod, controller.signal);
          geoDataRes = res.features;
          fetchedNationalStats = res.nationalStats;
        }

        if (ignore) return;
        setGeoData(geoDataRes);
        setNationalStats(fetchedNationalStats);
        setBaseMuniData(viewType === 'points' ? muniDataRes : []);
        setActiveSettings({ connectionType, viewType, period: effectivePeriod });
      } catch (error: unknown) {
        if (!isAbortLikeError(error)) {
          console.error("Error loading geo data:", error);
          if (!ignore) {
            setLoadError(error instanceof Error ? error.message : "Failed to load data");
            setGeoData([]);
            setBaseMuniData([]);
            setNationalStats(null);
          }
        }
      } finally {
        if (!ignore) setIsDataLoading(false);
      }
    }

    loadData();
    return () => {
      ignore = true;
      controller.abort();
    };
  }, [connectionType, viewType, effectivePeriod, isMetaLoading, retryKey]);

  const nationalAverage = useMemo(() => {
    if (nationalStats) return nationalStats;
    const source =
      activeSettings.viewType === 'points' && baseMuniData.length > 0
        ? baseMuniData
        : geoData;
    return source.length > 0 ? getNationalAverage(source) : null;
  }, [nationalStats, activeSettings.viewType, baseMuniData, geoData]);

  // Referentially stable handlers via refs so hovering never re-renders MapComponent
  const handleFeatureHover = useCallback((data: SpeedTestData) => {
    if (!isPinnedRef.current && activeViewRef.current !== 'points') {
      setSelectedDataName(data.name);
    }
  }, []);

  const handleFeatureOut = useCallback(() => {
    if (!isPinnedRef.current && activeViewRef.current !== 'points') {
      setSelectedDataName(null);
    }
  }, []);

  const handleFeatureClick = useCallback((data: SpeedTestData) => {
    if (activeViewRef.current === 'points') {
      if (data.muni_name && data.muni_name !== UNKNOWN_MUNI) {
        setSelectedDataName(data.muni_name);
        setIsPinned(true);
      }
      return;
    }

    if (selectedDataNameRef.current === data.name && isPinnedRef.current) {
      setIsPinned(false);
      setSelectedDataName(null);
    } else {
      setIsPinned(true);
      setSelectedDataName(data.name);
    }
  }, []);

  const handleSelectMuni = useCallback((name: string) => {
    setSelectedDataName(name);
    setIsPinned(true);
  }, []);

  const handleClearMuni = useCallback(() => {
    setSelectedDataName(null);
    setIsPinned(false);
  }, []);

  const handleRetry = useCallback(() => {
    setRetryKey(k => k + 1);
  }, []);

  const handleViewTypeChange = useCallback((nextView: ViewType) => {
    if (viewTypeRef.current !== nextView) {
      setIsPinned(false);
      setSelectedDataName(null);
      setViewType(nextView);
    }
  }, []);

  // Sync current view state into URL query parameters once metadata has resolved
  useEffect(() => {
    if (isMetaLoading) return;
    const params = new URLSearchParams();
    params.set('type', connectionType);
    params.set('view', viewType);
    params.set('metric', activeMetric);
    if (effectivePeriod) params.set('period', effectivePeriod);
    if (isPinned && selectedDataName) params.set('muni', selectedDataName);
    const nextSearch = `?${params.toString()}`;
    if (window.location.search !== nextSearch) {
      try {
        window.history.replaceState(null, '', `${window.location.pathname}${nextSearch}`);
      } catch {
        // Ignore history restriction errors in sandboxed iframes
      }
    }
  }, [isMetaLoading, connectionType, viewType, activeMetric, effectivePeriod, isPinned, selectedDataName]);

  const activeTrendData = activeSettings.connectionType === 'fixed' ? trendFixed : trendMobile;

  return (
    <div className="flex flex-col w-full h-[100dvh] overflow-y-auto bg-dark text-white font-sans">
      {/* Top Header (desktop + compact mobile summary) */}
      <div className="flex flex-col w-full shrink-0 sticky top-0 z-[2000] bg-card shadow-lg">
        <HeaderCards
          data={nationalAverage}
          trendData={activeTrendData}
          selectedPeriod={activeSettings.period || effectivePeriod}
          periodsInfo={metadata?.periods_info}
          isNational={true}
        />

        {/* Desktop Timeline & Controls */}
        <div className="hidden md:flex w-full bg-[#111827] px-3 md:px-4 py-1 border-y border-[#1f2937] justify-center items-center shadow-md overflow-x-auto hide-scrollbar">
          <div className="flex items-center gap-2.5 w-full">
            <TimelineSlider
              periods={availablePeriods}
              selectedPeriod={effectivePeriod}
              onSelectPeriod={setSelectedPeriod}
              className="flex-1 min-w-[340px] lg:min-w-[440px] bg-card border border-white/10 rounded-lg px-3 py-1 flex items-center gap-3 text-white"
            />

            {/* Connection Type Toggle */}
            <div className="bg-card border border-white/10 rounded-lg p-1 flex items-center shadow-xl backdrop-blur-xl shrink-0">
              <button
                type="button"
                aria-pressed={connectionType === 'fixed'}
                onClick={() => setConnectionType('fixed')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-all ${CONTROL_FOCUS_CLASS} ${
                  connectionType === 'fixed'
                    ? 'bg-primary/20 text-primary'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                ფიქსირებული
              </button>
              <button
                type="button"
                aria-pressed={connectionType === 'mobile'}
                onClick={() => setConnectionType('mobile')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-all ${CONTROL_FOCUS_CLASS} ${
                  connectionType === 'mobile'
                    ? 'bg-primary/20 text-primary'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                მობილური
              </button>
            </div>

            {/* Metric Type Toggle */}
            <div className="bg-card border border-white/10 rounded-lg p-1 flex items-center shadow-xl backdrop-blur-xl shrink-0">
              <button
                type="button"
                aria-pressed={activeMetric === 'download'}
                onClick={() => setActiveMetric('download')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors ${CONTROL_FOCUS_CLASS} ${
                  activeMetric === 'download'
                    ? 'bg-emerald-500/20 text-emerald-400 font-bold'
                    : 'text-gray-400 hover:text-white'
                }`}
              >
                ჩამოტვირთვა
              </button>
              <button
                type="button"
                aria-pressed={activeMetric === 'upload'}
                onClick={() => setActiveMetric('upload')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors ${CONTROL_FOCUS_CLASS} ${
                  activeMetric === 'upload'
                    ? 'bg-blue-500/20 text-blue-400 font-bold'
                    : 'text-gray-400 hover:text-white'
                }`}
              >
                ატვირთვა
              </button>
              <button
                type="button"
                aria-pressed={activeMetric === 'ping'}
                onClick={() => setActiveMetric('ping')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors ${CONTROL_FOCUS_CLASS} ${
                  activeMetric === 'ping'
                    ? 'bg-purple-500/20 text-purple-400 font-bold'
                    : 'text-gray-400 hover:text-white'
                }`}
              >
                Ping
              </button>
            </div>

            {/* View Type Toggle */}
            <div className="bg-card border border-white/10 rounded-lg p-1 flex items-center shadow-xl backdrop-blur-xl shrink-0">
              <button
                type="button"
                aria-pressed={viewType === 'municipality'}
                onClick={() => handleViewTypeChange('municipality')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-all ${CONTROL_FOCUS_CLASS} ${
                  viewType === 'municipality'
                    ? 'bg-primary/20 text-primary'
                    : 'text-slate-400 hover:text-white'
                }`}
                title="მუნიციპალიტეტები"
              >
                მუნიციპალიტეტები
              </button>
              <button
                type="button"
                aria-pressed={viewType === 'points'}
                onClick={() => handleViewTypeChange('points')}
                className={`px-3 py-1 text-xs font-semibold rounded-md transition-all flex items-center gap-1.5 ${CONTROL_FOCUS_CLASS} ${
                  viewType === 'points'
                    ? 'bg-primary/20 text-primary'
                    : 'text-slate-400 hover:text-white'
                }`}
                title="წერტილოვანი"
              >
                <Layers size={14} />
                წერტილები
              </button>
            </div>
          </div>
        </div>

        {/* Mobile Controls Bar */}
        <div className="flex md:hidden flex-col gap-1.5 p-2 bg-[#111827] border-y border-[#1f2937]">
          <div className="flex gap-1.5 w-full">
            <div className="bg-slate-800/60 p-0.5 rounded-lg flex items-center flex-1 border border-white/5">
              <button
                type="button"
                aria-pressed={connectionType === 'fixed'}
                onClick={() => setConnectionType('fixed')}
                className={`px-1 py-1 text-[10px] font-bold rounded-md transition-all flex-1 text-center ${CONTROL_FOCUS_CLASS} ${
                  connectionType === 'fixed'
                    ? 'bg-primary/25 text-primary'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                ფიქსირებული
              </button>
              <button
                type="button"
                aria-pressed={connectionType === 'mobile'}
                onClick={() => setConnectionType('mobile')}
                className={`px-1 py-1 text-[10px] font-bold rounded-md transition-all flex-1 text-center ${CONTROL_FOCUS_CLASS} ${
                  connectionType === 'mobile'
                    ? 'bg-primary/25 text-primary'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                მობილური
              </button>
            </div>

            <div className="bg-slate-800/60 p-0.5 rounded-lg flex items-center flex-1 border border-white/5">
              <button
                type="button"
                aria-pressed={viewType === 'municipality'}
                onClick={() => handleViewTypeChange('municipality')}
                className={`px-1 py-1 text-[10px] font-bold rounded-md transition-all flex-1 text-center ${CONTROL_FOCUS_CLASS} ${
                  viewType === 'municipality'
                    ? 'bg-primary/25 text-primary'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                მუნიც.
              </button>
              <button
                type="button"
                aria-pressed={viewType === 'points'}
                onClick={() => handleViewTypeChange('points')}
                className={`px-1 py-1 text-[10px] font-bold rounded-md transition-all flex-1 text-center ${CONTROL_FOCUS_CLASS} ${
                  viewType === 'points'
                    ? 'bg-primary/25 text-primary'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                წერტილები
              </button>
            </div>
          </div>

          <div className="flex gap-1.5 w-full items-center">
            <div className="bg-slate-800/60 p-0.5 rounded-lg flex items-center flex-1 border border-white/5 gap-0.5">
              <button
                type="button"
                aria-pressed={activeMetric === 'download'}
                onClick={() => setActiveMetric('download')}
                className={`px-1 py-1 rounded-md text-[10px] font-bold transition-colors flex-1 text-center ${CONTROL_FOCUS_CLASS} ${
                  activeMetric === 'download'
                    ? 'bg-emerald-500/20 text-emerald-400'
                    : 'text-gray-400 hover:text-white'
                }`}
              >
                ჩამოტვ.
              </button>
              <button
                type="button"
                aria-pressed={activeMetric === 'upload'}
                onClick={() => setActiveMetric('upload')}
                className={`px-1 py-1 rounded-md text-[10px] font-bold transition-colors flex-1 text-center ${CONTROL_FOCUS_CLASS} ${
                  activeMetric === 'upload'
                    ? 'bg-blue-500/20 text-blue-400'
                    : 'text-gray-400 hover:text-white'
                }`}
              >
                ატვირთ.
              </button>
              <button
                type="button"
                aria-pressed={activeMetric === 'ping'}
                onClick={() => setActiveMetric('ping')}
                className={`px-1 py-1 rounded-md text-[10px] font-bold transition-colors flex-1 text-center ${CONTROL_FOCUS_CLASS} ${
                  activeMetric === 'ping'
                    ? 'bg-purple-500/20 text-purple-400'
                    : 'text-gray-400 hover:text-white'
                }`}
              >
                Ping
              </button>
            </div>

            {reversedPeriods.length > 0 && (
              <select
                value={effectivePeriod}
                onChange={e => setSelectedPeriod(e.target.value)}
                aria-label="კვარტალის არჩევა"
                className={`bg-slate-800/80 border border-white/10 rounded-lg px-2 py-1 text-[10px] font-bold text-primary tabular-nums ${CONTROL_FOCUS_CLASS}`}
              >
                {reversedPeriods.map(p => (
                  <option key={p} value={p}>
                    {p.replace('_', ' ')}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      </div>

      <div className="relative flex-1 w-full flex flex-col">
        <div className="relative w-full h-[40vh] min-h-[280px] max-h-[420px] shrink-0 z-0">
          <MapComponent
            geoData={geoData}
            baseMuniData={baseMuniData}
            onFeatureHover={handleFeatureHover}
            onFeatureOut={handleFeatureOut}
            onFeatureClick={handleFeatureClick}
            activeMetric={activeMetric}
            selectedFeatureName={selectedDataName || undefined}
            viewType={activeSettings.viewType}
            connectionType={activeSettings.connectionType}
          />

          <Legend
            activeMetric={activeMetric}
            connectionType={activeSettings.connectionType}
            viewType={activeSettings.viewType}
          />

          {(isMetaLoading || isDataLoading) &&
            (geoData.length === 0 ? (
              <div className="absolute inset-0 z-[1500] bg-dark/80 backdrop-blur-sm flex flex-col items-center justify-center">
                <div className="w-12 h-12 border-4 border-primary/30 border-t-primary rounded-full animate-spin mb-4" />
                <p className="font-sans text-gray-400">მონაცემების ჩატვირთვა...</p>
              </div>
            ) : (
              <div className="absolute top-3 left-1/2 -translate-x-1/2 z-[1500] bg-card/95 border border-white/10 rounded-full px-3 py-1 flex items-center gap-2 shadow-lg pointer-events-none">
                <div className="w-3 h-3 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
                <span className="text-[11px] font-semibold text-gray-200">განახლება...</span>
              </div>
            ))}

          {loadError && !(isMetaLoading || isDataLoading) && (
            <div className="absolute inset-0 z-[1500] bg-dark/80 backdrop-blur-sm flex flex-col items-center justify-center gap-3 px-4">
              <p className="font-sans text-red-400 bg-red-900/20 px-4 py-2 rounded-lg border border-red-500/30 text-center">
                შეცდომა: {loadError}
              </p>
              <button
                type="button"
                onClick={handleRetry}
                className={`px-4 py-1.5 text-xs font-semibold rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors ${CONTROL_FOCUS_CLASS}`}
              >
                ხელახლა ცდა
              </button>
            </div>
          )}
        </div>

        <BottomDashboard
          geoData={activeSettings.viewType === 'points' ? baseMuniData : geoData}
          trendFixed={trendFixed}
          trendMobile={trendMobile}
          trendError={trendError}
          onRetryTrends={handleRetry}
          selectedMuni={selectedDataName}
          onSelectMuni={handleSelectMuni}
          onClearMuni={handleClearMuni}
          connectionType={connectionType}
          setConnectionType={setConnectionType}
          lastUpdated={metadata?.generated_at}
        />
      </div>
    </div>
  );
}
