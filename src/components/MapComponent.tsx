import { useEffect, useRef, memo, useMemo, useCallback } from "react";
import { MapContainer, TileLayer, GeoJSON, ZoomControl, useMap } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { GeoJsonObject } from "geojson";
import { ConnectionType, MetricType, MunicipalityFeature, SpeedTestData, ViewType } from "../types";
import { getColor, hasAnyData, hasData, NO_DATA_COLOR, ZERO_DATA_COLOR } from "../utils";
import { RotateCcw } from "lucide-react";

interface MapComponentProps {
  geoData: MunicipalityFeature[];
  baseMuniData?: MunicipalityFeature[];
  onFeatureHover: (data: SpeedTestData) => void;
  onFeatureOut: () => void;
  onFeatureClick?: (data: SpeedTestData) => void;
  activeMetric: MetricType;
  selectedFeatureName?: string;
  viewType: ViewType;
  connectionType: ConnectionType;
}

type FeatureLayer = L.Path & {
  feature?: MunicipalityFeature;
  getBounds?: () => L.LatLngBounds;
  getLatLng?: () => L.LatLng;
};

const GEORGIA_BOUNDS: L.LatLngBoundsExpression = [
  [41.05, 40.0],
  [43.58, 46.75],
];

const INITIAL_CENTER: L.LatLngExpression = [42.0, 43.5];

const BASE_MUNI_STYLE: L.PathOptions = {
  fillColor: "transparent",
  weight: 1,
  opacity: 0.65,
  color: "rgba(255,255,255,0.32)",
  fillOpacity: 0,
};

const BASE_MUNI_SELECTED_STYLE: L.PathOptions = {
  fillColor: "#14b8a6",
  weight: 2.5,
  opacity: 0.95,
  color: "#ffffff",
  fillOpacity: 0.08,
};

const IS_COARSE_POINTER =
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse)").matches;

function computePointRadius(
  zoom: number,
  tests: number | undefined,
  hasActiveMetric: boolean
): number {
  if (!hasActiveMetric) return 2;
  const safeTests = Math.max(tests ?? 1, 1);
  const logFactor = Math.min(Math.log10(safeTests), 2.4); // 1 -> 0, 10 -> 1, 250+ -> 2.4

  let base = 2.0;
  let scale = 0.85;
  if (zoom < 7.5) {
    base = 1.7;
    scale = 0.65;
  } else if (zoom < 9.5) {
    base = 2.2;
    scale = 0.95;
  } else if (zoom < 11.5) {
    base = 3.0;
    scale = 1.25;
  } else {
    base = 4.2;
    scale = 1.55;
  }

  const touchBonus = IS_COARSE_POINTER ? 1.1 : 0;
  return Math.round((base + logFactor * scale + touchBonus) * 10) / 10;
}

function computePointOpacity(tests: number | undefined): number {
  const t = tests ?? 0;
  if (t >= 10) return 0.92;
  if (t >= 2) return 0.78;
  return 0.62;
}

function getFeatureOwnerName(props: SpeedTestData | undefined, isPoints: boolean): string | null {
  if (!props) return null;
  return isPoints ? props.muni_name || props.name || null : props.name || null;
}

function formatMetricBadge(p: SpeedTestData, metric: MetricType): string {
  if (!hasData(p, metric)) {
    return metric === "ping"
      ? "Ping: —"
      : metric === "download"
        ? "Down: —"
        : "Up: —";
  }
  const val = p[metric] as number;
  if (metric === "ping") {
    return `Ping: ${Math.round(val)} ms`;
  }
  const label = metric === "download" ? "Down" : "Up";
  return `${label}: ${val.toFixed(1)} Mbps`;
}

function createTooltipElement(p: SpeedTestData, metric: MetricType): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "flex flex-col gap-0.5";

  const title = document.createElement("div");
  title.className = "font-bold text-white";
  title.textContent = p.name || p.muni_name || "";
  wrap.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "text-gray-300";
  const testsCount =
    typeof p.tests === "number" && Number.isFinite(p.tests) && p.tests > 0 ? p.tests : 0;
  meta.textContent = `${formatMetricBadge(p, metric)} • ${testsCount.toLocaleString()} ტესტ.`;
  wrap.appendChild(meta);

  return wrap;
}

function createPopupElement(
  p: SpeedTestData,
  isPoints: boolean,
  latlng?: L.LatLng | null
): HTMLElement {
  const container = document.createElement("div");
  container.className = "font-sans";

  const title = document.createElement("div");
  title.className = "text-sm font-semibold mb-1";
  title.textContent = isPoints
    ? p.name || p.muni_name || ""
    : getFeatureOwnerName(p, false) || "";
  container.appendChild(title);

  const list = document.createElement("div");
  list.className = "text-xs flex flex-col gap-1 tabular-nums";

  const testsCount =
    typeof p.tests === "number" && Number.isFinite(p.tests) && p.tests > 0 ? p.tests : 0;

  const rows: Array<{ icon: string; colorClass: string; label: string; value: string }> = [
    {
      icon: "⬇️",
      colorClass: "text-emerald-400",
      label: "ჩამოტვირთვა:",
      value: hasData(p, "download") ? `${(p.download as number).toFixed(1)} Mbps` : "—",
    },
    {
      icon: "⬆️",
      colorClass: "text-blue-400",
      label: "ატვირთვა:",
      value: hasData(p, "upload") ? `${(p.upload as number).toFixed(1)} Mbps` : "—",
    },
    {
      icon: "📡",
      colorClass: "text-purple-400",
      label: "დაყოვნება:",
      value: hasData(p, "ping") ? `${Math.round(p.ping as number)} ms` : "—",
    },
    {
      icon: "#️⃣",
      colorClass: "text-orange-400",
      label: "ტესტები:",
      value: testsCount.toLocaleString(),
    },
  ];

  if (typeof p.devices === "number" && Number.isFinite(p.devices) && p.devices > 0) {
    rows.push({
      icon: "📱",
      colorClass: "text-cyan-400",
      label: "მოწყობილობები:",
      value: p.devices.toLocaleString(),
    });
  }

  const hasLatDown =
    typeof p.lat_down_ms === "number" && Number.isFinite(p.lat_down_ms) && p.lat_down_ms >= 0;
  const hasLatUp =
    typeof p.lat_up_ms === "number" && Number.isFinite(p.lat_up_ms) && p.lat_up_ms >= 0;
  if (hasLatDown || hasLatUp) {
    const ld = hasLatDown ? `${Math.round(p.lat_down_ms as number)}` : "—";
    const lu = hasLatUp ? `${Math.round(p.lat_up_ms as number)}` : "—";
    rows.push({
      icon: "⏱️",
      colorClass: "text-amber-400",
      label: "დატვ. Latency:",
      value: `↓${ld} / ↑${lu} ms`,
    });
  }

  for (const row of rows) {
    const line = document.createElement("span");
    line.className = "flex justify-between min-w-[185px] gap-3";

    const labelSpan = document.createElement("span");
    const iconSpan = document.createElement("span");
    iconSpan.className = row.colorClass;
    iconSpan.textContent = row.icon;
    labelSpan.appendChild(iconSpan);
    labelSpan.appendChild(document.createTextNode(` ${row.label}`));

    const valueSpan = document.createElement("span");
    valueSpan.className = "font-bold whitespace-nowrap";
    valueSpan.textContent = row.value;

    line.appendChild(labelSpan);
    line.appendChild(valueSpan);
    list.appendChild(line);
  }

  container.appendChild(list);

  if (isPoints && latlng) {
    const foot = document.createElement("div");
    foot.className = "mt-1.5 pt-1 border-t border-white/10 text-[10px] text-gray-400 tabular-nums";
    foot.textContent = `${latlng.lat.toFixed(4)}, ${latlng.lng.toFixed(4)} • zoom-16 tile`;
    container.appendChild(foot);
  }

  return container;
}

function getFeatureCenter(layer: FeatureLayer): L.LatLng | null {
  if (typeof layer.getLatLng === "function") {
    return layer.getLatLng();
  }
  if (typeof layer.getBounds === "function") {
    const bounds = layer.getBounds();
    if (bounds.isValid()) return bounds.getCenter();
  }
  return null;
}

function BaseMuniOverlay({
  data,
  selectedFeatureName,
}: {
  data: MunicipalityFeature[];
  selectedFeatureName?: string;
}) {
  const geoJsonRef = useRef<L.GeoJSON>(null);
  const collection = useMemo<GeoJsonObject>(
    () => ({ type: "FeatureCollection", features: data } as unknown as GeoJsonObject),
    [data]
  );

  const key = useMemo(() => {
    if (data.length === 0) return "base-muni-empty";
    const first = data[0]?.properties?.name ?? "";
    const last = data[data.length - 1]?.properties?.name ?? "";
    return `base-muni-${data.length}-${first}-${last}`;
  }, [data]);

  const styleFn = useCallback(
    (feature?: MunicipalityFeature): L.PathOptions => {
      if (selectedFeatureName && feature?.properties?.name === selectedFeatureName) {
        return BASE_MUNI_SELECTED_STYLE;
      }
      return BASE_MUNI_STYLE;
    },
    [selectedFeatureName]
  );

  useEffect(() => {
    const layer = geoJsonRef.current;
    if (!layer) return;
    layer.setStyle(styleFn);
  }, [styleFn]);

  return (
    <GeoJSON
      key={key}
      ref={geoJsonRef}
      data={collection}
      style={styleFn}
      interactive={false}
    />
  );
}

function GeoJsonLayer({
  geoData,
  onFeatureHover,
  onFeatureOut,
  onFeatureClick,
  activeMetric,
  selectedFeatureName,
  viewType,
  connectionType,
}: MapComponentProps) {
  const map = useMap();
  const geoJsonRef = useRef<L.GeoJSON>(null);
  const previouslySelectedLayersRef = useRef<FeatureLayer[]>([]);
  const selectedPointLayerRef = useRef<FeatureLayer | null>(null);
  const hoveredPointLayerRef = useRef<FeatureLayer | null>(null);
  const layerMapRef = useRef<Map<string, FeatureLayer[]>>(new Map());
  const lastFittedViewRef = useRef<ViewType | null>(null);
  const lastStyleZoomRef = useRef<number>(map.getZoom());
  const popupRef = useRef<L.Popup | null>(null);
  const popupOwnerRef = useRef<string | null>(null);
  const tooltipRef = useRef<L.Tooltip | null>(null);
  const isMapMovingRef = useRef(false);

  // Filter invisible no-data points and draw higher-sample tiles on top
  const preparedGeoData = useMemo(() => {
    if (viewType !== "points") return geoData;
    return geoData
      .filter(f => hasAnyData(f.properties))
      .sort((a, b) => (a.properties?.tests || 0) - (b.properties?.tests || 0));
  }, [geoData, viewType]);

  const closeActivePopup = useCallback(() => {
    if (popupRef.current) {
      map.closePopup(popupRef.current);
    }
    popupOwnerRef.current = null;
  }, [map]);

  const closeHoverTooltip = useCallback(() => {
    if (tooltipRef.current) {
      map.closeTooltip(tooltipRef.current);
    }
  }, [map]);

  const getStyleForFeature = useCallback(
    (feature: MunicipalityFeature, zoomOverride?: number): L.PathOptions => {
      const value = feature.properties?.[activeMetric];
      const isPoints = viewType === "points";

      if (value == null || !Number.isFinite(value) || (activeMetric === "ping" && value < 0)) {
        return {
          fillColor: NO_DATA_COLOR,
          weight: 1,
          opacity: isPoints ? 0.25 : 0.8,
          color: isPoints ? "rgba(15,23,42,0.4)" : "rgba(255,255,255,0.45)",
          fillOpacity: isPoints ? 0.18 : 0.45,
        };
      }
      if (activeMetric !== "ping" && value <= 0) {
        return {
          fillColor: ZERO_DATA_COLOR,
          weight: 1,
          opacity: isPoints ? 0.25 : 0.8,
          color: isPoints ? "rgba(15,23,42,0.4)" : "rgba(255,255,255,0.45)",
          fillOpacity: isPoints ? 0.18 : 0.45,
        };
      }

      const color = getColor(value, activeMetric, connectionType);
      if (isPoints) {
        const z = zoomOverride ?? map.getZoom();
        const isHighZoom = z >= 10;
        return {
          fillColor: color,
          weight: isHighZoom ? 0.9 : 0.45,
          opacity: isHighZoom ? 0.72 : 0.35,
          color: "rgba(15,23,42,0.85)",
          fillOpacity: computePointOpacity(feature.properties?.tests),
        };
      }

      return {
        fillColor: color,
        weight: 1,
        opacity: 1,
        color: "rgba(255,255,255,0.1)",
        fillOpacity: 0.7,
      };
    },
    [activeMetric, viewType, connectionType, map]
  );

  const style = useCallback(
    (feature?: MunicipalityFeature): L.PathOptions => {
      if (!feature) return {};
      return getStyleForFeature(feature);
    },
    [getStyleForFeature]
  );

  const applySelectedStyle = useCallback(
    (targetLayer: FeatureLayer) => {
      const isPoints = viewType === "points";
      if (targetLayer instanceof L.CircleMarker) {
        const baseR = computePointRadius(
          map.getZoom(),
          targetLayer.feature?.properties?.tests,
          hasData(targetLayer.feature?.properties, activeMetric)
        );
        targetLayer.setRadius(baseR + 3);
        targetLayer.setStyle({ fillOpacity: 1, weight: 2.5, opacity: 1, color: "#fff" });
      } else {
        targetLayer.setStyle({
          weight: 3,
          color: "#fff",
          fillOpacity: isPoints ? 1 : 0.9,
        });
      }
      if (hasAnyData(targetLayer.feature?.properties)) {
        targetLayer.bringToFront();
      }
    },
    [viewType, map, activeMetric]
  );

  // Keep latest callbacks/props in refs so event handlers & data effect never run stale
  const styleRef = useRef(style);
  const getStyleForFeatureRef = useRef(getStyleForFeature);
  const applySelectedStyleRef = useRef(applySelectedStyle);
  const selectedFeatureNameRef = useRef(selectedFeatureName);
  const activeMetricRef = useRef(activeMetric);

  styleRef.current = style;
  getStyleForFeatureRef.current = getStyleForFeature;
  applySelectedStyleRef.current = applySelectedStyle;
  selectedFeatureNameRef.current = selectedFeatureName;
  activeMetricRef.current = activeMetric;

  // Always restore layer style using the live getStyleForFeature (avoid stale GeoJSON.resetStyle)
  const restoreLayerStyle = useCallback(
    (layer: FeatureLayer, zoomOverride?: number) => {
      if (!layer.feature) return;
      const z = zoomOverride ?? map.getZoom();
      layer.setStyle(getStyleForFeatureRef.current(layer.feature, z));
      if (layer instanceof L.CircleMarker) {
        layer.setRadius(
          computePointRadius(
            z,
            layer.feature.properties?.tests,
            hasData(layer.feature.properties, activeMetricRef.current)
          )
        );
      }
    },
    [map]
  );

  const highlightSelectedMunis = useCallback(() => {
    const name = selectedFeatureNameRef.current;
    if (!name) return;
    const selected = layerMapRef.current.get(name);
    if (selected && selected.length > 0) {
      selected.forEach(applySelectedStyleRef.current);
      previouslySelectedLayersRef.current = [...selected];
    }
  }, []);

  // Sync map movement, zoom-dependent point sizing, and popup close
  useEffect(() => {
    const handleMoveStart = () => {
      isMapMovingRef.current = true;
      closeHoverTooltip();
      const hovered = hoveredPointLayerRef.current;
      if (hovered && hovered !== selectedPointLayerRef.current) {
        restoreLayerStyle(hovered);
        hoveredPointLayerRef.current = null;
      }
    };
    const handleMoveEnd = () => {
      isMapMovingRef.current = false;
    };
    const handleZoomEnd = () => {
      if (viewType !== "points") return;
      const geoLayer = geoJsonRef.current;
      if (!geoLayer) return;
      const nextZoom = map.getZoom();
      if (Math.abs(nextZoom - lastStyleZoomRef.current) < 0.4) return;
      lastStyleZoomRef.current = nextZoom;

      geoLayer.eachLayer(layer => {
        if (layer instanceof L.CircleMarker) {
          const fl = layer as FeatureLayer;
          if (fl === selectedPointLayerRef.current) {
            const r = computePointRadius(
              nextZoom,
              fl.feature?.properties?.tests,
              hasData(fl.feature?.properties, activeMetricRef.current)
            );
            layer.setRadius(r + 3);
          } else {
            restoreLayerStyle(fl, nextZoom);
          }
        }
      });
    };
    const handlePopupClose = (e: L.PopupEvent) => {
      if (e.popup === popupRef.current) {
        popupOwnerRef.current = null;
      }
    };
    map.on("movestart zoomstart", handleMoveStart);
    map.on("moveend zoomend", handleMoveEnd);
    map.on("zoomend", handleZoomEnd);
    map.on("popupclose", handlePopupClose);
    return () => {
      map.off("movestart zoomstart", handleMoveStart);
      map.off("moveend zoomend", handleMoveEnd);
      map.off("zoomend", handleZoomEnd);
      map.off("popupclose", handlePopupClose);
    };
  }, [map, viewType, closeHoverTooltip, restoreLayerStyle]);

  // Clean up shared popup & tooltip on unmount
  useEffect(() => {
    return () => {
      if (popupRef.current) {
        map.closePopup(popupRef.current);
        popupRef.current = null;
      }
      if (tooltipRef.current) {
        map.closeTooltip(tooltipRef.current);
        tooltipRef.current = null;
      }
    };
  }, [map]);

  const pointToLayer = useCallback(
    (feature: MunicipalityFeature, latlng: L.LatLng) => {
      const interactive = hasAnyData(feature.properties);
      const radius = computePointRadius(
        map.getZoom(),
        feature.properties?.tests,
        hasData(feature.properties, activeMetricRef.current)
      );
      return L.circleMarker(latlng, {
        radius,
        interactive,
        ...styleRef.current(feature),
      });
    },
    [map]
  );

  // Register layer in lookup map (supports multiple polygons sharing one normalized name, e.g. Sokhumi)
  const onEachFeature = useCallback((feature: MunicipalityFeature, layer: L.Layer) => {
    const fl = layer as FeatureLayer;
    const name = feature.properties?.name;
    if (name) {
      const existing = layerMapRef.current.get(name);
      if (existing) {
        existing.push(fl);
      } else {
        layerMapRef.current.set(name, [fl]);
      }
    }
  }, []);

  // Data loading & in-place municipality updates (independent of metric changes)
  useEffect(() => {
    const geoLayer = geoJsonRef.current;
    if (!geoLayer) return;

    let isCancelled = false;

    closeActivePopup();
    closeHoverTooltip();
    hoveredPointLayerRef.current = null;
    selectedPointLayerRef.current = null;

    const fitIfViewChanged = () => {
      if (lastFittedViewRef.current === viewType) return;
      const bounds = geoLayer.getBounds();
      if (bounds.isValid()) {
        map.fitBounds(bounds, {
          padding: [20, 20],
          maxZoom: viewType === "points" ? 9 : 8,
        });
        lastFittedViewRef.current = viewType;
      }
    };

    if (preparedGeoData.length > 0) {
      const layers = geoLayer.getLayers();
      const canUpdateInPlace =
        viewType === "municipality" &&
        preparedGeoData.length < 150 &&
        layers.length === preparedGeoData.length &&
        layers.length > 0 &&
        !(layers[0] instanceof L.CircleMarker);

      if (canUpdateInPlace) {
        const newDataMap = new Map<string, SpeedTestData>();
        for (let i = 0; i < preparedGeoData.length; i++) {
          const props = preparedGeoData[i].properties;
          if (props?.name) newDataMap.set(props.name, props);
        }

        const nextLayerMap = new Map<string, FeatureLayer[]>();
        for (let i = 0; i < layers.length; i++) {
          const fl = layers[i] as FeatureLayer;
          const name = fl.feature?.properties?.name;
          if (name && fl.feature) {
            const newProps = newDataMap.get(name);
            if (newProps) {
              fl.feature = { ...fl.feature, properties: newProps };
            }
            const existing = nextLayerMap.get(name);
            if (existing) {
              existing.push(fl);
            } else {
              nextLayerMap.set(name, [fl]);
            }
          }
        }
        layerMapRef.current = nextLayerMap;
        geoLayer.setStyle(styleRef.current);
        highlightSelectedMunis();
      } else {
        geoLayer.clearLayers();
        layerMapRef.current.clear();
        previouslySelectedLayersRef.current = [];
        lastStyleZoomRef.current = map.getZoom();

        if (preparedGeoData.length > 1000) {
          let i = 0;
          const chunkSize = 1500;
          const addChunk = () => {
            if (isCancelled || !geoJsonRef.current) return;
            const chunk = preparedGeoData.slice(i, i + chunkSize);
            // addData already invokes styleRef via pointToLayer/style option
            geoJsonRef.current.addData(chunk as unknown as GeoJsonObject);
            i += chunkSize;

            if (i < preparedGeoData.length) {
              requestAnimationFrame(addChunk);
            } else {
              fitIfViewChanged();
              if (viewType === "municipality") {
                highlightSelectedMunis();
              }
            }
          };
          requestAnimationFrame(addChunk);
        } else {
          geoLayer.addData(preparedGeoData as unknown as GeoJsonObject);
          if (viewType === "municipality") {
            geoLayer.setStyle(styleRef.current);
            fitIfViewChanged();
            highlightSelectedMunis();
          } else {
            fitIfViewChanged();
          }
        }
      }
    } else {
      geoLayer.clearLayers();
      layerMapRef.current.clear();
      previouslySelectedLayersRef.current = [];
    }

    return () => {
      isCancelled = true;
    };
  }, [preparedGeoData, viewType, map, closeActivePopup, closeHoverTooltip, highlightSelectedMunis]);

  // Style-only update on metric or connectionType change (zero DOM rebuilds)
  useEffect(() => {
    const geoLayer = geoJsonRef.current;
    if (!geoLayer) return;

    geoLayer.setStyle(style);

    if (viewType === "points") {
      const z = map.getZoom();
      geoLayer.eachLayer(layer => {
        if (layer instanceof L.CircleMarker) {
          const fl = layer as FeatureLayer;
          layer.setRadius(
            computePointRadius(
              z,
              fl.feature?.properties?.tests,
              hasData(fl.feature?.properties, activeMetric)
            )
          );
        }
      });
      if (selectedPointLayerRef.current) {
        applySelectedStyle(selectedPointLayerRef.current);
      }
    } else if (previouslySelectedLayersRef.current.length > 0) {
      previouslySelectedLayersRef.current.forEach(applySelectedStyle);
    }
  }, [activeMetric, connectionType, viewType, style, applySelectedStyle, map]);

  // O(1) hover/selection highlighting (and clear stale selected point when switching municipality)
  useEffect(() => {
    const geoLayer = geoJsonRef.current;
    if (!geoLayer) return;

    if (viewType === "points") {
      const prevPt = selectedPointLayerRef.current;
      const prevOwner = getFeatureOwnerName(prevPt?.feature?.properties, true);
      if (prevPt && prevOwner !== (selectedFeatureName ?? null)) {
        restoreLayerStyle(prevPt);
        selectedPointLayerRef.current = null;
      }
      if (popupOwnerRef.current && popupOwnerRef.current !== selectedFeatureName) {
        closeActivePopup();
      }
      return;
    }

    if (previouslySelectedLayersRef.current.length > 0) {
      previouslySelectedLayersRef.current.forEach(layer => restoreLayerStyle(layer));
      previouslySelectedLayersRef.current = [];
    }

    highlightSelectedMunis();

    if (popupOwnerRef.current && popupOwnerRef.current !== selectedFeatureName) {
      closeActivePopup();
    }
  }, [selectedFeatureName, preparedGeoData, viewType, closeActivePopup, restoreLayerStyle, highlightSelectedMunis]);

  const handleMouseOver = useCallback(
    (e: L.LeafletMouseEvent) => {
      if (isMapMovingRef.current) return;
      const layer = e.layer as FeatureLayer | undefined;
      if (!layer?.feature || !hasAnyData(layer.feature.properties)) return;

      if (viewType === "points" && layer instanceof L.CircleMarker) {
        const prevHover = hoveredPointLayerRef.current;
        if (prevHover && prevHover !== layer && prevHover !== selectedPointLayerRef.current) {
          restoreLayerStyle(prevHover);
        }
        hoveredPointLayerRef.current = layer;

        if (layer !== selectedPointLayerRef.current) {
          const baseR = computePointRadius(
            map.getZoom(),
            layer.feature.properties.tests,
            hasData(layer.feature.properties, activeMetricRef.current)
          );
          layer.setRadius(baseR + 2);
          layer.setStyle({ weight: 2, opacity: 1, color: "#fff", fillOpacity: 1 });
          layer.bringToFront();
          // Keep the currently selected point visually on top of the hovered dot
          if (selectedPointLayerRef.current) {
            selectedPointLayerRef.current.bringToFront();
          }
        }

        const center = layer.getLatLng();
        if (!tooltipRef.current) {
          tooltipRef.current = L.tooltip({
            direction: "top",
            offset: [0, -8],
            opacity: 1,
            className: "ookla-point-tooltip",
          });
        }
        tooltipRef.current
          .setLatLng(center)
          .setContent(createTooltipElement(layer.feature.properties, activeMetricRef.current))
          .openOn(map);
        return;
      }

      onFeatureHover(layer.feature.properties);
    },
    [onFeatureHover, viewType, map, restoreLayerStyle]
  );

  const handleMouseOut = useCallback(
    (e: L.LeafletMouseEvent) => {
      if (isMapMovingRef.current) return;
      if (viewType === "points") {
        const layer = e.layer as FeatureLayer | undefined;
        if (layer && layer === hoveredPointLayerRef.current) {
          hoveredPointLayerRef.current = null;
        }
        if (
          layer &&
          layer !== selectedPointLayerRef.current &&
          layer instanceof L.CircleMarker
        ) {
          restoreLayerStyle(layer);
        }
        closeHoverTooltip();
        return;
      }
      onFeatureOut();
    },
    [onFeatureOut, viewType, closeHoverTooltip, restoreLayerStyle]
  );

  const handleClick = useCallback(
    (e: L.LeafletMouseEvent) => {
      const layer = e.layer as FeatureLayer | undefined;
      if (!layer?.feature || !hasAnyData(layer.feature.properties)) return;

      const props = layer.feature.properties;
      const isPoints = viewType === "points";
      const isPointMarker = isPoints && layer instanceof L.CircleMarker;
      // Anchor point popups to the exact tile centroid rather than the cursor click edge
      const latlng = isPointMarker ? layer.getLatLng() : e.latlng ?? getFeatureCenter(layer);

      if (isPointMarker) {
        const prevPt = selectedPointLayerRef.current;
        if (prevPt && prevPt !== layer) {
          restoreLayerStyle(prevPt);
        }
        selectedPointLayerRef.current = layer;
        applySelectedStyleRef.current(layer);
        closeHoverTooltip();
      }

      if (latlng) {
        if (!popupRef.current) {
          popupRef.current = L.popup({
            closeButton: true,
            autoPan: true,
            autoPanPaddingTopLeft: [56, 16],
            autoPanPaddingBottomRight: [16, 16],
            maxHeight: 260,
            offset: [0, -2],
          });
        }
        popupRef.current
          .setLatLng(latlng)
          .setContent(createPopupElement(props, isPoints, latlng))
          .openOn(map);
        popupOwnerRef.current = getFeatureOwnerName(props, isPoints);
      }

      if (onFeatureClick) {
        onFeatureClick(props);
      } else {
        onFeatureHover(props);
      }
    },
    [map, onFeatureHover, onFeatureClick, viewType, closeHoverTooltip, restoreLayerStyle]
  );

  const eventHandlers = useMemo(
    () => ({
      mouseover: handleMouseOver,
      mouseout: handleMouseOut,
      click: handleClick,
    }),
    [handleMouseOver, handleMouseOut, handleClick]
  );

  const emptyCollection = useMemo<GeoJsonObject>(
    () => ({ type: "FeatureCollection", features: [] } as GeoJsonObject),
    []
  );

  return (
    <GeoJSON
      eventHandlers={eventHandlers}
      ref={geoJsonRef}
      data={emptyCollection}
      style={style}
      pointToLayer={pointToLayer}
      onEachFeature={onEachFeature}
    />
  );
}

function ResetViewButton() {
  const map = useMap();
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (btnRef.current) {
      L.DomEvent.disableClickPropagation(btnRef.current);
      L.DomEvent.disableScrollPropagation(btnRef.current);
    }
  }, []);

  const handleReset = useCallback(() => {
    map.fitBounds(GEORGIA_BOUNDS, { padding: [20, 20], maxZoom: 8 });
  }, [map]);

  return (
    <button
      ref={btnRef}
      type="button"
      onClick={handleReset}
      title="მთლიანი საქართველო"
      aria-label="მთლიანი საქართველოს ხედი"
      className="absolute top-3 left-3 z-[1000] bg-card/95 hover:bg-slate-700 border border-white/15 rounded-lg p-2 text-gray-200 hover:text-white shadow-lg backdrop-blur-md transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70"
    >
      <RotateCcw size={15} />
    </button>
  );
}

export const MapComponent = memo(function MapComponent(props: MapComponentProps) {
  const showBaseMunis =
    props.viewType === "points" && props.baseMuniData && props.baseMuniData.length > 0;

  return (
    <MapContainer
      preferCanvas={true}
      center={INITIAL_CENTER}
      zoom={6}
      zoomSnap={0.5}
      zoomControl={false}
      className="h-full w-full z-[1]"
    >
      <ResetViewButton />
      <ZoomControl position="bottomleft" />
      <TileLayer
        url="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        maxZoom={19}
      />
      {showBaseMunis && (
        <BaseMuniOverlay
          data={props.baseMuniData!}
          selectedFeatureName={props.selectedFeatureName}
        />
      )}
      <GeoJsonLayer {...props} />
    </MapContainer>
  );
});
