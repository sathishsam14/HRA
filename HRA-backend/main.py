"""HRA Python Backend API exposing the BTC Hybrid Rating-Change Recommender service."""

import os
import io
import gc
import re
import uuid
import fcntl
import hmac
import json
import time
import base64
import hashlib
import shutil
import struct
import tempfile
import threading
import contextlib
from datetime import datetime
from typing import Optional, List, Dict, Any, Tuple
import numpy as np
import pandas as pd
import openpyxl
from openpyxl.styles import Alignment, Font
import docx
import olefile
from pypdf import PdfReader
from fastapi import FastAPI, UploadFile, File, Form, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from btc_rating_model import (
    first_number,
    load_bsm,
    load_bwm,
    mine_reports,
    build_features,
    RatingModel,
    justify,
    validate as btc_validate,
)
from columns import (
    STANDARD_BSM_COLUMNS,
    STANDARD_BWM_COLUMNS,
    read_bsm_standard_df,
    read_bwm_standard_df,
)
from ingestion import (
    MASTER_REPORT_CANONICAL,
    _archive_dir,
    _data_dir,
    _default_bsm_path,
    _master_reports_dir,
    _staged_reports_dir,
    ack_pending_db_sync,
    append_day_reports_to_master,
    extract_report_structure,
    finalize_day_reports_in_master,
    get_date_report_availability,
    get_pending_db_sync,
    get_storage_status_snapshot,
    run_folder_ingestion,
    sync_master_from_storage,
)
from log_helper import log_error, log_info, log_warn
from storage import FOLDER_INCOMING_RACE, FOLDER_MASTER, get_storage

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _load_dotenv_file(dotenv_path: str) -> None:
    if not os.path.isfile(dotenv_path):
        return
    try:
        with open(dotenv_path, "r", encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if not s or s.startswith("#") or "=" not in s:
                    continue
                k, v = s.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and k not in os.environ:
                    os.environ[k] = v
    except Exception:
        pass


_load_dotenv_file(os.path.join(BASE_DIR, ".env"))

app = FastAPI(title="BTC Rating Engine Backend", version="1.0.0")


@app.middleware("http")
async def require_backend_api_key(request: Request, call_next):
    path = request.url.path or ""
    if path.startswith("/api/") and path != "/health":
        expected_key = (os.getenv("BACKEND_API_KEY") or "").strip()
        provided_key = (request.headers.get("X-Backend-API-Key") or "").strip()
        if not expected_key or not provided_key or not hmac.compare_digest(provided_key, expected_key):
            return JSONResponse(status_code=401, content={"detail": "Unauthorized"})
    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

MASTER_DIR = os.getenv("MASTER_DIR", os.path.join(BASE_DIR, "data"))
ARCHIVE_DIR = os.getenv("ARCHIVE_DIR", os.path.join(MASTER_DIR, "archive"))
REPORTS_DIR = os.getenv("REPORTS_DIR", os.path.join(MASTER_DIR, "reports"))
DEFAULT_BSM_PATH = _default_bsm_path()
CONFIRMED_RACES_PATH = os.path.join(MASTER_DIR, "confirmed_races.json")
MODEL_FILE_PATH = os.path.join(BASE_DIR, "btc_rating_model.py")

REPORT_SOURCES = ["stewards", "vet", "starter", "incident"]
REPORT_TYPE_MAP = {
    "STIPE": "stewards",
    "STEWARDS": "stewards",
    "VETERINARY": "vet",
    "VET": "vet",
    "STARTER": "starter",
    "INCIDENT": "incident",
    "INCIDENCE": "incident",
}

# In-memory caches for instant (~30ms) responses
_cached_bsm = None
_cached_model = None
_cached_ev = None
_cached_raw_bsm_rows = None
_training_info = {}
_data_version = 1
_trained_data_version = 0
_version_lock = threading.Lock()
_model_lock = threading.Lock()
_bsm_append_lock = threading.Lock()
_history_bsm_cache = None
_history_cache_lock = threading.Lock()
_accuracy_cache: Dict[Tuple[int, str], Dict[str, Any]] = {}
_accuracy_lock = threading.Lock()
_master_sync_throttle_lock = threading.Lock()
_last_master_sync_check_mono = 0.0


def _bump_data_version() -> int:
    global _data_version
    with _version_lock:
        _data_version += 1
        return _data_version


REPORT_SOURCE_ORDER = ["vet", "starter", "incident", "stewards"]
_poll_stop_event = threading.Event()
_poll_thread: Optional[threading.Thread] = None


def get_loaded_report_sources() -> List[str]:
    """Reads stored .docx report files from master_reports, staged_reports, or legacy REPORTS_DIR."""
    loaded = []
    master_rep_dir = _master_reports_dir()
    staged_rep_dir = _staged_reports_dir()
    for src in REPORT_SOURCE_ORDER:
        master_path = os.path.join(master_rep_dir, MASTER_REPORT_CANONICAL[src])
        if os.path.isfile(master_path):
            loaded.append(src)
            continue
        has_staged = False
        if os.path.isdir(staged_rep_dir):
            for day_dir in os.listdir(staged_rep_dir):
                if os.path.isfile(os.path.join(staged_rep_dir, day_dir, f"{src}.docx")):
                    has_staged = True
                    break
        if has_staged:
            loaded.append(src)
            continue
        src_dir = os.path.join(REPORTS_DIR, src)
        if os.path.isdir(src_dir) and any(f.lower().endswith(".docx") for f in os.listdir(src_dir)):
            loaded.append(src)
    return loaded


def get_horse_run_dates_lookup() -> Dict[str, List[pd.Timestamp]]:
    """
    Lightweight, read-only in-memory cache mapping UPPER(horse_name) -> sorted list of run dates
    from BSM.xlsx. Loaded lazily once without training RatingModel.
    """
    global _history_bsm_cache
    with _history_cache_lock:
        bsm_path = _default_bsm_path()
        if _history_bsm_cache is None and os.path.exists(bsm_path):
            bsm_df = read_bsm_standard_df(bsm_path)
            bsm_df["d"] = pd.to_datetime(bsm_df[STANDARD_BSM_COLUMNS[1]], format="%d/%m/%Y", errors="coerce")
            horse_col = STANDARD_BSM_COLUMNS[8]
            lookup: Dict[str, List[pd.Timestamp]] = {}
            if bsm_df is not None and not bsm_df.empty:
                for _, row in bsm_df[[horse_col, "d"]].dropna(subset=[horse_col, "d"]).iterrows():
                    h_key = str(row[horse_col]).strip().upper()
                    if h_key:
                        lookup.setdefault(h_key, []).append(pd.Timestamp(row["d"]).normalize())
                for h_key in lookup:
                    lookup[h_key].sort()
            _history_bsm_cache = lookup
        return _history_bsm_cache or {}


def is_use_confirmed_races_enabled() -> bool:
    val = os.getenv("USE_CONFIRMED_RACES", "false").strip().lower()
    return val in ("true", "1", "yes", "on")


def get_model_file_sha256() -> str:
    try:
        h = hashlib.sha256()
        with open(MODEL_FILE_PATH, "rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()
    except Exception:
        return "unknown"


def validate_bsm_file(path: str):
    """Validates BSM.xlsx structure by position (22 columns) and standard mapping BEFORE load_bsm()."""
    expected_cols = len(STANDARD_BSM_COLUMNS)
    try:
        b = read_bsm_standard_df(path)
    except Exception as e:
        raise ValueError(f"Corrupted Excel file: unable to read workbook from {path} ({e})")

    if b.empty:
        raise ValueError(f"Corrupted or empty file: no data rows found in {path}")

    if b.shape[1] != expected_cols:
        raise ValueError(
            f"Corrupted file: expected {expected_cols} columns in BSM, but file has {b.shape[1]}"
        )

    parsed_dates = pd.to_datetime(b[STANDARD_BSM_COLUMNS[1]], format="%d/%m/%Y", errors="coerce")
    if parsed_dates.isna().all():
        raise ValueError("Corrupted file: no valid dd/mm/yyyy race dates found in 'racedate' column.")


def validate_bwm_file(path: str):
    """Validates BWM.xlsx structure (standard 21 columns or legacy fallback) BEFORE load_bwm()."""
    required = [
        "racedate", "raceseason", "racecat", "raceno", "distance",
        "currat", "HorseName", "horswgt", "shoe", "startstall",
        "jockey", "placing", "Timing", "Verdict", "trainer",
        "pent", "Railing Position",
    ]
    try:
        w = read_bwm_standard_df(path)
    except Exception as e:
        raise ValueError(f"Corrupted Excel file: unable to read workbook from {path} ({e})")

    if w.empty:
        raise ValueError(f"Corrupted or empty file: no rows found in {path}")

    if w.shape[1] == len(STANDARD_BWM_COLUMNS):
        if w["HorseName"].isna().all():
            raise ValueError("Corrupted file: missing or empty 'HorseName' column.")
        return

    missing = [c for c in required if c not in w.columns]
    if missing:
        raise ValueError(f"Corrupted file: missing required BWM columns: {', '.join(missing)}")

    if w["HorseName"].isna().all():
        raise ValueError("Corrupted file: missing or empty 'HorseName' column.")


def _extract_doc_text_pure_python(src_path: str) -> List[str]:
    """
    Pure-Python, cross-platform .doc (OLE2 Word 97-2003) text extractor using olefile.
    Reads the WordDocument FIB + Clx piece table when available, falling back to
    printable text extraction from the WordDocument stream.
    """
    if not olefile.isOleFile(src_path):
        raise ValueError("File is not a valid binary .doc (OLE2) document.")

    with olefile.OleFileIO(src_path) as ole:
        if not ole.exists("WordDocument"):
            raise ValueError("Missing WordDocument stream in .doc file.")
        word_stream = ole.openstream("WordDocument").read()

        # Check FIB flags (offset 0x0A, bit 0x0200 selects 1Table vs 0Table)
        flags = struct.unpack_from("<H", word_stream, 0x0A)[0] if len(word_stream) >= 0x0C else 0
        table_name = "1Table" if (flags & 0x0200) else "0Table"

        text = ""
        # Try FIB ccpText + fcClx/lcbClx piece table (Word 97-2003)
        if ole.exists(table_name) and len(word_stream) >= 0x1A6:
            try:
                table_stream = ole.openstream(table_name).read()
                fc_clx, lcb_clx = struct.unpack_from("<II", word_stream, 0x1A2)
                if lcb_clx > 0 and fc_clx + lcb_clx <= len(table_stream):
                    clx = table_stream[fc_clx : fc_clx + lcb_clx]
                    pos = 0
                    while pos < len(clx):
                        clxt = clx[pos]
                        if clxt == 1:  # Prc
                            cb = struct.unpack_from("<H", clx, pos + 1)[0]
                            pos += 3 + cb
                        elif clxt == 2:  # Pcdt
                            lcb = struct.unpack_from("<I", clx, pos + 1)[0]
                            pcdt = clx[pos + 5 : pos + 5 + lcb]
                            n_pieces = (len(pcdt) - 4) // 12
                            cps = struct.unpack_from(f"<{n_pieces + 1}I", pcdt, 0)
                            pieces = []
                            pcd_offset = (n_pieces + 1) * 4
                            for i in range(n_pieces):
                                _, fc, _ = struct.unpack_from("<HIH", pcdt, pcd_offset + i * 8)
                                cp_len = cps[i + 1] - cps[i]
                                is_ansi = bool(fc & 0x40000000)
                                real_fc = (fc & 0x3FFFFFFF) // 2 if is_ansi else (fc & 0x3FFFFFFF)
                                byte_len = cp_len if is_ansi else cp_len * 2
                                chunk = word_stream[real_fc : real_fc + byte_len]
                                pieces.append(chunk.decode("cp1252" if is_ansi else "utf-16-le", errors="replace"))
                            text = "".join(pieces)
                            break
                        else:
                            break
            except Exception:
                text = ""

        if not text:
            # Fallback: extract printable ASCII/Latin runs from WordDocument stream
            text = word_stream.decode("cp1252", errors="ignore")
            text = re.sub(r"[^\x20-\x7E\r\n\t]", "\n", text)

    lines = []
    for raw_line in re.split(r"[\r\n\x0b\x07]+", text):
        cleaned = re.sub(r"[\x00-\x08\x0c\x0e-\x1f]", "", raw_line).strip()
        if cleaned:
            lines.append(cleaned)
    return lines


def convert_report_to_docx(src_path: str, dst_docx_path: str):
    """
    Pure-Python, cross-platform converter (Windows, Ubuntu, macOS) that converts
    .docx, .doc, .pdf, .txt, .xlsx, .xls, .csv into a .docx file
    so the client's mine_reports() / python-docx reader can read it.
    """
    ext = os.path.splitext(src_path)[1].lower()
    os.makedirs(os.path.dirname(dst_docx_path), exist_ok=True)

    if ext == ".docx":
        shutil.copy2(src_path, dst_docx_path)
        return

    doc = docx.Document()

    if ext == ".doc":
        for line in _extract_doc_text_pure_python(src_path):
            doc.add_paragraph(line)
        doc.save(dst_docx_path)
        return

    if ext == ".pdf":
        reader = PdfReader(src_path)
        for page in reader.pages:
            page_text = page.extract_text() or ""
            for line in page_text.splitlines():
                line = line.strip()
                if line:
                    doc.add_paragraph(line)
        doc.save(dst_docx_path)
        return

    if ext == ".txt":
        with open(src_path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if line:
                    doc.add_paragraph(line)
        doc.save(dst_docx_path)
        return

    if ext in (".xlsx", ".xls", ".csv"):
        df = pd.read_csv(src_path) if ext == ".csv" else pd.read_excel(src_path)
        if not df.empty:
            cols = [str(c) for c in df.columns]
            table = doc.add_table(rows=1, cols=len(cols))
            for i, c in enumerate(cols):
                table.rows[0].cells[i].text = c
            for _, row in df.iterrows():
                row_cells = table.add_row().cells
                for i, val in enumerate(row):
                    row_cells[i].text = "" if pd.isna(val) else str(val).strip()
        doc.save(dst_docx_path)
        return

    raise ValueError(f"Unsupported report format: {ext}")


def load_all_report_events(horse_names: set) -> pd.DataFrame:
    """
    Calls the client's mine_reports() on master reports (_master_reports_dir) plus
    staged day reports (_staged_reports_dir) while avoiding double counting any date
    already in master. Falls back to legacy REPORTS_DIR when neither exists yet.
    """
    frames = []
    all_days = set()
    master_rep_dir = _master_reports_dir()
    staged_rep_dir = _staged_reports_dir()

    for src in REPORT_SOURCES:
        paths_for_src: List[str] = []
        master_days_for_src = set()

        master_path = os.path.join(master_rep_dir, MASTER_REPORT_CANONICAL[src])
        if os.path.isfile(master_path):
            paths_for_src.append(master_path)
            try:
                m_dates, _ = extract_report_structure(master_path)
                master_days_for_src = set(m_dates)
            except Exception:
                master_days_for_src = set()

        if os.path.isdir(staged_rep_dir):
            for day_dir in sorted(os.listdir(staged_rep_dir)):
                if day_dir in master_days_for_src:
                    continue
                staged_file = os.path.join(staged_rep_dir, day_dir, f"{src}.docx")
                if os.path.isfile(staged_file):
                    paths_for_src.append(staged_file)

        # Fallback to legacy uploads directory only before storage master/staging is populated
        if not paths_for_src:
            src_dir = os.path.join(REPORTS_DIR, src)
            if os.path.isdir(src_dir):
                legacy_files = sorted(f for f in os.listdir(src_dir) if f.lower().endswith(".docx"))
                paths_for_src.extend(os.path.join(src_dir, f) for f in legacy_files)

        for fpath in paths_for_src:
            try:
                ev_part = mine_reports({src: fpath}, horse_names)
                all_days.update(ev_part.attrs.get("days", []))
                if ev_part is not None and not ev_part.empty:
                    frames.append(ev_part)
            except Exception as e:
                print(f"⚠️ [BACKEND] Failed to mine report {fpath}: {e}")

    if frames:
        ev = pd.concat(frames, ignore_index=True)
        ev = ev.drop_duplicates(subset=["horse", "date", "flag"], keep="first").reset_index(drop=True)
    else:
        ev = pd.DataFrame()

    ev.attrs["days"] = sorted(all_days)
    return ev


def load_confirmed_races_as_df() -> pd.DataFrame:
    """Loads confirmed handicapper decisions and formats them as BSM historical rows."""
    if not os.path.exists(CONFIRMED_RACES_PATH):
        return pd.DataFrame()
    try:
        with open(CONFIRMED_RACES_PATH, "r", encoding="utf-8") as f:
            records = json.load(f)
        if not records or not isinstance(records, list):
            return pd.DataFrame()

        rows = []
        for race in records:
            r_date = pd.to_datetime(race.get("race_date"), errors="coerce")
            season = race.get("season", "2026-27")
            cat = race.get("category", "00-25")
            raceno = race.get("race_no", 1)
            dist = race.get("distance", 1200)

            for entry in race.get("entries", []):
                h_name = str(entry.get("horse_name", "")).strip()
                if not h_name:
                    continue
                rows.append({
                    "d": r_date,
                    "season": season,
                    "cat": cat,
                    "raceno": raceno,
                    "dist": dist,
                    "rating": entry.get("current_rating"),
                    "horse": h_name,
                    "hw": entry.get("horse_weight"),
                    "shoe": entry.get("shoes", "A"),
                    "gate": entry.get("gate"),
                    "jockey": entry.get("jockey", "Unknown"),
                    "place": entry.get("placing"),
                    "timing": entry.get("timing"),
                    "verdict": entry.get("verdict"),
                    "chg": entry.get("confirmed_change", 0),
                    "trainer": entry.get("trainer", "Unknown"),
                    "pent": entry.get("penetrometer", ""),
                    "rail": entry.get("railing", "original position"),
                    "is_target": False,
                })
        return pd.DataFrame(rows)
    except Exception as e:
        print(f"⚠️ [BACKEND] Error loading confirmed races: {e}")
        return pd.DataFrame()


def _clear_all_master_memory_caches() -> None:
    global _cached_bsm, _cached_model, _cached_ev, _cached_raw_bsm_rows, _training_info, _history_bsm_cache, _accuracy_cache
    with _history_cache_lock:
        _history_bsm_cache = None
    with _accuracy_lock:
        _accuracy_cache.clear()
    _cached_bsm = None
    _cached_model = None
    _cached_ev = None
    _cached_raw_bsm_rows = None
    _training_info = {}


def _on_storage_master_updated() -> None:
    _clear_all_master_memory_caches()
    _bump_data_version()


def _sync_master_and_invalidate_if_changed(
    min_interval_seconds: float = 15.0,
    bsm_only: bool = False,
) -> None:
    """Checks remote master/ on a short throttle and purges in-memory caches if missing or replaced."""
    global _last_master_sync_check_mono
    now = time.monotonic()
    with _master_sync_throttle_lock:
        if min_interval_seconds > 0 and (now - _last_master_sync_check_mono) < min_interval_seconds:
            return
        _last_master_sync_check_mono = now

    try:
        synced = sync_master_from_storage(bsm_only=bsm_only)
        if synced.get("bsm_synced"):
            _on_storage_master_updated()
        elif synced.get("reports_synced"):
            _on_storage_reports_updated()
    except Exception as exc:
        log_error("STORAGE", f"Master sync check failed: {exc}")


def _on_storage_reports_updated() -> None:
    _bump_data_version()


def _run_storage_fetch(trigger_rebuild: bool = True) -> Dict[str, Any]:
    global _last_master_sync_check_mono
    result = run_folder_ingestion(
        convert_report_fn=convert_report_to_docx,
        on_master_updated=_on_storage_master_updated,
        on_reports_updated=_on_storage_reports_updated,
    )
    with _master_sync_throttle_lock:
        _last_master_sync_check_mono = time.monotonic()
    if trigger_rebuild and (result.get("master_changed") or result.get("reports_changed")):
        try:
            get_base_data_and_model()
        except Exception as e:
            log_error("MODEL", f"Model reload after ingestion failed: {e}")
    return result


def _storage_poll_loop() -> None:
    interval = int(os.getenv("STORAGE_POLL_INTERVAL_SECONDS", "300"))
    if interval <= 0:
        return
    log_info("STORAGE", f"Background poller started (interval={interval}s, backend={os.getenv('STORAGE_BACKEND', 'local')})")
    if _poll_stop_event.wait(interval):
        return
    while not _poll_stop_event.is_set():
        try:
            res = _run_storage_fetch()
            if res.get("saved") or res.get("errors") or res.get("warnings"):
                log_info(
                    "STORAGE",
                    f"Poll ingestion result: saved={res.get('saved')} skipped={res.get('skipped')} errors={res.get('errors')}",
                )
        except Exception as exc:
            log_error("STORAGE", f"Background poll error: {exc}")
        if _poll_stop_event.wait(interval):
            break


def get_base_data_and_model(force_reload: bool = False):
    global _cached_bsm, _cached_model, _cached_ev, _cached_raw_bsm_rows, _training_info, _trained_data_version
    with _model_lock:
        with _version_lock:
            target_version = _data_version
            needs_reload = _cached_bsm is None or (_trained_data_version != target_version) or force_reload
        bsm_path = _default_bsm_path()
        if needs_reload:
            try:
                sync_res = sync_master_from_storage()
                if sync_res.get("bsm_synced"):
                    _cached_raw_bsm_rows = None
            except Exception as sync_err:
                log_warn("STORAGE", f"Storage master sync skipped/failed ({sync_err}); using local files if present")
        if not os.path.exists(bsm_path):
            _clear_all_master_memory_caches()
            return None, None
        if needs_reload and os.path.exists(bsm_path):
            log_info("MODEL", f"Loading baseline BSM dataset from {bsm_path}")
            validate_bsm_file(bsm_path)
            raw_bsm = load_bsm(bsm_path)
            _cached_raw_bsm_rows = None
            use_confirmed = is_use_confirmed_races_enabled()
            confirmed_df = load_confirmed_races_as_df() if use_confirmed else pd.DataFrame()

            if not confirmed_df.empty:
                print(f"📈 [BACKEND] Augmenting training set with {len(confirmed_df)} confirmed handicapper runs...")
                _cached_bsm = pd.concat([raw_bsm, confirmed_df], ignore_index=True)
                _cached_bsm["horse"] = _cached_bsm["horse"].astype(str).str.strip()
            else:
                _cached_bsm = raw_bsm.copy()
                _cached_bsm["horse"] = _cached_bsm["horse"].astype(str).str.strip()

            names = set(_cached_bsm["horse"].dropna().astype(str).str.strip())
            _cached_ev = load_all_report_events(names)

            print(
                f"⚡ [BACKEND] Training hybrid RatingModel on {len(_cached_bsm)} runs "
                f"with {len(_cached_ev)} report events (USE_CONFIRMED_RACES={use_confirmed}, v={target_version})..."
            )
            feat = build_features(_cached_bsm, _cached_ev)
            _cached_model = RatingModel(use_text=True).fit(feat[~feat["is_target"]])

            valid_dates = _cached_bsm["d"].dropna()
            min_date = str(valid_dates.min().date()) if not valid_dates.empty else "N/A"
            max_date = str(valid_dates.max().date()) if not valid_dates.empty else "N/A"

            with _version_lock:
                _trained_data_version = target_version

            _training_info = {
                "master_entries": len(_cached_bsm),
                "baseline_bsm_entries": len(raw_bsm),
                "confirmed_entries_incorporated": len(confirmed_df),
                "use_confirmed_races": use_confirmed,
                "report_events_loaded": len(_cached_ev),
                "model_sha256": get_model_file_sha256(),
                "min_date": min_date,
                "max_date": max_date,
                "trained_at": datetime.now().isoformat(),
                "trained_data_version": _trained_data_version,
            }
            log_info(
                "MODEL",
                f"Hybrid RatingModel ready: entries={len(_cached_bsm)} report_events={len(_cached_ev)} "
                f"range={min_date}..{max_date} version={_trained_data_version}",
            )

        return _cached_bsm, _cached_model


@app.on_event("startup")
def startup_event():
    global _poll_thread
    backend = (os.getenv("STORAGE_BACKEND") or "local").strip().lower()
    interval = os.getenv("STORAGE_POLL_INTERVAL_SECONDS", "300")
    log_info("STARTUP", f"HRA Python backend starting (storage_backend={backend}, poll_interval_s={interval})")
    # Ephemeral disk recovery: restore master/ and rebuild staged copies from incoming/* before loading model
    try:
        _run_storage_fetch(trigger_rebuild=False)
    except Exception as exc:
        log_error("STARTUP", f"Startup storage recovery failed: {exc}")
    try:
        get_base_data_and_model()
    except Exception as exc:
        log_error("STARTUP", f"Startup model initialization failed: {exc}")
    if _poll_thread is None or not _poll_thread.is_alive():
        _poll_stop_event.clear()
        _poll_thread = threading.Thread(target=_storage_poll_loop, daemon=True, name="hra-storage-poller")
        _poll_thread.start()


@app.on_event("shutdown")
def shutdown_event():
    _poll_stop_event.set()
    log_info("SHUTDOWN", "HRA Python backend shutting down")


@app.post("/api/upload-master")
async def upload_master(file: UploadFile = File(...)):
    """
    Validates the uploaded file for corruption before applying.
    Saves the uploaded file as the current master in MASTER_DIR.
    Archives previous master to ARCHIVE_DIR with timestamp.
    Reloads and retrains the Python hybrid model.
    """
    os.makedirs(MASTER_DIR, exist_ok=True)
    os.makedirs(ARCHIVE_DIR, exist_ok=True)

    contents = await file.read()
    if not contents or len(contents) == 0:
        raise HTTPException(status_code=400, detail="Corrupted or empty file: uploaded file contains 0 bytes.")

    temp_path = os.path.join(MASTER_DIR, f"temp_upload_{datetime.now().timestamp()}.xlsx")
    try:
        with open(temp_path, "wb") as f:
            f.write(contents)

        validate_bsm_file(temp_path)
        test_df = load_bsm(temp_path)
        if test_df is None or test_df.empty:
            raise ValueError("File contains no valid historical race rows.")
    except Exception as e:
        if os.path.exists(temp_path):
            os.remove(temp_path)
        raise HTTPException(
            status_code=400,
            detail=f"Corruption detected in Master file: {str(e)}. Existing master dataset was preserved."
        )

    archived_filename = None
    if os.path.exists(DEFAULT_BSM_PATH):
        ts = datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
        archived_filename = f"BSM_{ts}.xlsx"
        archived_path = os.path.join(ARCHIVE_DIR, archived_filename)
        shutil.move(DEFAULT_BSM_PATH, archived_path)
        print(f"📦 [BACKEND] Archived previous master to: {archived_path}")

    shutil.move(temp_path, DEFAULT_BSM_PATH)
    print(f"💾 [BACKEND] Promoted new validated master BSM to: {DEFAULT_BSM_PATH} ({len(contents)} bytes)")

    global _history_bsm_cache
    with _history_cache_lock:
        _history_bsm_cache = None

    _bump_data_version()
    bsm, _ = get_base_data_and_model()

    return {
        "success": True,
        "message": "Master history verified, updated and rating model retrained successfully.",
        "master_entries": len(bsm) if bsm is not None else 0,
        "archived_as": archived_filename,
        "training_info": _training_info,
    }


@app.post("/api/upload-report")
async def upload_report(
    report_type: str = Form(...),
    file: UploadFile = File(...),
):
    """
    Stores an uploaded report cumulatively under data/reports/<type>/ as .docx
    (converting PDF, Excel, CSV, text, or .doc first), mines all stored reports,
    and retrains the model.
    """
    src = REPORT_TYPE_MAP.get(report_type.strip().upper(), report_type.strip().lower())
    if src not in REPORT_SOURCES:
        raise HTTPException(status_code=400, detail=f"Unsupported report_type: {report_type}")

    contents = await file.read()
    if not contents:
        raise HTTPException(status_code=400, detail="Uploaded report file is empty.")

    temp_dir = tempfile.mkdtemp()
    try:
        orig_name = os.path.basename(file.filename or "report.docx")
        raw_path = os.path.join(temp_dir, orig_name)
        with open(raw_path, "wb") as f:
            f.write(contents)

        stem = os.path.splitext(orig_name)[0]
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        target_dir = os.path.join(REPORTS_DIR, src)
        os.makedirs(target_dir, exist_ok=True)
        dst_docx_path = os.path.join(target_dir, f"{ts}_{stem}.docx")

        convert_report_to_docx(raw_path, dst_docx_path)

        _bump_data_version()

        return {
            "success": True,
            "report_type": src,
            "stored_file": os.path.basename(dst_docx_path),
            "report_events_loaded": _training_info.get("report_events_loaded", 0),
            "retrain_pending": True,
            "training_info": _training_info,
        }
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Failed to process report: {e}")
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def _bsm_rows_sha256(ws, max_row: int, max_col: int = 22) -> str:
    """Computes an exact SHA-256 digest over cell values, Python types, and number formats for rows 1..max_row."""
    h = hashlib.sha256()
    for r in range(1, max_row + 1):
        for c in range(1, max_col + 1):
            cell = ws.cell(r, c)
            v = cell.value
            nf = cell.number_format or "General"
            if isinstance(v, datetime):
                v_repr = v.isoformat()
            else:
                v_repr = repr(v)
            h.update(f"{r},{c}|{type(v).__name__}|{v_repr}|{nf}\n".encode("utf-8"))
    return h.hexdigest()


def _parse_ddmmyyyy_str(raw_date: Any) -> tuple[datetime, str]:
    txt = str(raw_date or "").strip()
    dt = pd.to_datetime(txt, format="%d/%m/%Y", errors="coerce")
    if pd.isna(dt):
        dt = pd.to_datetime(txt, errors="coerce")
    if pd.isna(dt):
        raise ValueError(f"Invalid race_date for master BSM append: {raw_date!r}")
    py_dt = dt.to_pydatetime()
    return py_dt, py_dt.strftime("%d/%m/%Y")


def _clean_num_cell(val: Any) -> Optional[Any]:
    if val is None or (isinstance(val, float) and np.isnan(val)):
        return None
    if isinstance(val, bool):
        return int(val)
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        return int(round(val)) if abs(val - round(val)) < 1e-9 else val
    txt = str(val).strip()
    if not txt or txt in ("-", "—", "WDR", "*", "*-*"):
        return None
    try:
        f = float(txt)
        if np.isnan(f):
            return None
        return int(round(f)) if abs(f - round(f)) < 1e-9 else f
    except Exception:
        return txt


def _clean_int_cell(val: Any) -> Optional[int]:
    num = _clean_num_cell(val)
    if isinstance(num, (int, float)):
        return int(round(num))
    return None


def _clean_verdict_cell(val: Any) -> Optional[Any]:
    if val is None or (isinstance(val, float) and np.isnan(val)):
        return None
    if isinstance(val, bool):
        return None
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        return int(round(val)) if abs(val - round(val)) < 1e-9 else val
    txt = str(val).strip()
    if not txt or txt in ("-", "—"):
        return None
    if re.fullmatch(r"\d+", txt):
        return int(txt)
    return txt


def _clean_pent_num_cell(val: Any) -> Optional[Any]:
    """Condition 2: penetrometer as number matching numeric columns."""
    if val is None or (isinstance(val, float) and np.isnan(val)):
        return None
    if isinstance(val, (int, float)):
        return int(round(val)) if abs(val - round(val)) < 1e-9 else float(val)
    num = first_number(val)
    if np.isnan(num):
        return None
    return int(round(num)) if abs(num - round(num)) < 1e-9 else float(num)


def _clean_str_cell(val: Any) -> Optional[str]:
    if val is None or (isinstance(val, float) and np.isnan(val)):
        return None
    txt = str(val).strip()
    return txt if txt and txt != "—" else None


def append_confirmed_race_to_bsm(payload: Dict[str, Any]) -> Dict[str, Any]:
    """
    Appends confirmed handicapper race rows to the END of master BSM.xlsx in date order.
    Guarantees:
      - Lock (thread + fcntl.flock)
      - Backup copy before append
      - Dedup on (dd/mm/yyyy date, race_no, HorseName)
      - chgrat blank (None) when final decision == 0; aborts if any decision missing
      - SHA-256 verification that rows 1..orig_max_row are byte-for-byte identical
      - Atomic write via temp file + os.replace, then storage.update("master/BSM.xlsx")
      - Marks model needing rebuild via _bump_data_version() without retraining inside confirm
    """
    raw_entries = payload.get("entries")
    if not isinstance(raw_entries, list) or len(raw_entries) == 0:
        raise ValueError("Confirmed race payload contains no entries.")

    race_dt, race_date_dmy = _parse_ddmmyyyy_str(payload.get("race_date"))
    try:
        race_no = int(payload.get("race_no"))
        if race_no <= 0:
            raise ValueError()
    except Exception:
        raise ValueError(f"Invalid race_no for master BSM append: {payload.get('race_no')!r}")

    venue = _clean_str_cell(payload.get("venue")) or "BNG"
    season = _clean_str_cell(payload.get("season")) or "2026-27"
    category = _clean_str_cell(payload.get("category"))
    distance = _clean_int_cell(payload.get("distance"))
    if not category or not distance:
        raise ValueError("Missing category or distance for master BSM append.")

    # Strict validation: decision must exist for every entry (no silent fallback)
    prepared_entries: List[Tuple[tuple, tuple, List[Any]]] = []
    for entry in raw_entries:
        horse_name = _clean_str_cell(entry.get("horse_name"))
        if not horse_name:
            raise ValueError("Confirmed entry missing horse_name.")

        if "confirmed_change" not in entry or entry.get("confirmed_change") is None:
            raise ValueError(
                f"Missing handicapper final decision (confirmed_change) for '{horse_name}'; aborting master BSM append."
            )
        try:
            chg_f = float(entry["confirmed_change"])
            if np.isnan(chg_f):
                raise ValueError()
            chg_int = int(round(chg_f))
        except Exception:
            raise ValueError(f"Invalid confirmed_change {entry.get('confirmed_change')!r} for '{horse_name}'.")

        # Condition 2: write BLANK cell (None) when final change is 0
        chgrat_cell = None if chg_int == 0 else chg_int

        cardno_val = _clean_int_cell(entry.get("cardno"))
        # currat must come from race extras, never calculated
        currat_raw = entry.get("currat") if entry.get("currat") is not None else entry.get("current_rating")
        currat_val = _clean_int_cell(currat_raw)
        hw_val = _clean_num_cell(entry.get("horse_weight"))
        shoe_val = _clean_str_cell(entry.get("shoes"))
        gate_val = _clean_int_cell(entry.get("gate"))
        wdecl_val = _clean_num_cell(entry.get("weight_declare"))
        jockey_val = _clean_str_cell(entry.get("jockey"))
        wcar_val = _clean_num_cell(entry.get("weight_carried"))
        place_raw = _clean_int_cell(entry.get("placing"))
        place_val = place_raw if (place_raw is not None and place_raw > 0) else None
        timing_val = _clean_str_cell(entry.get("timing"))
        verdict_val = _clean_verdict_cell(entry.get("verdict"))
        trainer_val = _clean_str_cell(entry.get("trainer"))
        pent_val = _clean_pent_num_cell(entry.get("penetrometer"))
        rail_val = _clean_str_cell(entry.get("railing"))

        row_values = [
            venue,           # 1 venue (str)
            race_date_dmy,   # 2 racedate (dd/mm/yyyy str)
            season,          # 3 raceseason (str)
            category,        # 4 racecategory (str)
            race_no,         # 5 raceno (int)
            cardno_val,      # 6 cardno (int | None)
            distance,        # 7 distance (int)
            currat_val,      # 8 currat (int | None from race extras)
            horse_name,      # 9 HorseName (str)
            hw_val,          # 10 horswgt (int/float/str | None)
            shoe_val,        # 11 shoe (str | None)
            gate_val,        # 12 startstall (int | None)
            wdecl_val,       # 13 weighthd (int/float | None)
            jockey_val,      # 14 jockey (str | None)
            wcar_val,        # 15 weightcd (int/float | None)
            place_val,       # 16 placing (int | None)
            timing_val,      # 17 Timing (str | None)
            verdict_val,     # 18 Verdict (int/str | None)
            chgrat_cell,     # 19 chgrat (int | None — BLANK if 0)
            trainer_val,     # 20 trainer (str | None)
            pent_val,        # 21 pent (int/float number | None)
            rail_val,        # 22 Railing Position (str | None)
        ]
        dedup_key = (race_date_dmy, race_no, horse_name.strip().upper())
        sort_key = (race_dt, race_no, cardno_val if cardno_val is not None else 9999, horse_name.upper())
        prepared_entries.append((sort_key, dedup_key, row_values))

    prepared_entries.sort(key=lambda x: x[0])

    data_dir = _data_dir()
    arch_dir = _archive_dir()
    bsm_path = _default_bsm_path()
    os.makedirs(data_dir, exist_ok=True)
    lock_path = os.path.join(data_dir, ".bsm.lock")

    with _bsm_append_lock:
        with open(lock_path, "w") as lock_fh:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
            try:
                if not os.path.isfile(bsm_path):
                    sync_master_from_storage()
                if not os.path.isfile(bsm_path):
                    raise FileNotFoundError(f"Master BSM file not found at {bsm_path}")

                # Back up master before modifying
                backup_dir = os.path.join(arch_dir, "backups")
                os.makedirs(backup_dir, exist_ok=True)
                backup_path = os.path.join(
                    backup_dir,
                    f"BSM_{datetime.now().strftime('%Y%m%d_%H%M%S_%f')}.xlsx",
                )
                shutil.copy2(bsm_path, backup_path)

                # Snapshot pre-write SHA-256 of existing rows to guarantee append-only safety
                wb = openpyxl.load_workbook(bsm_path, data_only=False)
                ws = wb.worksheets[0]
                orig_max_row = ws.max_row
                if ws.max_column != len(STANDARD_BSM_COLUMNS):
                    wb.close()
                    raise ValueError(
                        f"Master BSM expected {len(STANDARD_BSM_COLUMNS)} columns, found {ws.max_column}"
                    )

                pre_digest = _bsm_rows_sha256(ws, orig_max_row, len(STANDARD_BSM_COLUMNS))

                existing_keys = set()
                for r in range(2, orig_max_row + 1):
                    rv_date = ws.cell(r, 2).value
                    r_dt = pd.to_datetime(rv_date, format="%d/%m/%Y", errors="coerce")
                    if pd.isna(r_dt):
                        r_dt = pd.to_datetime(rv_date, errors="coerce")
                    d_str = r_dt.strftime("%d/%m/%Y") if pd.notna(r_dt) else str(rv_date or "").strip()
                    rv_no = _clean_int_cell(ws.cell(r, 5).value)
                    rv_horse = str(ws.cell(r, 9).value or "").strip().upper()
                    if d_str and rv_no is not None and rv_horse:
                        existing_keys.add((d_str, rv_no, rv_horse))

                # Clone font from last existing row (Calibri 11pt)
                tmpl_font = ws.cell(orig_max_row, 1).font if orig_max_row >= 2 else None
                base_font = (
                    Font(name=tmpl_font.name or "Calibri", size=tmpl_font.size or 11)
                    if tmpl_font is not None
                    else Font(name="Calibri", size=11)
                )
                left_align = Alignment(horizontal="left")

                appended_rows = 0
                skipped_rows = 0
                seen_batch = set()
                next_row_idx = orig_max_row + 1

                for _, dedup_key, row_values in prepared_entries:
                    if dedup_key in existing_keys or dedup_key in seen_batch:
                        skipped_rows += 1
                        continue
                    seen_batch.add(dedup_key)

                    for c_idx, val in enumerate(row_values, start=1):
                        cell = ws.cell(row=next_row_idx, column=c_idx, value=val)
                        cell.font = Font(name=base_font.name, size=base_font.size)
                        cell.number_format = "General"
                        if val is not None:
                            cell.alignment = Alignment(horizontal=left_align.horizontal)
                    next_row_idx += 1
                    appended_rows += 1

                if appended_rows == 0:
                    wb.close()
                    gc.collect()
                    return {
                        "appended_rows": 0,
                        "skipped_rows": skipped_rows,
                        "orig_max_row": orig_max_row,
                        "new_max_row": orig_max_row,
                        "digest_verified": True,
                        "pre_digest": pre_digest,
                        "post_digest": pre_digest,
                        "backup_path": backup_path,
                    }

                # Re-open saved temp file and verify earlier rows 1..orig_max_row remained byte-identical
                tmp_bsm = os.path.join(data_dir, f".BSM_{uuid.uuid4().hex}.xlsx")
                try:
                    wb.save(tmp_bsm)
                finally:
                    wb.close()
                    gc.collect()

                verify_wb = openpyxl.load_workbook(tmp_bsm, data_only=False)
                try:
                    verify_ws = verify_wb.worksheets[0]
                    post_digest = _bsm_rows_sha256(verify_ws, orig_max_row, len(STANDARD_BSM_COLUMNS))
                    new_max_row = verify_ws.max_row
                finally:
                    verify_wb.close()
                    gc.collect()

                if post_digest != pre_digest or new_max_row != orig_max_row + appended_rows:
                    if os.path.exists(tmp_bsm):
                        os.remove(tmp_bsm)
                    raise RuntimeError(
                        "Master BSM verification aborted: earlier rows digest mismatch or unexpected row count."
                    )

                # Upload verified temp file to storage first; replace local master only if upload succeeds
                try:
                    st = get_storage()
                    remote_master = st.find_file(FOLDER_MASTER, "BSM.xlsx")
                    if remote_master is not None:
                        st.update(f"{FOLDER_MASTER}/BSM.xlsx", tmp_bsm, file_id=remote_master.id)
                    elif st.backend_name != "gdrive":
                        st.update(f"{FOLDER_MASTER}/BSM.xlsx", tmp_bsm)
                    else:
                        raise FileNotFoundError(
                            "Cannot update master/BSM.xlsx on Google Drive: target file does not exist."
                        )
                except Exception as sync_err:
                    if os.path.exists(tmp_bsm):
                        os.remove(tmp_bsm)
                    raise RuntimeError(f"Failed to upload master/BSM.xlsx to storage: {sync_err}") from sync_err

                os.replace(tmp_bsm, bsm_path)

                global _cached_raw_bsm_rows, _history_bsm_cache
                with _history_cache_lock:
                    _history_bsm_cache = None
                _cached_raw_bsm_rows = None
                _bump_data_version()

                return {
                    "appended_rows": appended_rows,
                    "skipped_rows": skipped_rows,
                    "orig_max_row": orig_max_row,
                    "new_max_row": new_max_row,
                    "digest_verified": True,
                    "pre_digest": pre_digest,
                    "post_digest": post_digest,
                    "backup_path": backup_path,
                }
            finally:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


class AppendDayReportsPayload(BaseModel):
    race_date: Optional[str] = None
    race_dates: Optional[List[str]] = None


@app.post("/api/append-day-reports")
def append_day_reports(payload: AppendDayReportsPayload):
    """
    Appends every PRESENT (staged) report type for the given race date(s) to
    master/<type>.docx before rating runs. Missing types get no line here.
    """
    dates: List[str] = []
    if payload.race_dates:
        dates.extend(str(d).strip() for d in payload.race_dates if str(d).strip())
    if payload.race_date and str(payload.race_date).strip():
        dates.append(str(payload.race_date).strip())
    unique_dates = list(dict.fromkeys(dates))
    if not unique_dates:
        return {"success": True, "race_dates": [], "modified": False, "warnings": [], "results": []}

    try:
        try:
            _run_storage_fetch(trigger_rebuild=False)
        except Exception as fetch_exc:
            log_warn("REPORTS", f"Pre-append storage fetch warning: {fetch_exc}")
        all_results = []
        all_warnings: List[str] = []
        modified_any = False
        for rd in sorted(unique_dates):
            res = append_day_reports_to_master(
                rd,
                on_reports_updated=_on_storage_reports_updated,
            )
            if res.get("modified"):
                modified_any = True
            all_warnings.extend(res.get("warnings") or [])
            all_results.append(res)
        return {
            "success": True,
            "race_dates": sorted(unique_dates),
            "modified": modified_any,
            "warnings": list(dict.fromkeys(all_warnings)),
            "results": all_results,
        }
    except ValueError as ve:
        log_error("REPORTS", f"Pre-rating report append invalid input: {ve}")
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as exc:
        log_error("REPORTS", f"Pre-rating report append failed: {exc}")
        raise HTTPException(status_code=500, detail=f"Master report pre-rating append failed: {exc}")


class FinalizeDayReportsPayload(BaseModel):
    race_date: str


@app.post("/api/finalize-day-reports")
def finalize_day_reports(payload: FinalizeDayReportsPayload):
    """
    Appends all 4 report types for a fully confirmed race day to master/<type>.docx
    (or appends date + 'No report uploaded on this date' if absent). Marks model needing rebuild.
    """
    try:
        # Ensure any newly uploaded incoming/reports/* files are staged before finalizing
        try:
            _run_storage_fetch(trigger_rebuild=False)
        except Exception as fetch_exc:
            log_warn("REPORTS", f"Pre-finalize storage fetch warning: {fetch_exc}")
        return finalize_day_reports_in_master(
            payload.race_date,
            on_reports_updated=_on_storage_reports_updated,
        )
    except ValueError as ve:
        log_error("REPORTS", f"Finalize day reports invalid input: {ve}")
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as exc:
        log_error("REPORTS", f"Finalize day reports failed: {exc}")
        raise HTTPException(status_code=500, detail=f"Master report append failed: {exc}")


@app.post("/api/sync-confirmed-race")
def sync_confirmed_race(payload: Dict[str, Any]):
    """
    Appends confirmed handicapper race rows directly to Master BSM.xlsx under lock,
    marks the model as needing a rebuild via _data_version, and NEVER retrains inside confirm.
    """
    venue = payload.get("venue", "BNG")
    r_no = payload.get("race_no")
    try:
        append_res = append_confirmed_race_to_bsm(payload)
    except ValueError as ve:
        log_error("BSM", f"Confirm sync rejected for {venue} Race #{r_no}: {ve}")
        raise HTTPException(status_code=400, detail=str(ve))
    except FileNotFoundError as fe:
        log_error("BSM", f"Confirm sync missing Master BSM for {venue} Race #{r_no}: {fe}")
        raise HTTPException(status_code=404, detail=str(fe))
    except Exception as exc:
        log_error("BSM", f"Confirm sync failed for {venue} Race #{r_no}: {exc}")
        raise HTTPException(status_code=500, detail=f"Master BSM append failed: {exc}")

    log_info(
        "BSM",
        f"Confirmed race synced: venue={venue} race_no={r_no} date={payload.get('race_date')} "
        f"appended={append_res['appended_rows']} skipped={append_res['skipped_rows']}",
    )
    with _version_lock:
        needs_rebuild = _data_version != _trained_data_version

    return {
        "success": True,
        "message": (
            f"Appended {append_res['appended_rows']} row(s) for {venue} Race #{r_no} to Master BSM "
            f"(skipped {append_res['skipped_rows']} existing)."
        ),
        **append_res,
        "needs_rebuild": needs_rebuild,
        "use_confirmed_races": is_use_confirmed_races_enabled(),
    }


def _build_raw_bsm_mis_rows() -> List[Dict[str, Any]]:
    """Reads all 22 columns of DEFAULT_BSM_PATH by position onto STANDARD_BSM_COLUMNS and caches MIS rows in memory."""
    global _cached_raw_bsm_rows
    _sync_master_and_invalidate_if_changed(bsm_only=True)
    bsm_path = _default_bsm_path()
    if not os.path.exists(bsm_path):
        _clear_all_master_memory_caches()
        return []
    if _cached_raw_bsm_rows is not None:
        return _cached_raw_bsm_rows

    df = read_bsm_standard_df(bsm_path)
    if df.empty:
        _cached_raw_bsm_rows = []
        return _cached_raw_bsm_rows

    def s(val, default="—"):
        if val is None or (isinstance(val, float) and np.isnan(val)):
            return default
        txt = str(val).strip()
        return txt if txt else default

    def to_num(val):
        if val is None or (isinstance(val, float) and np.isnan(val)):
            return None
        try:
            f = float(val)
            return None if np.isnan(f) else f
        except Exception:
            return None

    # Standard column names from columns.py (mapped by position first in read_bsm_standard_df)
    (
        c_venue, c_date, c_season, c_cat, c_rno, c_card, c_dist, c_currat,
        c_horse, c_hw, c_shoe, c_gate, c_wdecl, c_jockey, c_wcar, c_place,
        c_timing, c_verdict, c_chg, c_trainer, c_pent, c_rail,
    ) = STANDARD_BSM_COLUMNS

    rows = []
    for idx, row in df.iterrows():
        raw_date = row.get(c_date)
        dt = pd.to_datetime(raw_date, format="%d/%m/%Y", errors="coerce")
        if pd.isna(dt):
            dt = pd.to_datetime(raw_date, errors="coerce")
        iso_date = dt.strftime("%Y-%m-%d") if pd.notna(dt) else "—"
        fmt_date = dt.strftime("%d %b %Y") if pd.notna(dt) else s(raw_date)

        cat = s(row.get(c_cat))
        is_terms = bool(re.search(r"TERMS|MAIDEN|CLASSIC|SWEEPSTAKES|DERBY|OAKS|GUINEAS|CUP|TROPHY|MILLION|PLATE|STAKES|2YO|3YO|4YO|3Y&O|4Y&O", cat, re.I))
        r_type = "TERMS" if is_terms else "HANDICAP"

        cur_rat_num = to_num(row.get(c_currat))
        cur_rat_val = None if cur_rat_num is None else int(cur_rat_num)
        chg_num = to_num(row.get(c_chg))
        chg_val = None if (chg_num is None or chg_num < -100) else int(chg_num)
        final_rat_val = (cur_rat_val + chg_val) if (cur_rat_val is not None and chg_val is not None) else cur_rat_val

        dist_num = to_num(row.get(c_dist))
        hw_num = to_num(row.get(c_hw))
        wd_num = to_num(row.get(c_wdecl))
        wc_num = to_num(row.get(c_wcar))
        sg_num = to_num(row.get(c_gate))
        pl_num = to_num(row.get(c_place))
        card_num = to_num(row.get(c_card))
        rno_num = to_num(row.get(c_rno))
        pent_num = to_num(row.get(c_pent))

        rows.append({
            "id": f"bsm_{idx}",
            "isMaster": True,
            "venue": s(row.get(c_venue)),
            "raceDate": iso_date,
            "raceDateFormatted": fmt_date,
            "raceSeason": s(row.get(c_season)),
            "raceType": r_type,
            "raceCategory": cat,
            "raceNo": int(rno_num) if rno_num is not None else s(row.get(c_rno)),
            "cardNo": int(card_num) if card_num is not None else s(row.get(c_card)),
            "distance": f"{int(dist_num)} m" if dist_num is not None else s(row.get(c_dist)),
            "currentRating": cur_rat_val if cur_rat_val is not None else "—",
            "horseName": s(row.get(c_horse)),
            "horseWeight": f"{hw_num} kg" if hw_num is not None else s(row.get(c_hw)),
            "shoes": s(row.get(c_shoe)),
            "startGate": int(sg_num) if sg_num is not None else s(row.get(c_gate)),
            "weightDeclare": f"{wd_num} kg" if wd_num is not None else s(row.get(c_wdecl)),
            "jockey": s(row.get(c_jockey)),
            "weightCarried": f"{wc_num} kg" if wc_num is not None else s(row.get(c_wcar)),
            "placing": int(pl_num) if pl_num is not None else s(row.get(c_place)),
            "timing": s(row.get(c_timing)),
            "verdict": s(row.get(c_verdict)),
            "trainer": s(row.get(c_trainer)),
            "penetrometer": pent_num if pent_num is not None else s(row.get(c_pent)),
            "railing": s(row.get(c_rail)),
            "starterReport": "—",
            "veterinaryReport": "—",
            "incidentReport": "—",
            "stipeReport": "—",
            "status": "RATED",
            "override": "No",
            "finalChange": ("+" + str(chg_val) if chg_val > 0 else str(chg_val)) if chg_val is not None else "—",
            "reasonExplanation": "Master BSM Historical Record",
            "finalRating": final_rat_val if final_rat_val is not None else "—",
            "recommendedRating": final_rat_val if final_rat_val is not None else "—",
            "overridden": False,
        })

    _cached_raw_bsm_rows = rows
    return _cached_raw_bsm_rows


@app.get("/api/master-records")
def get_master_records():
    """Returns all BSM.xlsx master records mapped to the MIS columns."""
    rows = _build_raw_bsm_mis_rows()
    with _version_lock:
        dv = _data_version
    return {
        "success": True,
        "data_version": dv,
        "totalCount": len(rows),
        "rows": rows,
    }


class StorageAckItem(BaseModel):
    sha256: str
    status: str = "PROCESSED"


class StorageAckPayload(BaseModel):
    hashes: List[str] = []
    acks: List[StorageAckItem] = []


@app.get("/api/storage/status")
def storage_status():
    """Returns read-only storage backend configuration, folder counts, master sync state, and recent poll status."""
    return {
        "success": True,
        **get_storage_status_snapshot(),
    }


@app.post("/api/storage/fetch-now")
def storage_fetch_now(check_current_race: bool = False):
    """Runs immediate storage ingestion scan (or fast incoming/current_race check when requested)."""
    try:
        if check_current_race and not get_pending_db_sync() and os.path.exists(_default_bsm_path()):
            st = get_storage()
            incoming_races = st.list(FOLDER_INCOMING_RACE)
            if not incoming_races:
                return {
                    "success": True,
                    "saved": 0,
                    "skipped": 0,
                    "errors": 0,
                    "current_race_files": 0,
                    "master_changed": False,
                    "reports_changed": False,
                    "fast_check": True,
                }
        result = _run_storage_fetch()
        status = get_storage_status_snapshot()
        return {
            **result,
            "status": status,
        }
    except Exception as exc:
        log_error("STORAGE", f"/api/storage/fetch-now failed: {exc}")
        raise HTTPException(status_code=500, detail=str(exc))


@app.get("/api/storage/pending-sync")
def storage_pending_sync():
    """Returns ingested files awaiting Postgres database synchronization."""
    items = []
    for rec in get_pending_db_sync():
        out = {k: v for k, v in rec.items() if k != "storage_item"}
        sp = rec.get("stagedPath")
        if rec.get("fileType") == "RACE" and sp and os.path.isfile(sp):
            with open(sp, "rb") as rf:
                out["contentBase64"] = base64.b64encode(rf.read()).decode("ascii")
        items.append(out)
    return {"success": True, "items": items}


@app.post("/api/storage/ack-sync")
def storage_ack_sync(payload: StorageAckPayload):
    """Marks pending Postgres sync hashes as acknowledged and moves confirmed RACE files to processed/."""
    ack_dicts = [a.model_dump() for a in payload.acks]
    removed = ack_pending_db_sync(hashes=payload.hashes, acks=ack_dicts)
    return {"success": True, "acknowledged": removed}


@app.get("/api/model-info")
def get_model_info():
    """Read-only metadata about the active training set and stored report files (never triggers rebuild)."""
    is_loaded = _cached_bsm is not None and not _cached_bsm.empty
    master_entries = len(_cached_bsm) if is_loaded else 0
    bsm_path = _default_bsm_path()
    if not is_loaded and os.path.exists(bsm_path):
        lookup = get_horse_run_dates_lookup()
        master_entries = sum(len(v) for v in lookup.values())
        is_loaded = master_entries > 0
    loaded_sources = get_loaded_report_sources()
    with _version_lock:
        dv = _data_version
        tv = _trained_data_version
    with _accuracy_lock:
        latest_acc = _accuracy_cache.get((tv, "2026-05-01"))
        if latest_acc is None:
            for (v, _sp), val in _accuracy_cache.items():
                if v == tv:
                    latest_acc = val
                    break
    return {
        "success": True,
        "master_data_loaded": is_loaded,
        "master_entries": master_entries,
        "model_sha256": _training_info.get("model_sha256") or get_model_file_sha256(),
        "report_events_loaded": _training_info.get("report_events_loaded", 0),
        "loaded_report_sources": loaded_sources,
        "use_confirmed_races": _training_info.get("use_confirmed_races", is_use_confirmed_races_enabled()),
        "data_version": dv,
        "trained_data_version": tv,
        "needs_rebuild": dv != tv,
        "training_info": _training_info,
        "latest_accuracy": latest_acc,
        "measured_at": latest_acc.get("measured_at") if latest_acc else None,
    }


class MeetingEntrantPayload(BaseModel):
    entry_id: Optional[int] = None
    race_id: Optional[int] = None
    racedate: str
    season: Optional[str] = "2026-27"
    category: str
    raceno: int
    distance: int
    currat: Optional[float] = None
    horse_name: str
    horse_weight: Optional[Any] = None
    shoes: Optional[str] = "A"
    gate: Optional[int] = None
    jockey: Optional[str] = "Unknown"
    placing: Optional[int] = None
    timing: Optional[str] = None
    verdict: Optional[Any] = None
    trainer: Optional[str] = "Unknown"
    penetrometer: Optional[Any] = None
    railing: Optional[Any] = None


class MeetingPayload(BaseModel):
    entries: List[MeetingEntrantPayload]


class HorseHistoryEntry(BaseModel):
    horse_name: str
    racedate: Optional[str] = None


class HorseHistoryRequest(BaseModel):
    entries: List[HorseHistoryEntry] = []


@app.post("/api/horse-history-summary")
def get_horse_history_summary(payload: HorseHistoryRequest):
    """
    Read-only endpoint returning career_runs, last_run_date, and layoff_days
    from the lightweight BSM run-date lookup cache (never triggers model training).
    """
    lookup = get_horse_run_dates_lookup()
    summaries = {}
    for item in payload.entries:
        raw_name = str(item.horse_name or "").strip()
        if not raw_name:
            continue
        h_key = raw_name.upper()
        run_dates = lookup.get(h_key, [])
        race_dt = pd.to_datetime(item.racedate, errors="coerce") if item.racedate else pd.NaT
        if pd.notna(race_dt):
            race_norm = pd.Timestamp(race_dt).normalize()
            prior = [d for d in run_dates if d < race_norm]
            layoff_days = int((race_norm - prior[-1]).days) if prior else None
        else:
            prior = run_dates
            layoff_days = None

        summaries[h_key] = {
            "horse_name": raw_name,
            "career_runs": len(prior),
            "last_run_date": str(prior[-1].date()) if prior else None,
            "layoff_days": layoff_days,
        }

    return {"success": True, "summaries": summaries}


class ReportEvidenceRequest(BaseModel):
    horses: List[str] = []
    race_dates: List[str] = []


@app.post("/api/report-evidence")
def get_report_evidence(payload: ReportEvidenceRequest):
    """
    Returns mined report evidence rows matching the client's 'Report Evidence' sheet:
    ['Horse', 'Report date', 'Source', 'Flag', 'Remark (truncated)'], sorted by horse, date.
    Also reports per-date availability across master and current staged reports.
    Read-only: never triggers model rebuild/retraining.
    """
    req_names = {str(h).strip() for h in payload.horses if str(h).strip()}
    ev = load_all_report_events(req_names) if req_names else pd.DataFrame()

    rows = []
    if ev is not None and not ev.empty:
        filtered = ev[ev["horse"].isin(req_names)] if req_names else ev
        for _, e in filtered.sort_values(["horse", "date"]).iterrows():
            rows.append({
                "horse": e["horse"],
                "report_date": str(e["date"].date()),
                "source": e["source"],
                "flag": e["flag"],
                "remark": e["text"],
            })

    date_reports = get_date_report_availability(payload.race_dates)
    return {"success": True, "evidence": rows, "date_reports": date_reports}


@app.get("/health")
def health():
    bsm, model = get_base_data_and_model()
    is_loaded = bsm is not None and not bsm.empty and model is not None
    return {
        "status": "ok",
        "service": "BTC Rating Backend",
        "master_data_loaded": is_loaded,
        "master_entries": len(bsm) if is_loaded else 0,
    }


def _parse_validate_output(stdout_text: str) -> Dict[str, Any]:
    """Parses chronological hold-out summary printed by btc_rating_model.validate()."""
    train_count = 0
    test_count = 0
    benchmarks: List[Dict[str, Any]] = []
    header_m = re.search(
        r"Hold-out:\s*train\s*<\s*\S+\s*\((\d+)\s*rows\)\s*\|\s*test\s*>=\s*\S+\s*\((\d+)\s*rows\)",
        stdout_text,
    )
    if header_m:
        train_count = int(header_m.group(1))
        test_count = int(header_m.group(2))

    row_rx = re.compile(r"^(.+?)\s{2,}([\d.]+|nan)\s+([\d.]+|nan)%\s+([\d.]+|nan)%\s*$", re.I)
    for line in stdout_text.splitlines():
        m = row_rx.match(line.rstrip())
        if not m:
            continue
        benchmarks.append({
            "model": m.group(1).strip(),
            "mae": None if m.group(2).lower() == "nan" else float(m.group(2)),
            "exact_pct": None if m.group(3).lower() == "nan" else float(m.group(3)),
            "within2_pct": None if m.group(4).lower() == "nan" else float(m.group(4)),
        })
    return {
        "train_count": train_count,
        "test_count": test_count,
        "benchmarks": benchmarks,
    }


def _compute_and_cache_accuracy(
    bsm: pd.DataFrame,
    ev: pd.DataFrame,
    model_version: int,
    split: str = "2026-05-01",
) -> Dict[str, Any]:
    """
    Runs btc_rating_model.validate() once per rebuilt model version and caches the result
    with a measured_at timestamp.
    """
    feat = build_features(bsm, ev)
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        btc_validate(feat, split=split)
    parsed = _parse_validate_output(buf.getvalue())

    tr = feat[(~feat["is_target"]) & (feat["d"] < split)]
    te = feat[(~feat["is_target"]) & (feat["d"] >= split) & feat["runner"] & feat["y"].notna() & (feat["rat"] > 0)]

    hybrid_bench = next(
        (b for b in parsed["benchmarks"] if b["model"].startswith("Hybrid: rule")),
        None,
    )
    blind_bench = next(
        (b for b in parsed["benchmarks"] if "same-day reports unavailable" in b["model"].lower()),
        None,
    )

    within1_pct = 0.0
    mae = hybrid_bench["mae"] if hybrid_bench and hybrid_bench["mae"] is not None else 0.0
    exact_pct = hybrid_bench["exact_pct"] if hybrid_bench and hybrid_bench["exact_pct"] is not None else 0.0
    within2_pct = hybrid_bench["within2_pct"] if hybrid_bench and hybrid_bench["within2_pct"] is not None else 0.0

    if len(te) > 0 and len(tr[tr["runner"]]) > 0:
        m = RatingModel(use_text=True).fit(tr[tr["runner"]])
        pred = m.predict(te)["rec"]
        err = pred.values - te["y"].values
        within1_pct = round(float(np.mean(np.abs(err) <= 1) * 100), 1)
        if hybrid_bench is None:
            mae = round(float(np.abs(err).mean()), 2)
            exact_pct = round(float(np.mean(err == 0) * 100), 1)
            within2_pct = round(float(np.mean(np.abs(err) <= 2) * 100), 1)

    train_count = parsed["train_count"] or len(tr)
    test_count = parsed["test_count"] or len(te)

    entry = {
        "success": True,
        "train_count": int(train_count),
        "test_count": int(test_count),
        "split_date": split,
        "mae": mae,
        "exact_pct": exact_pct,
        "within1_pct": within1_pct,
        "within2_pct": within2_pct,
        "benchmarks": parsed["benchmarks"],
        "same_day_unavailable": blind_bench,
        "model_version": int(model_version),
        "measured_at": datetime.now().isoformat(),
    }

    stale_keys = [k for k in list(_accuracy_cache.keys()) if k[0] != model_version]
    for k in stale_keys:
        _accuracy_cache.pop(k, None)
    _accuracy_cache[(model_version, split)] = entry
    return entry


@app.get("/api/accuracy")
def get_model_accuracy(split: str = "2026-05-01"):
    """
    Returns chronological hold-out validation metrics computed via btc_rating_model.validate()
    and cached once per model rebuild with a measured_at timestamp.
    """
    bsm, _ = get_base_data_and_model()
    if bsm is None:
        raise HTTPException(status_code=500, detail="Master history dataset is not loaded.")

    with _version_lock:
        dv = _data_version
        tv = _trained_data_version

    cache_key = (tv, split)
    with _accuracy_lock:
        cached = _accuracy_cache.get(cache_key)
        if cached is not None:
            return {
                **cached,
                "cached": True,
                "needs_rebuild": dv != tv,
            }

        try:
            names = set(bsm["horse"].dropna().astype(str).str.strip())
            ev = _cached_ev if _cached_ev is not None else load_all_report_events(names)
            fresh = _compute_and_cache_accuracy(bsm, ev, tv, split=split)
            return {
                **fresh,
                "cached": False,
                "needs_rebuild": dv != tv,
            }
        except Exception as exc:
            log_error("ACCURACY", f"Hold-out validation failed: {exc}")
            raise HTTPException(status_code=500, detail=str(exc))


def _rate_bwm_with_before_day_safeguard(
    bsm_all: pd.DataFrame,
    bwm_df: pd.DataFrame,
    ev: pd.DataFrame,
) -> pd.DataFrame:
    """
    SAFEGUARD (Condition 1): For each distinct target race day, trains RatingModel ONLY on
    master rows dated strictly BEFORE that race day (d < target_day), without modifying
    btc_rating_model.py, so remaining races of a day never learn from that day's already confirmed races.
    """
    valid_days = sorted(bwm_df["d"].dropna().dt.normalize().unique())
    if not valid_days:
        all_rows = pd.concat([bsm_all, bwm_df], ignore_index=True)
        all_rows["horse"] = all_rows["horse"].astype(str).str.strip()
        feat = build_features(all_rows, ev)
        m = RatingModel(use_text=True).fit(feat[~feat["is_target"]])
        tgt = feat[feat["is_target"]].copy()
        tgt = m.predict(tgt)
        tgt["text_eff"] = m.text_effect(tgt)
        tgt["rule_base"] = m.rule.base(tgt)
        return tgt.sort_values("src_row")

    rated_parts = []
    for target_day in valid_days:
        bsm_prior = bsm_all[bsm_all["d"].dt.normalize() < target_day].copy()
        bwm_day = bwm_df[bwm_df["d"].dt.normalize() == target_day].copy()
        all_rows = pd.concat([bsm_prior, bwm_day], ignore_index=True)
        all_rows["horse"] = all_rows["horse"].astype(str).str.strip()
        feat = build_features(all_rows, ev)
        m = RatingModel(use_text=True).fit(feat[~feat["is_target"]])
        tgt_day = feat[feat["is_target"]].copy()
        tgt_day = m.predict(tgt_day)
        tgt_day["text_eff"] = m.text_effect(tgt_day)
        tgt_day["rule_base"] = m.rule.base(tgt_day)
        rated_parts.append(tgt_day)

    return pd.concat(rated_parts, ignore_index=True).sort_values("src_row")


@app.post("/api/predict-meeting")
def predict_meeting(payload: MeetingPayload):
    """
    Rates an entire meeting by building the DataFrame identically to client's load_bwm()
    and training strictly on master rows dated BEFORE each target race day.
    """
    t0 = time.monotonic()
    bsm, model = get_base_data_and_model()
    if bsm is None or model is None:
        log_error("RATING", "endpoint=/api/predict-meeting failed: Historical BSM master dataset is not loaded")
        raise HTTPException(
            status_code=500,
            detail="Historical BSM master dataset is not loaded.",
        )

    try:
        bwm = pd.DataFrame({
            "d": pd.to_datetime([e.racedate for e in payload.entries], errors="coerce"),
            "season": [e.season for e in payload.entries],
            "cat": [e.category for e in payload.entries],
            "raceno": [e.raceno for e in payload.entries],
            "dist": [e.distance for e in payload.entries],
            "rating": [e.currat for e in payload.entries],
            "horse": [str(e.horse_name).strip() for e in payload.entries],
            "hw": [e.horse_weight for e in payload.entries],
            "shoe": [e.shoes for e in payload.entries],
            "gate": [e.gate for e in payload.entries],
            "jockey": [e.jockey for e in payload.entries],
            "place": [e.placing for e in payload.entries],
            "timing": [e.timing for e in payload.entries],
            "verdict": [e.verdict for e in payload.entries],
            "chg": np.nan,
            "trainer": [e.trainer for e in payload.entries],
            "pent": [e.penetrometer for e in payload.entries],
            "rail": [e.railing for e in payload.entries],
            "is_target": True,
        })
        bwm["src_row"] = np.arange(len(bwm))

        names = set(bsm["horse"].dropna().astype(str).str.strip()) | set(bwm["horse"].str.strip())
        ev = load_all_report_events(names)

        tgt = _rate_bwm_with_before_day_safeguard(bsm, bwm, ev)

        ev_by_h = {h: g for h, g in ev.groupby("horse")} if len(ev) else {}

        results = []
        for _, r in tgt.iterrows():
            src_idx = int(r["src_row"])
            orig_entry = payload.entries[src_idx]
            eh = ev_by_h.get(r["horse"])
            if eh is not None:
                eh = eh[(eh["date"] < r["d"]) & (eh["date"] >= r["d"] - pd.Timedelta(days=365))]

            j = justify(r, eh, r["text_eff"], r["rule_base"])
            rec_chg = 0 if not r["runner"] else int(r["rec"])
            cur_rat = None if pd.isna(r["rating"]) else int(r["rating"])
            new_rat = cur_rat if not r["runner"] else (None if cur_rat is None else int(max(0, cur_rat + rec_chg)))

            results.append({
                "entry_id": orig_entry.entry_id,
                "race_id": orig_entry.race_id,
                "horse_name": r["horse"],
                "race_date": str(r["d"].date()) if pd.notna(r["d"]) else None,
                "raceno": int(r["raceno"]) if pd.notna(r["raceno"]) else None,
                "placing": int(r["place"]) if pd.notna(r["place"]) else None,
                "current_rating": cur_rat,
                "recommended_change": rec_chg,
                "recommended_rating": new_rat,
                "justification": j,
                "status": "RATED" if r["runner"] else "UNCHANGED",
            })

        race_dates = sorted({str(e.racedate)[:10] for e in payload.entries if e.racedate})
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        log_info(
            "RATING",
            f"endpoint=/api/predict-meeting dates={','.join(race_dates)} horses={len(results)} "
            f"report_events={len(ev)} elapsed_ms={elapsed_ms}",
        )
        return {
            "success": True,
            "total_horses": len(results),
            "report_events_loaded": len(ev),
            "ratings": results,
        }

    except Exception as exc:
        log_error("RATING", f"endpoint=/api/predict-meeting failed: {exc}")
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/rate")
async def rate_meeting(
    race_file: UploadFile = File(...),
    history_file: Optional[UploadFile] = File(None),
    stipe_file: Optional[UploadFile] = File(None),
    vet_file: Optional[UploadFile] = File(None),
    starter_file: Optional[UploadFile] = File(None),
    incidence_file: Optional[UploadFile] = File(None),
):
    """
    Rates an uploaded Current Race meeting (e.g. BWM.xlsx) using the exact
    BTC hybrid model, incorporating any uploaded Stipe, Vet, Starter, and
    Incidence reports.
    """
    t0 = time.monotonic()
    temp_dir = tempfile.mkdtemp()
    try:
        bwm_path = os.path.join(temp_dir, race_file.filename)
        with open(bwm_path, "wb") as f:
            f.write(await race_file.read())

        report_paths = {"stewards": None, "vet": None, "starter": None, "incident": None}

        if stipe_file and stipe_file.filename:
            raw_p = os.path.join(temp_dir, stipe_file.filename)
            with open(raw_p, "wb") as f:
                f.write(await stipe_file.read())
            docx_p = os.path.join(temp_dir, "stewards.docx")
            convert_report_to_docx(raw_p, docx_p)
            report_paths["stewards"] = docx_p

        if vet_file and vet_file.filename:
            raw_p = os.path.join(temp_dir, vet_file.filename)
            with open(raw_p, "wb") as f:
                f.write(await vet_file.read())
            docx_p = os.path.join(temp_dir, "vet.docx")
            convert_report_to_docx(raw_p, docx_p)
            report_paths["vet"] = docx_p

        if starter_file and starter_file.filename:
            raw_p = os.path.join(temp_dir, starter_file.filename)
            with open(raw_p, "wb") as f:
                f.write(await starter_file.read())
            docx_p = os.path.join(temp_dir, "starter.docx")
            convert_report_to_docx(raw_p, docx_p)
            report_paths["starter"] = docx_p

        if incidence_file and incidence_file.filename:
            raw_p = os.path.join(temp_dir, incidence_file.filename)
            with open(raw_p, "wb") as f:
                f.write(await incidence_file.read())
            docx_p = os.path.join(temp_dir, "incidence.docx")
            convert_report_to_docx(raw_p, docx_p)
            report_paths["incident"] = docx_p

        validate_bwm_file(bwm_path)
        bwm = load_bwm(bwm_path)

        if history_file is not None and history_file.filename:
            bsm_path = os.path.join(temp_dir, history_file.filename)
            with open(bsm_path, "wb") as f:
                f.write(await history_file.read())
            validate_bsm_file(bsm_path)
            bsm = load_bsm(bsm_path)
            names = set(bsm["horse"].dropna().str.strip()) | set(bwm["horse"].str.strip())
            ev = mine_reports(report_paths, names)
        elif os.path.exists(_default_bsm_path()):
            bsm, _ = get_base_data_and_model()
            names = set(bsm["horse"].dropna().str.strip()) | set(bwm["horse"].str.strip())
            if any(report_paths.values()):
                ev = mine_reports(report_paths, names)
            else:
                ev = load_all_report_events(names)
        else:
            raise HTTPException(
                status_code=400,
                detail="Master history file (BSM.xlsx) not provided and default not found.",
            )

        tgt = _rate_bwm_with_before_day_safeguard(bsm, bwm, ev)

        ev_by_h = {h: g for h, g in ev.groupby("horse")} if len(ev) else {}

        results = []
        for _, r in tgt.iterrows():
            eh = ev_by_h.get(r["horse"])
            if eh is not None:
                eh = eh[(eh["date"] < r["d"]) & (eh["date"] >= r["d"] - pd.Timedelta(days=365))]

            j = justify(r, eh, r["text_eff"], r["rule_base"])
            rec_chg = 0 if not r["runner"] else int(r["rec"])
            cur_rat = None if pd.isna(r["rating"]) else int(r["rating"])
            new_rat = cur_rat if not r["runner"] else (None if cur_rat is None else int(max(0, cur_rat + rec_chg)))

            results.append({
                "horse": r["horse"],
                "race_date": str(r["d"].date()) if pd.notna(r["d"]) else None,
                "raceno": int(r["raceno"]) if pd.notna(r["raceno"]) else None,
                "placing": int(r["place"]) if pd.notna(r["place"]) else None,
                "current_rating": cur_rat,
                "recommended_change": rec_chg,
                "proposed_new_rating": new_rat,
                "justification": j,
                "is_runner": bool(r["runner"]),
            })

        evidence = []
        bw_h = set(bwm["horse"].str.strip())
        if not ev.empty:
            for _, e in ev[ev["horse"].isin(bw_h)].sort_values(["horse", "date"]).iterrows():
                evidence.append({
                    "horse": e["horse"],
                    "date": str(e["date"].date()),
                    "source": e["source"],
                    "flag": e["flag"],
                    "remark": e["text"],
                })

        elapsed_ms = int((time.monotonic() - t0) * 1000)
        log_info("RATING", f"endpoint=/api/rate horses={len(results)} report_events={len(evidence)} elapsed_ms={elapsed_ms}")
        return {
            "success": True,
            "total_horses": len(results),
            "results": results,
            "report_evidence": evidence,
        }

    except Exception as exc:
        log_error("RATING", f"endpoint=/api/rate failed: {exc}")
        raise HTTPException(status_code=500, detail=str(exc))
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
