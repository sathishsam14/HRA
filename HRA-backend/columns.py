# columns.py
# Single source of truth for standard BSM (22) and BWM (21) Excel column names and fallback aliases.

import re
from typing import Dict, List, Optional, Tuple
import pandas as pd

# Standard BSM (Master History) — 22 columns in exact positional order
STANDARD_BSM_COLUMNS: Tuple[str, ...] = (
    "venue",
    "racedate",
    "raceseason",
    "racecategory",
    "raceno",
    "cardno",
    "distance",
    "currat",
    "HorseName",
    "horswgt",
    "shoe",
    "startstall",
    "weighthd",
    "jockey",
    "weightcd",
    "placing",
    "Timing",
    "Verdict",
    "chgrat",
    "trainer",
    "pent",
    "Railing Position",
)

# Standard BWM (Current Race) — 21 columns in exact positional order (includes weighthd, no chgrat)
STANDARD_BWM_COLUMNS: Tuple[str, ...] = (
    "venue",
    "racedate",
    "raceseason",
    "racecat",
    "raceno",
    "cardno",
    "distance",
    "currat",
    "HorseName",
    "horswgt",
    "shoe",
    "startstall",
    "weighthd",
    "jockey",
    "weightcd",
    "placing",
    "Timing",
    "Verdict",
    "trainer",
    "pent",
    "Railing Position",
)

# Legacy BSM header names (fallback only) in exact positional order
OLD_BSM_COLUMNS: Tuple[str, ...] = (
    "Venue",
    "Race Date",
    "Race Season",
    "Race Category",
    "Race No",
    "Card No",
    "Distance",
    "Current Rating",
    "Horse Name",
    "Horse Weight",
    "Shoes",
    "Start Gate",
    "Weight Declare",
    "Jockey",
    "Weight Carried",
    "Placing",
    "Timing",
    "Verdict",
    "Change Rating",
    "Trainer",
    "Penetrometer  Reading",
    "Railing Position",
)

def normalize_col_name(name: object) -> str:
    """Normalizes Excel header text by trimming, collapsing spaces, and lowercasing."""
    return re.sub(r"\s+", " ", str(name or "").strip()).lower()


def _build_legacy_map(standard_cols: Tuple[str, ...]) -> Dict[str, str]:
    mapping: Dict[str, str] = {}
    # Legacy positional correspondence
    if len(standard_cols) == len(OLD_BSM_COLUMNS):
        for old_name, std_name in zip(OLD_BSM_COLUMNS, standard_cols):
            mapping[normalize_col_name(old_name)] = std_name
    else:
        # BWM skips chgrat
        bwm_old = [c for c in OLD_BSM_COLUMNS if c != "Change Rating"]
        for old_name, std_name in zip(bwm_old, standard_cols):
            mapping[normalize_col_name(old_name)] = std_name
        mapping["racecategory"] = "racecat"

    # Standard names take highest precedence
    for std_name in standard_cols:
        mapping[normalize_col_name(std_name)] = std_name

    # Extra common spacing variants
    mapping["penetrometer reading"] = "pent"
    mapping["penetrometer"] = "pent"
    return mapping


LEGACY_TO_STANDARD_BSM: Dict[str, str] = _build_legacy_map(STANDARD_BSM_COLUMNS)
LEGACY_TO_STANDARD_BWM: Dict[str, str] = _build_legacy_map(STANDARD_BWM_COLUMNS)


def _read_first_excel_sheet(path: str) -> pd.DataFrame:
    """Read only workbook sheet 0, matching btc_rating_model.load_bsm/load_bwm."""
    with pd.ExcelFile(path) as workbook:
        sheets = workbook.sheet_names or []
        if len(sheets) > 1:
            ignored = ", ".join(repr(name) for name in sheets[1:])
            print(f"⚠️ [EXCEL] {path}: reading first sheet {sheets[0]!r}; ignored other sheets: {ignored}")
    return pd.read_excel(path, sheet_name=0)


def read_bsm_standard_df(path: str) -> pd.DataFrame:
    """
    Reads only the first BSM worksheet (index 0).
    Maps 22 columns by position FIRST onto STANDARD_BSM_COLUMNS (just like btc_rating_model.load_bsm);
    falls back to standard/old header-name normalization otherwise.
    """
    df = _read_first_excel_sheet(path)
    if df.shape[1] == len(STANDARD_BSM_COLUMNS):
        df = df.copy()
        df.columns = list(STANDARD_BSM_COLUMNS)
        return df

    renamed = {}
    for col in df.columns:
        norm = normalize_col_name(col)
        if norm in LEGACY_TO_STANDARD_BSM:
            renamed[col] = LEGACY_TO_STANDARD_BSM[norm]
    return df.rename(columns=renamed)


def read_bwm_standard_df(path: str) -> pd.DataFrame:
    """
    Reads only the first BWM worksheet (index 0).
    Maps standard and fallback header names onto STANDARD_BWM_COLUMNS, using positional
    assignment first if 21 columns are present.
    """
    df = _read_first_excel_sheet(path)
    if df.shape[1] == len(STANDARD_BWM_COLUMNS):
        df = df.copy()
        df.columns = list(STANDARD_BWM_COLUMNS)
        return df

    renamed = {}
    for col in df.columns:
        norm = normalize_col_name(col)
        if norm in LEGACY_TO_STANDARD_BWM:
            renamed[col] = LEGACY_TO_STANDARD_BWM[norm]
    return df.rename(columns=renamed)
