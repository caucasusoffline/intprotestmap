"""Ookla Open Data -> Georgia internet speed extractor.

Implements official Ookla Open Data methodology:
  * Zoom-16 quadkey tiles from Apache Parquet (S3 `ookla-open-data`).
  * Full historical schema compatibility (2019 Q1+): uses fast `tile_x`/`tile_y`
    bbox pushdown when present (Q3 2023+), or exact zoom-7 quadkey prefix ranges
    with Web Mercator centroid derivation for older quarters.
  * Maximum-intersection-area spatial join: intersects tile polygons (`tile` WKT)
    against Georgian municipalities in Georgia Albers Equal Area projection and
    assigns border tiles to the municipality with the largest overlap area
    (zero double-counting, zero alphabetical tie-break bias). Tiles lacking
    valid WKT polygon geometry fall back to centroid point-in-polygon rather
    than being dropped.
  * Per-metric `tests`-weighted mean of unrounded tile averages (`na.rm`-style,
    excluding negative/non-finite outliers), using SI conversion (`Mbps = kbps / 1000`).
  * Optional loaded latency (`avg_lat_down_ms`, `avg_lat_up_ms`) when present
    in Parquet (Q4 2022+).
  * Two-phase atomic pair writes (`points` GeoJSON + `agg` JSON), single-pass
    in-memory JSON caching, compact 5-decimal GeoJSON coords (~1.1m accuracy),
    and strict JSON validation (`allow_nan=False`).

Requirements:
    pip install -r requirements.txt
"""
from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import sys
import tempfile
import warnings
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

import geopandas as gpd
import numpy as np
import pandas as pd
import pyarrow.parquet as pq
import s3fs
import shapely

SCRIPT_DIR = Path(__file__).resolve().parent
DATA_DIR = SCRIPT_DIR / "data"
S3_BUCKET = "ookla-open-data"
MIN_RELIABLE_TESTS = 10
COORD_PRECISION = 5
MIN_YEAR = 2019
MAX_YEAR = 2099

# Georgia bounding box (EPSG:4326)
MIN_LON, MIN_LAT, MAX_LON, MAX_LAT = 39.5, 40.9, 47.0, 43.7

# Albers Equal Area projection centered on Georgia for unbiased area intersection
GEORGIA_EQUAL_AREA_CRS = (
    "+proj=aea +lat_1=41.0 +lat_2=43.5 +lat_0=42.25 +lon_0=43.5 "
    "+datum=WGS84 +units=m +no_defs"
)

S3_PREFIX = "parquet/performance"
QUARTER_START = {1: "01-01", 2: "04-01", 3: "07-01", 4: "10-01"}
QUARTER_TO_MONTH = {"Q1": "01", "Q2": "04", "Q3": "07", "Q4": "10"}
CORE_METRIC_COLUMNS = [
    "avg_d_kbps",
    "avg_u_kbps",
    "avg_lat_ms",
    "tests",
    "devices",
]
OPTIONAL_COLUMNS = [
    "quadkey",
    "tile",
    "tile_x",
    "tile_y",
    "avg_lat_down_ms",
    "avg_lat_up_ms",
]
NATIONAL_KEY = "საქართველო"
UNKNOWN_MUNI = "უცნობი მუნიციპალიტეტი"
TRAILING_SUFFIX_RE = re.compile(r"\s+(რაიონი|მუნიციპალიტეტი)$")
AGG_STEM_RE = re.compile(r"^georgia_(mobile|fixed)_(\d{4})_Q([1-4])_agg$")
QUADKEY_RE = re.compile(r"^[0-3]+$")

METHODOLOGY_INFO: dict[str, object] = {
    "schema_version": 2,
    "source": "Ookla Open Data (zoom-16 quadkey tiles, Parquet)",
    "aggregation": "tests-weighted mean of unrounded tile averages (per-metric na.rm)",
    "spatial_join": "maximum intersection area (tile polygon vs municipality, Georgia Albers Equal Area)",
    "speed_unit": "Mbps (SI: avg_kbps / 1000)",
    "devices_note": "sum of per-tile unique devices (moving devices may count across multiple tiles)",
    "mean_vs_median_note": "tile-level means; differs from Speedtest Global Index medians",
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("ookla-georgia")

_S3: s3fs.S3FileSystem | None = None


def get_s3() -> s3fs.S3FileSystem:
    global _S3
    if _S3 is None:
        _S3 = s3fs.S3FileSystem(anon=True)
    return _S3


# --------------------------------------------------------------------------- #
# Web Mercator Quadkey helpers (for 2019–2023 Q2 Parquet files without tile_x/y)
# --------------------------------------------------------------------------- #
def lonlat_to_tile_xy(lon: float, lat: float, zoom: int) -> tuple[int, int]:
    n = 1 << zoom
    x = max(0, min(n - 1, int((lon + 180.0) / 360.0 * n)))
    lat_clamped = max(-85.05112878, min(85.05112878, lat))
    lat_rad = math.radians(lat_clamped)
    y = max(0, min(n - 1, int((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n)))
    return x, y


def tile_xy_to_quadkey(x: int, y: int, zoom: int) -> str:
    digits: list[str] = []
    for i in range(zoom, 0, -1):
        digit = 0
        mask = 1 << (i - 1)
        if x & mask:
            digit += 1
        if y & mask:
            digit += 2
        digits.append(str(digit))
    return "".join(digits)


def quadkey_to_centroid(quadkey: str) -> tuple[float, float]:
    """Converts a non-empty Bing/Web Mercator quadkey into its EPSG:4326 centroid (lon, lat)."""
    if not isinstance(quadkey, str) or not QUADKEY_RE.match(quadkey):
        raise ValueError(f"არავალიდური quadkey: {quadkey!r}")
    tile_x = 0
    tile_y = 0
    level = len(quadkey)
    for i, ch in enumerate(quadkey):
        mask = 1 << (level - i - 1)
        if ch == "1":
            tile_x |= mask
        elif ch == "2":
            tile_y |= mask
        elif ch == "3":
            tile_x |= mask
            tile_y |= mask
    n = float(1 << level)
    lon = (tile_x + 0.5) / n * 360.0 - 180.0
    lat_rad = math.atan(math.sinh(math.pi * (1.0 - 2.0 * (tile_y + 0.5) / n)))
    lat = math.degrees(lat_rad)
    return lon, lat


def bbox_quadkey_filters(
    min_lon: float,
    min_lat: float,
    max_lon: float,
    max_lat: float,
    zoom: int = 7,
) -> list[list[tuple[str, str, str]]]:
    """Builds exact DNF quadkey range filters covering the bounding box."""
    x0, y1 = lonlat_to_tile_xy(min_lon, min_lat, zoom)
    x1, y0 = lonlat_to_tile_xy(max_lon, max_lat, zoom)
    prefixes = sorted(
        tile_xy_to_quadkey(x, y, zoom)
        for x in range(x0, x1 + 1)
        for y in range(y0, y1 + 1)
    )
    return [[("quadkey", ">=", prefix), ("quadkey", "<=", prefix + "~")] for prefix in prefixes]


# --------------------------------------------------------------------------- #
# Paths, normalization & atomic JSON helpers
# --------------------------------------------------------------------------- #
def resolve_boundary_file() -> Path:
    primary = SCRIPT_DIR / "municipality.geojson"
    if primary.exists():
        return primary
    fallback = SCRIPT_DIR / "municipality (1).geojson"
    if fallback.exists():
        log.warning(
            "ვიყენებთ სარეზერვო ფაილს '%s' — რეკომენდებულია სახელის გადარქმევა 'municipality.geojson'-ზე.",
            fallback.name,
        )
        return fallback
    raise FileNotFoundError(
        f"ვერ ვიპოვე საზღვრების ფაილი: შემოწმდა '{primary}' და '{fallback}'."
    )


def load_muni_name_map() -> dict[str, str]:
    candidates = (
        SCRIPT_DIR / "src" / "muni_mapping.json",
        SCRIPT_DIR / "muni_mapping.json",
    )
    for path in candidates:
        if path.exists():
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                raise ValueError(f"muni_mapping.json უნდა იყოს JSON ობიექტი: {path}")
            return {str(k): str(v) for k, v in data.items()}
    checked = ", ".join(str(p) for p in candidates)
    raise FileNotFoundError(f"ვერ ვიპოვე muni_mapping.json: შემოწმდა [{checked}].")


def normalize_muni_name(name: object, muni_name_map: dict[str, str]) -> str:
    if not isinstance(name, str):
        return UNKNOWN_MUNI
    cleaned = name.strip()
    if not cleaned:
        return UNKNOWN_MUNI
    normalized = TRAILING_SUFFIX_RE.sub("", cleaned).strip()
    return muni_name_map.get(normalized, normalized)


def is_valid_num(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def reject_nan_constant(token: str) -> None:
    raise ValueError(f"ნაპოვნია არავალიდური JSON რიცხვითი მუდმივა: {token}")


def read_json_strict(path: Path) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f, parse_constant=reject_nan_constant)


def _create_temp_text_file(target: Path, content: str) -> str:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(dir=target.parent, prefix=f".{target.name}.", suffix=".tmp")
    try:
        os.close(fd)
        with open(temp_path, "w", encoding="utf-8") as f:
            f.write(content)
        return temp_path
    except Exception:
        if os.path.exists(temp_path):
            os.remove(temp_path)
        raise


def atomic_write_text(target: Path, content: str) -> None:
    temp_path = _create_temp_text_file(target, content)
    try:
        os.replace(temp_path, target)
    except Exception:
        if os.path.exists(temp_path):
            os.remove(temp_path)
        raise


def atomic_write_json(target: Path, payload: object, **dump_kwargs: object) -> None:
    serialized = json.dumps(payload, ensure_ascii=False, allow_nan=False, **dump_kwargs)
    atomic_write_text(target, serialized)


def atomic_write_json_pair(
    pairs: list[tuple[Path, object]],
    **dump_kwargs: object,
) -> None:
    """Two-phase write: stages all temp files first, then replaces them sequentially to minimize mismatch risk."""
    staged: list[tuple[str, Path]] = []
    try:
        for target, payload in pairs:
            serialized = json.dumps(payload, ensure_ascii=False, allow_nan=False, **dump_kwargs)
            staged.append((_create_temp_text_file(target, serialized), target))
        for temp_path, target in staged:
            os.replace(temp_path, target)
    except Exception:
        for temp_path, _ in staged:
            if os.path.exists(temp_path):
                os.remove(temp_path)
        raise


def write_json_if_changed(target: Path, payload: object, **dump_kwargs: object) -> bool:
    serialized = json.dumps(payload, ensure_ascii=False, allow_nan=False, **dump_kwargs)
    if target.exists():
        try:
            if target.read_text(encoding="utf-8") == serialized:
                return False
        except OSError:
            pass
    atomic_write_text(target, serialized)
    return True


@dataclass(frozen=True)
class Period:
    year: int
    quarter: int

    @property
    def date_str(self) -> str:
        return f"{self.year}-{QUARTER_START[self.quarter]}"

    @property
    def period_id(self) -> str:
        return f"{self.year}_Q{self.quarter}"

    def s3_key(self, network_type: str) -> str:
        return (
            f"{S3_PREFIX}/type={network_type}/year={self.year}/"
            f"quarter={self.quarter}/{self.date_str}_performance_{network_type}_tiles.parquet"
        )

    def s3_url(self, network_type: str) -> str:
        return f"s3://{S3_BUCKET}/{self.s3_key(network_type)}"

    def output_points_path(self, network_type: str) -> Path:
        return DATA_DIR / f"georgia_{network_type}_{self.period_id}.geojson"

    def output_agg_path(self, network_type: str) -> Path:
        return DATA_DIR / f"georgia_{network_type}_{self.period_id}_agg.json"


# --------------------------------------------------------------------------- #
# საზღვრების ჩატვირთვა
# --------------------------------------------------------------------------- #
def get_georgia_municipalities(muni_name_map: dict[str, str]) -> gpd.GeoDataFrame:
    """ტვირთავს საქართველოს მუნიციპალიტეტებს სივრცითი დაკავშირებისთვის."""
    bnd_file = resolve_boundary_file()
    log.info("ვტვირთავთ საქართველოს საზღვრებს (%s)...", bnd_file)
    gdf = gpd.read_file(bnd_file)

    gdf["geometry"] = gdf["geometry"].make_valid()
    gdf = gdf[gdf["geometry"].notna() & ~gdf["geometry"].is_empty].copy()
    if gdf.empty:
        raise ValueError(f"საზღვრების ფაილი არ შეიცავს ვალიდურ გეომეტრიას: {bnd_file}")

    if gdf.crs is None:
        gdf = gdf.set_crs("EPSG:4326")
    elif gdf.crs.to_epsg() != 4326:
        gdf = gdf.to_crs("EPSG:4326")

    name_cols = [c for c in ("NAME_2", "NAME_1", "name") if c in gdf.columns]
    if name_cols:
        name_series = gdf[name_cols[0]].copy()
        for col in name_cols[1:]:
            name_series = name_series.where(
                name_series.notna() & (name_series.astype(str).str.strip() != ""),
                gdf[col],
            )
        gdf["muni_name"] = name_series.apply(lambda v: normalize_muni_name(v, muni_name_map))
    else:
        gdf["muni_name"] = UNKNOWN_MUNI

    return gdf[["muni_name", "geometry"]].reset_index(drop=True)


# --------------------------------------------------------------------------- #
# S3 პერიოდების აღმოჩენა
# --------------------------------------------------------------------------- #
def get_target_periods(
    network_type: str,
    filter_year: int | None = None,
    filter_quarter: int | None = None,
) -> tuple[list[Period], bool]:
    """აბრუნებს (periods, had_error)."""
    log.info("ვეძებთ %s მონაცემებს S3-ზე...", network_type.upper())
    s3 = get_s3()

    if filter_year is not None and filter_quarter is not None:
        per = Period(year=filter_year, quarter=filter_quarter)
        full_key = f"{S3_BUCKET}/{per.s3_key(network_type)}"
        try:
            if s3.exists(full_key):
                return [per], False
            log.warning("ფაილი S3-ზე არ მოიძებნა: %s", per.s3_url(network_type))
            return [], False
        except Exception as exc:
            log.error("S3-თან დაკავშირება ვერ მოხერხდა (%s): %s", full_key, exc)
            return [], True

    prefix = f"{S3_BUCKET}/{S3_PREFIX}/type={network_type}"
    period_key_re = re.compile(
        rf"year=(\d{{4}})/quarter=([1-4])/(\d{{4}}-\d{{2}}-\d{{2}})_performance_{re.escape(network_type)}_tiles\.parquet$"
    )
    try:
        all_paths = s3.find(prefix)
    except Exception as exc:
        log.error("S3-თან დაკავშირება ვერ მოხერხდა: %s", exc)
        return [], True

    found: set[Period] = set()
    for raw_path in all_paths:
        cleaned = str(raw_path).strip().rstrip("/")
        m = period_key_re.search(cleaned)
        if not m:
            continue
        year = int(m.group(1))
        quarter = int(m.group(2))
        date_part = m.group(3)
        if quarter not in QUARTER_START or date_part != f"{year}-{QUARTER_START[quarter]}":
            continue
        if filter_year is not None and year != filter_year:
            continue
        if filter_quarter is not None and quarter != filter_quarter:
            continue
        found.add(Period(year=year, quarter=quarter))

    periods = sorted(found, key=lambda p: (p.year, p.quarter), reverse=True)
    return periods, False


# --------------------------------------------------------------------------- #
# Schema-aware Ookla Parquet loader (reuses single S3 filesystem session)
# --------------------------------------------------------------------------- #
def read_ookla_parquet_georgia(s3_key: str) -> pd.DataFrame:
    """Reads only Georgia tiles from Ookla Parquet across both old & new schemas."""
    s3 = get_s3()
    full_path = f"{S3_BUCKET}/{s3_key}"
    with s3.open(full_path, "rb") as fh:
        pf = pq.ParquetFile(fh)
        available = set(pf.schema_arrow.names)
        is_empty_file = pf.metadata is not None and pf.metadata.num_rows == 0

    missing_core = [c for c in CORE_METRIC_COLUMNS if c not in available]
    if missing_core:
        raise ValueError(f"Parquet ფაილს აკლია სავალდებულო სვეტები: {missing_core}")

    cols_to_read = CORE_METRIC_COLUMNS + [c for c in OPTIONAL_COLUMNS if c in available]
    if is_empty_file:
        return pd.DataFrame(columns=cols_to_read)

    if "tile_x" in available and "tile_y" in available:
        filters: Any = [
            ("tile_y", "<=", MAX_LAT),
            ("tile_y", ">=", MIN_LAT),
            ("tile_x", "<=", MAX_LON),
            ("tile_x", ">=", MIN_LON),
        ]
        table = pq.read_table(full_path, filesystem=s3, columns=cols_to_read, filters=filters)
        return table.to_pandas()

    if "quadkey" in available:
        log.info("ძველი Ookla სქემა (tile_x/tile_y გარეშე) — ვიყენებთ quadkey ფილტრს.")
        dnf_filters = bbox_quadkey_filters(MIN_LON, MIN_LAT, MAX_LON, MAX_LAT, zoom=6)
        table = pq.read_table(full_path, filesystem=s3, columns=cols_to_read, filters=dnf_filters)
        df = table.to_pandas()
        if df.empty:
            return df

        valid_qk = df["quadkey"].notna() & df["quadkey"].astype(str).str.match(QUADKEY_RE)
        dropped = int((~valid_qk).sum())
        if dropped > 0:
            log.warning("გამოტოვებულია %d ჩანაწერი არავალიდური/ცარიელი quadkey-ით.", dropped)
        df = df.loc[valid_qk].copy()
        if df.empty:
            return df

        coords = df["quadkey"].astype(str).map(quadkey_to_centroid)
        df["tile_x"] = [c[0] for c in coords]
        df["tile_y"] = [c[1] for c in coords]
        return df[
            (df["tile_x"] >= MIN_LON)
            & (df["tile_x"] <= MAX_LON)
            & (df["tile_y"] >= MIN_LAT)
            & (df["tile_y"] <= MAX_LAT)
        ].copy()

    raise ValueError("Parquet ფაილს არ აქვს არც tile_x/tile_y და არც quadkey სვეტი.")


# --------------------------------------------------------------------------- #
# Spatial join: maximum intersection area + per-row centroid fallback
# --------------------------------------------------------------------------- #
def _centroid_join(
    subset_df: pd.DataFrame,
    georgia_municipalities: gpd.GeoDataFrame,
) -> pd.DataFrame:
    if subset_df.empty:
        return pd.DataFrame(columns=["_tile_idx", "muni_name"])
    points_gdf = gpd.GeoDataFrame(
        subset_df[["_tile_idx"]],
        geometry=gpd.points_from_xy(subset_df["tile_x"], subset_df["tile_y"]),
        crs="EPSG:4326",
    )
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        joined = gpd.sjoin(
            points_gdf,
            georgia_municipalities[["muni_name", "geometry"]],
            how="inner",
            predicate="intersects",
        )
    if joined.empty:
        return pd.DataFrame(columns=["_tile_idx", "muni_name"])
    return (
        joined.sort_values(["_tile_idx", "muni_name"])
        .drop_duplicates(subset=["_tile_idx"], keep="first")[["_tile_idx", "muni_name"]]
    )


def assign_tiles_to_municipalities(
    df: pd.DataFrame,
    georgia_municipalities: gpd.GeoDataFrame,
    georgia_municipalities_ea: gpd.GeoDataFrame,
) -> pd.DataFrame:
    """Assigns each unique tile to its primary municipality.

    Uses maximum intersection area in Georgia Albers Equal Area projection for
    rows with valid `tile` WKT polygon geometry (eliminating alphabetical border
    bias and preventing double-counting). Any rows with missing/invalid WKT fall
    back to centroid point-in-polygon so no valid tile is silently dropped.
    """
    if "quadkey" in df.columns:
        qk_valid = df["quadkey"].notna() & (df["quadkey"].astype(str).str.strip() != "")
        with_qk = df.loc[qk_valid].drop_duplicates(subset=["quadkey"])
        without_qk = df.loc[~qk_valid].drop_duplicates(subset=["tile_x", "tile_y"])
        if not with_qk.empty and not without_qk.empty:
            existing_coords = set(zip(with_qk["tile_x"], with_qk["tile_y"]))
            keep_mask = [
                (x, y) not in existing_coords
                for x, y in zip(without_qk["tile_x"], without_qk["tile_y"])
            ]
            without_qk = without_qk.loc[keep_mask]
        df = pd.concat([with_qk, without_qk], ignore_index=True)
    else:
        df = df.drop_duplicates(subset=["tile_x", "tile_y"]).reset_index(drop=True)
    df["_tile_idx"] = np.arange(len(df), dtype=int)

    matched_parts: list[pd.DataFrame] = []
    fallback_df = df

    if "tile" in df.columns and df["tile"].notna().any():
        tile_geoms = gpd.GeoSeries.from_wkt(
            df["tile"],
            crs="EPSG:4326",
            on_invalid="ignore",
        )
        valid_poly = tile_geoms.notna() & ~tile_geoms.is_empty
        fallback_df = df.loc[~valid_poly]

        if valid_poly.any():
            poly_geoms = tile_geoms.loc[valid_poly].make_valid()
            poly_valid_after = poly_geoms.notna() & ~poly_geoms.is_empty
            poly_idx = df.loc[valid_poly].index[poly_valid_after]
            extra_fallback_idx = df.loc[valid_poly].index[~poly_valid_after]
            if len(extra_fallback_idx) > 0:
                fallback_df = pd.concat([fallback_df, df.loc[extra_fallback_idx]], ignore_index=False)

            tiles_ea = gpd.GeoDataFrame(
                df.loc[poly_idx, ["_tile_idx"]].copy(),
                geometry=poly_geoms.loc[poly_valid_after].values,
                crs="EPSG:4326",
            ).to_crs(GEORGIA_EQUAL_AREA_CRS)

            with warnings.catch_warnings():
                warnings.simplefilter("ignore", UserWarning)
                joined = gpd.sjoin(
                    tiles_ea[["_tile_idx", "geometry"]],
                    georgia_municipalities_ea[["muni_name", "geometry"]],
                    how="inner",
                    predicate="intersects",
                )

            if not joined.empty:
                counts = joined["_tile_idx"].value_counts()
                multi_ids = set(counts[counts > 1].index)

                if multi_ids:
                    single_matches = joined.loc[
                        ~joined["_tile_idx"].isin(multi_ids),
                        ["_tile_idx", "muni_name"],
                    ]
                    multi_matches = joined.loc[joined["_tile_idx"].isin(multi_ids)].copy()

                    tile_geom_lookup = tiles_ea.set_index("_tile_idx")["geometry"]
                    muni_geom_lookup = georgia_municipalities_ea["geometry"]

                    t_geoms = tile_geom_lookup.loc[multi_matches["_tile_idx"]].to_numpy()
                    m_geoms = muni_geom_lookup.loc[multi_matches["index_right"]].to_numpy()
                    multi_matches["_overlap_area"] = shapely.area(shapely.intersection(t_geoms, m_geoms))
                    grouped_overlap = (
                        multi_matches.groupby(["_tile_idx", "muni_name"], as_index=False)["_overlap_area"]
                        .sum()
                    )
                    best_multi = (
                        grouped_overlap.sort_values(
                            ["_tile_idx", "_overlap_area", "muni_name"],
                            ascending=[True, False, True],
                        )
                        .drop_duplicates(subset=["_tile_idx"], keep="first")[["_tile_idx", "muni_name"]]
                    )
                    matched_parts.extend([single_matches, best_multi])
                    log.info(
                        "სასაზღვრო tile-ები განაწილდა მაქსიმალური გადაკვეთის ფართობით: %d tile.",
                        len(multi_ids),
                    )
                else:
                    matched_parts.append(joined[["_tile_idx", "muni_name"]].copy())

    if not fallback_df.empty:
        if matched_parts:
            log.info("ცენტროიდით დაემატა %d tile (არავალიდური/ცარიელი WKT).", len(fallback_df))
        matched_parts.append(_centroid_join(fallback_df, georgia_municipalities))

    if not matched_parts:
        return pd.DataFrame()

    matched = pd.concat(matched_parts, ignore_index=True).drop_duplicates(subset=["_tile_idx"], keep="first")
    if matched.empty:
        return pd.DataFrame()

    return df.merge(matched, on="_tile_idx", how="inner").drop(columns=["_tile_idx"])


# --------------------------------------------------------------------------- #
# ქეშის ვალიდაცია და სტატისტიკური აგრეგაცია
# --------------------------------------------------------------------------- #
def is_valid_agg_dict(data: object) -> bool:
    if not isinstance(data, dict) or not data or NATIONAL_KEY not in data:
        return False
    nat = data.get(NATIONAL_KEY)
    return isinstance(nat, dict) and is_valid_num(nat.get("tests")) and nat["tests"] > 0


def load_valid_agg_cached(path: Path, agg_cache: dict[Path, dict[str, Any]]) -> dict[str, Any] | None:
    if path in agg_cache:
        return agg_cache[path]
    if not path.exists() or path.stat().st_size == 0:
        return None
    try:
        data = read_json_strict(path)
    except Exception:
        return None
    if not is_valid_agg_dict(data):
        return None
    agg_cache[path] = data
    return data


def is_valid_points_file(path: Path) -> bool:
    if not path.exists() or path.stat().st_size == 0:
        return False
    try:
        data = read_json_strict(path)
    except Exception:
        return False
    return (
        isinstance(data, dict)
        and data.get("type") == "FeatureCollection"
        and isinstance(data.get("features"), list)
        and len(data["features"]) > 0
    )


def build_points_geojson(df: pd.DataFrame) -> dict[str, object]:
    """აგენერირებს კომპაქტურ GeoJSON FeatureCollection-ს დამრგვალებული კოორდინატებით.

    წერტილები დალაგებულია ტესტების რაოდენობის ზრდადობით, რათა დიდი ნიმუშის
    მქონე tile-ები Canvas რენდერისას ყოველთვის ზემოდან გამოჩნდეს.
    """
    ordered = df.sort_values("tests", ascending=True, kind="mergesort")
    lons = ordered["tile_x"].to_numpy(dtype=float)
    lats = ordered["tile_y"].to_numpy(dtype=float)
    munis = ordered["muni_name"].astype(str).tolist()
    downloads = ordered["download"].to_numpy(dtype=float)
    uploads = ordered["upload"].to_numpy(dtype=float)
    pings = ordered["ping"].to_numpy(dtype=float)
    tests = ordered["tests"].to_numpy(dtype=int)
    devices = ordered["devices"].to_numpy(dtype=int)

    has_lat_down = "avg_lat_down_ms" in ordered.columns
    has_lat_up = "avg_lat_up_ms" in ordered.columns
    lat_downs = (
        pd.to_numeric(ordered["avg_lat_down_ms"], errors="coerce").to_numpy(dtype=float)
        if has_lat_down
        else None
    )
    lat_ups = (
        pd.to_numeric(ordered["avg_lat_up_ms"], errors="coerce").to_numpy(dtype=float)
        if has_lat_up
        else None
    )

    features: list[dict[str, object]] = []
    for idx, (lon, lat, muni, dl, ul, pg, t, d) in enumerate(
        zip(lons, lats, munis, downloads, uploads, pings, tests, devices)
    ):
        props: dict[str, object] = {
            "muni_name": muni,
            "download": round(float(dl), 1) if math.isfinite(dl) else None,
            "upload": round(float(ul), 1) if math.isfinite(ul) else None,
            "ping": int(round(float(pg))) if math.isfinite(pg) else None,
            "tests": int(t),
            "devices": int(d),
        }
        if lat_downs is not None:
            ld = lat_downs[idx]
            if math.isfinite(ld) and ld >= 0:
                props["lat_down_ms"] = int(round(float(ld)))
        if lat_ups is not None:
            lu = lat_ups[idx]
            if math.isfinite(lu) and lu >= 0:
                props["lat_up_ms"] = int(round(float(lu)))

        features.append(
            {
                "type": "Feature",
                "geometry": {
                    "type": "Point",
                    "coordinates": [
                        round(float(lon), COORD_PRECISION),
                        round(float(lat), COORD_PRECISION),
                    ],
                },
                "properties": props,
            }
        )
    return {"type": "FeatureCollection", "features": features}


def weighted_avg(
    values: pd.Series,
    weights: pd.Series,
    min_value: float | None = 0.0,
) -> float | None:
    """Computes per-metric tests-weighted mean ignoring NaN/inf and invalid negative values."""
    v = pd.to_numeric(values, errors="coerce").to_numpy(dtype=float)
    w = pd.to_numeric(weights, errors="coerce").to_numpy(dtype=float)
    mask = np.isfinite(v) & np.isfinite(w) & (w > 0)
    if min_value is not None:
        mask &= v >= min_value
    if not mask.any():
        return None
    return float(np.average(v[mask], weights=w[mask]))


def _safe_min_max(
    series: pd.Series,
    ndigits: int,
    min_value: float | None = 0.0,
) -> tuple[float | int | None, float | int | None]:
    vals = pd.to_numeric(series, errors="coerce").to_numpy(dtype=float)
    mask = np.isfinite(vals)
    if min_value is not None:
        mask &= vals >= min_value
    vals = vals[mask]
    if vals.size == 0:
        return None, None
    lo = round(float(vals.min()), ndigits)
    hi = round(float(vals.max()), ndigits)
    if ndigits == 0:
        return int(lo), int(hi)
    return float(lo), float(hi)


def build_stats(grp: pd.DataFrame, reliable: bool) -> dict[str, object]:
    weights = grp["tests"]
    dl_raw = grp["download_raw"]
    ul_raw = grp["upload_raw"]
    pg_raw = grp["ping_raw"]
    tests_sum = int(grp["tests"].sum())
    devices_sum = int(grp["devices"].sum())

    dl_avg = weighted_avg(dl_raw, weights, min_value=0.0)
    ul_avg = weighted_avg(ul_raw, weights, min_value=0.0)
    pg_avg = weighted_avg(pg_raw, weights, min_value=0.0)

    dl_min, dl_max = _safe_min_max(dl_raw, 1)
    ul_min, ul_max = _safe_min_max(ul_raw, 1)
    pg_min, pg_max = _safe_min_max(pg_raw, 0)

    stats: dict[str, object] = {
        "download": round(dl_avg, 1) if dl_avg is not None else None,
        "download_min": dl_min,
        "download_max": dl_max,
        "upload": round(ul_avg, 1) if ul_avg is not None else None,
        "upload_min": ul_min,
        "upload_max": ul_max,
        "ping": int(round(pg_avg, 0)) if pg_avg is not None else None,
        "ping_min": pg_min,
        "ping_max": pg_max,
        "tests": tests_sum,
        "devices": devices_sum,
        "locations": int(len(grp)),
        "reliable": reliable,
    }

    # Optional loaded latency metrics (Ookla Parquet Q4 2022+)
    if "avg_lat_down_ms" in grp.columns:
        lat_down = weighted_avg(grp["avg_lat_down_ms"], weights, min_value=0.0)
        if lat_down is not None:
            stats["lat_down_ms"] = int(round(lat_down, 0))
    if "avg_lat_up_ms" in grp.columns:
        lat_up = weighted_avg(grp["avg_lat_up_ms"], weights, min_value=0.0)
        if lat_up is not None:
            stats["lat_up_ms"] = int(round(lat_up, 0))

    return stats


def process_period(
    network_type: str,
    period: Period,
    georgia_municipalities: gpd.GeoDataFrame,
    georgia_municipalities_ea: gpd.GeoDataFrame,
    agg_cache: dict[Path, dict[str, Any]],
    valid_points_paths: set[Path],
    force: bool = False,
) -> str:
    """ამუშავებს ერთ კვარტალს. აბრუნებს: 'skipped' | 'updated' | 'no_data' | 'failed'."""
    points_file = period.output_points_path(network_type)
    agg_file = period.output_agg_path(network_type)

    if not force:
        cached_agg = load_valid_agg_cached(agg_file, agg_cache)
        if cached_agg is not None and is_valid_points_file(points_file):
            valid_points_paths.add(points_file)
            log.info("⏭️ უკვე არსებობს და ვალიდურია: %s Q%s", period.year, period.quarter)
            return "skipped"

    if not force and (points_file.exists() or agg_file.exists()):
        log.warning(
            "⚠️ არსებული ფაილი არასრულია ან დაზიანებულია, თავიდან გენერირება: %s Q%s",
            period.year,
            period.quarter,
        )

    log.info("⏳ ვიწერთ და ვამუშავებთ: %s", period.s3_url(network_type))

    try:
        df = read_ookla_parquet_georgia(period.s3_key(network_type))

        if df.empty:
            log.warning("⚠️ საქართველოში მონაცემები არ მოიძებნა: %s Q%s", period.year, period.quarter)
            return "no_data"

        # Sanitize coordinates and tests strictly; apply per-metric na.rm for speeds/latency
        required_pos = ["tile_x", "tile_y", "tests"]
        metric_cols = ["avg_d_kbps", "avg_u_kbps", "avg_lat_ms"]
        df = df.dropna(subset=required_pos).copy()
        for col in required_pos + metric_cols:
            df[col] = pd.to_numeric(df[col], errors="coerce")
        df["devices"] = pd.to_numeric(df["devices"], errors="coerce").fillna(0).clip(lower=0)

        for col in metric_cols:
            arr = df[col].to_numpy(dtype=float)
            invalid_metric = ~np.isfinite(arr) | (arr < 0)
            if invalid_metric.any():
                df.loc[invalid_metric, col] = np.nan

        valid_mask = (
            np.isfinite(df["tile_x"].to_numpy(dtype=float))
            & np.isfinite(df["tile_y"].to_numpy(dtype=float))
            & np.isfinite(df["tests"].to_numpy(dtype=float))
            & np.isfinite(df["devices"].to_numpy(dtype=float))
            & (df["tests"] > 0)
            & df[metric_cols].notna().any(axis=1).to_numpy()
        )
        df = df.loc[valid_mask].copy()

        if df.empty:
            log.warning("⚠️ ვალიდური ჩანაწერები არ დარჩა: %s Q%s", period.year, period.quarter)
            return "no_data"

        df["tests"] = df["tests"].round(0).astype(int)
        df["devices"] = df["devices"].round(0).astype(int)

        log.info("ვუკავშირებთ მუნიციპალიტეტებს (%d tile)...", len(df))
        joined_df = assign_tiles_to_municipalities(df, georgia_municipalities, georgia_municipalities_ea)

        if joined_df.empty:
            log.warning("⚠️ საზღვრებში მონაცემები არ მოხვდა: %s Q%s", period.year, period.quarter)
            return "no_data"

        joined_df["download_raw"] = joined_df["avg_d_kbps"].astype(float) / 1000.0
        joined_df["upload_raw"] = joined_df["avg_u_kbps"].astype(float) / 1000.0
        joined_df["ping_raw"] = joined_df["avg_lat_ms"].astype(float)
        joined_df["download"] = joined_df["download_raw"].round(1)
        joined_df["upload"] = joined_df["upload_raw"].round(1)
        joined_df["ping"] = joined_df["ping_raw"].round(0)

        # Build BOTH payloads completely in memory before writing anything
        points_payload = build_points_geojson(joined_df)

        agg_data: dict[str, dict[str, object]] = {}
        tot_tests = int(joined_df["tests"].sum())
        if tot_tests > 0:
            agg_data[NATIONAL_KEY] = build_stats(joined_df, True)

        for muni, group in sorted(joined_df.groupby("muni_name"), key=lambda item: str(item[0])):
            tests_sum = int(group["tests"].sum())
            agg_data[str(muni)] = build_stats(group, tests_sum >= MIN_RELIABLE_TESTS)

        # Stage both temp files first, then replace sequentially (minimizes mismatch risk)
        atomic_write_json_pair(
            [(points_file, points_payload), (agg_file, agg_data)],
            separators=(",", ":"),
        )
        agg_cache[agg_file] = agg_data
        valid_points_paths.add(points_file)
        log.info("✅ შეინახა Points: %s (%d ლოკაცია)", points_file.name, len(joined_df))
        log.info("✅ შეინახა Agg: %s", agg_file.name)
        return "updated"

    except Exception as exc:
        log.error("❌ დამუშავების შეცდომა (%s Q%s): %s", period.year, period.quarter, exc, exc_info=True)
        return "failed"


# --------------------------------------------------------------------------- #
# ტრენდების გენერაცია
# --------------------------------------------------------------------------- #
def quarter_timestamp_ms(year_str: str, quarter_str: str) -> int:
    dt = datetime.strptime(f"{year_str}-{QUARTER_TO_MONTH[quarter_str]}-01", "%Y-%m-%d").replace(
        tzinfo=timezone.utc
    )
    return int(dt.timestamp() * 1000)


def expand_quarter_range(quarters: set[str]) -> list[str]:
    """Returns every calendar quarter from min to max inclusive (e.g. '2022 Q1'..'2022 Q4')."""
    if not quarters:
        return []
    parsed = sorted(
        (int(q.split(" ")[0]), int(q.split(" ")[1][1:]))
        for q in quarters
    )
    start_y, start_q = parsed[0]
    end_y, end_q = parsed[-1]
    out: list[str] = []
    y, q = start_y, start_q
    while (y, q) <= (end_y, end_q):
        out.append(f"{y} Q{q}")
        q += 1
        if q > 4:
            q = 1
            y += 1
    return out


def sanitize_metric_or_none(value: object) -> float | int | None:
    if not is_valid_num(value):
        return None
    return value  # type: ignore[return-value]


def generate_trends(
    georgia_municipalities: gpd.GeoDataFrame,
    agg_cache: dict[Path, dict[str, Any]],
) -> bool:
    """აბრუნებს True-ს, თუ რომელიმე trend ფაილი შეიცვალა."""
    log.info("ვაგენერირებთ ტრენდების მონაცემებს...")
    any_changed = False
    muni_names = sorted(georgia_municipalities["muni_name"].unique())

    for network_type in ("mobile", "fixed"):
        trend_data: dict[str, Any] = {
            "national": [],
            "municipalities": {str(m): [] for m in muni_names},
        }

        agg_files = sorted(DATA_DIR.glob(f"georgia_{network_type}_*_agg.json"))
        if not agg_files:
            continue

        national_by_q: dict[str, dict[str, object]] = {}
        muni_by_q: dict[str, dict[str, dict[str, object]]] = {str(m): {} for m in muni_names}

        for af in agg_files:
            match = AGG_STEM_RE.match(af.stem)
            if not match:
                continue
            year = match.group(2)
            quarter = f"Q{match.group(3)}"
            quarter_str = f"{year} {quarter}"
            timestamp = quarter_timestamp_ms(year, quarter)

            agg_data = load_valid_agg_cached(af, agg_cache)
            if agg_data is None:
                log.warning("⚠️ გამოტოვებულია დაზიანებული ან ცარიელი ფაილი: %s", af.name)
                continue

            # load_valid_agg_cached guarantees NATIONAL_KEY exists with numeric tests > 0
            national_entry = agg_data[NATIONAL_KEY]
            nat_tests = int(national_entry["tests"])
            national_by_q[quarter_str] = {
                "quarter": quarter_str,
                "download": sanitize_metric_or_none(national_entry.get("download")),
                "upload": sanitize_metric_or_none(national_entry.get("upload")),
                "ping": sanitize_metric_or_none(national_entry.get("ping")),
                "tests": nat_tests,
                "reliable": bool(national_entry.get("reliable", nat_tests >= MIN_RELIABLE_TESTS)),
                "timestamp": timestamp,
            }

            for muni, stats in agg_data.items():
                if muni == NATIONAL_KEY or not isinstance(stats, dict):
                    continue
                if muni not in muni_by_q:
                    log.warning(
                        "⚠️ %s-ში მუნიციპალიტეტი '%s' არ მოიძებნა საზღვრების ფაილში — გამოტოვებულია ტრენდიდან.",
                        af.name,
                        muni,
                    )
                    continue
                raw_tests = stats.get("tests")
                tests = int(raw_tests) if is_valid_num(raw_tests) and raw_tests > 0 else 0
                reliable = bool(stats.get("reliable", tests >= MIN_RELIABLE_TESTS))
                muni_by_q[muni][quarter_str] = {
                    "quarter": quarter_str,
                    "download": sanitize_metric_or_none(stats.get("download")),
                    "upload": sanitize_metric_or_none(stats.get("upload")),
                    "ping": sanitize_metric_or_none(stats.get("ping")),
                    "tests": tests,
                    "reliable": reliable,
                    "timestamp": timestamp,
                }

        all_quarters = expand_quarter_range(set(national_by_q.keys()))
        for q in all_quarters:
            if q in national_by_q:
                trend_data["national"].append(national_by_q[q])
            else:
                y_str, q_str = q.split(" ")
                trend_data["national"].append(
                    {
                        "quarter": q,
                        "download": None,
                        "upload": None,
                        "ping": None,
                        "tests": 0,
                        "reliable": False,
                        "timestamp": quarter_timestamp_ms(y_str, q_str),
                    }
                )

        for muni in muni_names:
            muni_key = str(muni)
            existing_q = muni_by_q[muni_key]
            filled: list[dict[str, object]] = []
            for q in all_quarters:
                if q in existing_q:
                    filled.append(existing_q[q])
                else:
                    y_str, q_str = q.split(" ")
                    filled.append(
                        {
                            "quarter": q,
                            "download": None,
                            "upload": None,
                            "ping": None,
                            "tests": 0,
                            "reliable": False,
                            "timestamp": quarter_timestamp_ms(y_str, q_str),
                        }
                    )
            trend_data["municipalities"][muni_key] = filled

        trend_file = DATA_DIR / f"trend_{network_type}.json"
        if write_json_if_changed(trend_file, trend_data, separators=(",", ":")):
            log.info("✅ განახლდა ტრენდის ფაილი: %s", trend_file.name)
            any_changed = True
        else:
            log.info("⏭️ ტრენდის ფაილი უცვლელია: %s", trend_file.name)

    return any_changed


# --------------------------------------------------------------------------- #
# Metadata (per-period schema tracking prevents v1->v2 upgrade deadlocks)
# --------------------------------------------------------------------------- #
def _load_existing_metadata() -> dict[str, Any] | None:
    meta_path = DATA_DIR / "metadata.json"
    if not meta_path.exists():
        return None
    try:
        loaded = read_json_strict(meta_path)
    except Exception:
        return None
    return loaded if isinstance(loaded, dict) else None


def generate_metadata(
    agg_cache: dict[Path, dict[str, Any]],
    valid_points_paths: set[Path],
    updated_periods: dict[str, set[str]],
    existing_meta: dict[str, Any] | None,
    data_changed: bool = False,
) -> None:
    if not DATA_DIR.exists():
        return

    mobile_periods: set[str] = set()
    fixed_periods: set[str] = set()

    for p in DATA_DIR.glob("georgia_*_*_agg.json"):
        m = AGG_STEM_RE.match(p.stem)
        if not m:
            continue
        network_type = m.group(1)
        period_id = f"{m.group(2)}_Q{m.group(3)}"
        if load_valid_agg_cached(p, agg_cache) is None:
            log.warning("⚠️ metadata.json-ში არ დაემატა არავალიდური ფაილი: %s", p.name)
            continue
        points_path = DATA_DIR / f"georgia_{network_type}_{period_id}.geojson"
        if points_path not in valid_points_paths:
            if is_valid_points_file(points_path):
                valid_points_paths.add(points_path)
            else:
                log.warning(
                    "⚠️ metadata.json-ში არ დაემატა პერიოდი დაწყვილებული GeoJSON-ის გარეშე: %s",
                    period_id,
                )
                continue
        if network_type == "mobile":
            mobile_periods.add(period_id)
        else:
            fixed_periods.add(period_id)

    all_periods = mobile_periods | fixed_periods
    periods_info = {}
    for p in sorted(all_periods):
        y_str, q_str = p.split("_")
        periods_info[p] = {"year": int(y_str), "quarter": q_str}

    new_mobile = sorted(mobile_periods, reverse=True)
    new_fixed = sorted(fixed_periods, reverse=True)

    # Track schema_version per individual period so partial retries promote cleanly to v2
    prev_meta_schema = 0
    prev_period_schema: dict[str, dict[str, int]] = {"mobile": {}, "fixed": {}}
    if existing_meta:
        meth = existing_meta.get("methodology")
        if isinstance(meth, dict):
            raw_sv = meth.get("schema_version")
            if isinstance(raw_sv, int) and not isinstance(raw_sv, bool):
                prev_meta_schema = raw_sv
        raw_ps = existing_meta.get("period_schema")
        if isinstance(raw_ps, dict):
            for net in ("mobile", "fixed"):
                if isinstance(raw_ps.get(net), dict):
                    prev_period_schema[net] = {
                        str(k): int(v)
                        for k, v in raw_ps[net].items()
                        if is_valid_num(v)
                    }

    target_schema = int(METHODOLOGY_INFO["schema_version"])
    new_period_schema: dict[str, dict[str, int]] = {"mobile": {}, "fixed": {}}
    for net, periods_list in (("mobile", new_mobile), ("fixed", new_fixed)):
        for pid in sorted(periods_list):
            if pid in updated_periods.get(net, set()):
                new_period_schema[net][pid] = target_schema
            elif pid in prev_period_schema[net]:
                new_period_schema[net][pid] = prev_period_schema[net][pid]
            elif prev_meta_schema >= target_schema:
                new_period_schema[net][pid] = prev_meta_schema
            else:
                new_period_schema[net][pid] = 1

    all_listed = list(new_period_schema["mobile"].values()) + list(new_period_schema["fixed"].values())
    all_periods_v2 = bool(all_listed) and all(v >= target_schema for v in all_listed)

    if all_periods_v2:
        methodology_out: dict[str, object] = METHODOLOGY_INFO
    else:
        legacy_count = sum(1 for v in all_listed if v < target_schema)
        methodology_out = {
            "schema_version": 1,
            "note": (
                f"{legacy_count} legacy period(s) not yet rebuilt with v2 methodology — "
                "run with --force to upgrade them"
            ),
        }
        if legacy_count > 0:
            log.warning(
                "⚠️ %d პერიოდი ჯერ კიდევ ძველი v1 მეთოდოლოგიითაა — განახლებისთვის გაუშვით --year/--quarter --force (ან სრული --force).",
                legacy_count,
            )

    metadata_path = DATA_DIR / "metadata.json"
    if (
        existing_meta is not None
        and not data_changed
        and existing_meta.get("mobile") == new_mobile
        and existing_meta.get("fixed") == new_fixed
        and existing_meta.get("periods_info") == periods_info
        and existing_meta.get("period_schema") == new_period_schema
        and existing_meta.get("methodology") == methodology_out
        and isinstance(existing_meta.get("generated_at"), str)
        and existing_meta["generated_at"].strip() != ""
    ):
        log.info("⏭️ metadata.json უცვლელია — commit არ დასჭირდება.")
        return

    generated_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    atomic_write_json(
        metadata_path,
        {
            "mobile": new_mobile,
            "fixed": new_fixed,
            "periods_info": periods_info,
            "period_schema": new_period_schema,
            "methodology": methodology_out,
            "generated_at": generated_at,
        },
        indent=2,
    )
    log.info("✅ მეტადატის ფაილი (%s) განახლდა.", metadata_path.name)


# --------------------------------------------------------------------------- #
# Entry point
# --------------------------------------------------------------------------- #
def parse_args(argv: Iterable[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Ookla Open Data -> Georgia internet speed extractor."
    )
    parser.add_argument("--year", type=int, help=f"სამიზნე წელი ({MIN_YEAR}-{MAX_YEAR})")
    parser.add_argument("--quarter", type=int, choices=[1, 2, 3, 4], help="სამიზნე კვარტალი (1-4)")
    parser.add_argument(
        "--force",
        action="store_true",
        help="არსებული ვალიდური ფაილების თავიდან გენერირება",
    )
    args = parser.parse_args(argv)
    if (args.year is not None) != (args.quarter is not None):
        parser.error("--year და --quarter ერთად უნდა იყოს მითითებული, ან არცერთი.")
    if args.year is not None and not (MIN_YEAR <= args.year <= MAX_YEAR):
        parser.error(f"--year უნდა იყოს {MIN_YEAR}-დან {MAX_YEAR}-მდე.")
    return args


def main(argv: Iterable[str] | None = None) -> int:
    args = parse_args(argv)
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    try:
        muni_name_map = load_muni_name_map()
        georgia_municipalities = get_georgia_municipalities(muni_name_map)
        georgia_municipalities_ea = georgia_municipalities.to_crs(GEORGIA_EQUAL_AREA_CRS)
    except Exception as exc:
        log.error("ინიციალიზაცია ჩავარდა: %s", exc)
        return 1

    had_errors = False
    any_period_updated = False
    existing_meta = _load_existing_metadata()
    agg_cache: dict[Path, dict[str, Any]] = {}
    valid_points_paths: set[Path] = set()
    updated_periods: dict[str, set[str]] = {"mobile": set(), "fixed": set()}

    for network_type in ("mobile", "fixed"):
        if args.year is not None and args.quarter is not None:
            log.info("--- ვამუშავებთ: %s Q%s (%s) ---", args.year, args.quarter, network_type.upper())
        else:
            log.info("--- ვეძებთ მონაცემებს (%s) ---", network_type.upper())

        periods, discovery_error = get_target_periods(network_type, args.year, args.quarter)
        if discovery_error:
            had_errors = True
        if not periods:
            log.error("ვერ მოიძებნა ვერცერთი პერიოდი %s-ისთვის.", network_type.upper())
            had_errors = True

        for period in periods:
            status = process_period(
                network_type,
                period,
                georgia_municipalities,
                georgia_municipalities_ea,
                agg_cache,
                valid_points_paths,
                force=args.force,
            )
            if status == "updated":
                any_period_updated = True
                updated_periods[network_type].add(period.period_id)
            elif status in ("failed", "no_data"):
                had_errors = True

    need_rebuild_summary = (
        any_period_updated
        or not had_errors
        or not (DATA_DIR / "metadata.json").exists()
        or not (DATA_DIR / "trend_mobile.json").exists()
        or not (DATA_DIR / "trend_fixed.json").exists()
    )
    if need_rebuild_summary:
        trends_changed = generate_trends(georgia_municipalities, agg_cache)
        generate_metadata(
            agg_cache=agg_cache,
            valid_points_paths=valid_points_paths,
            updated_periods=updated_periods,
            existing_meta=existing_meta,
            data_changed=(any_period_updated or trends_changed),
        )
    else:
        log.warning("⚠️ შეცდომების გამო ცვლილება არ დაფიქსირდა — ტრენდების/მეტადატის ხელახალი გენერაცია გამოტოვებულია.")

    if had_errors:
        log.error("დამუშავება დასრულდა შეცდომებით.")
        return 1

    return 0


if __name__ == "__main__":
    sys.exit(main())