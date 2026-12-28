"""
Folder-based storage ingestion and validation for HRA-backend.

The folder decides the file type and content is strictly validated.
Staged reports stay in incoming/reports/* until day end; current race files
stay in incoming/current_race/ until PostgreSQL acknowledges the DB save.
"""

from __future__ import annotations

import base64
import copy
import fcntl
import gc
import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import uuid
from dataclasses import asdict
from datetime import datetime
from typing import Any, Callable, Dict, List, Optional, Tuple

import docx
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from lxml import etree
import pandas as pd

from btc_rating_model import DAY_RE, MONTHS, RACE_RE, load_bsm, load_bwm
from columns import (
    STANDARD_BSM_COLUMNS,
    STANDARD_BWM_COLUMNS,
    _read_first_excel_sheet,
    normalize_col_name,
    read_bsm_standard_df,
    read_bwm_standard_df,
)
from storage import (
    FOLDER_ERROR,
    FOLDER_INCOMING_MASTER,
    FOLDER_INCOMING_RACE,
    FOLDER_INCOMING_REPORTS,
    FOLDER_MASTER,
    FOLDER_PROCESSED,
    StorageBackend,
    StorageItem,
    get_storage,
)
from log_helper import log_error, log_info, log_warn


BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def _data_dir() -> str:
    return os.getenv("MASTER_DIR", os.path.join(BASE_DIR, "data"))


def _archive_dir() -> str:
    return os.getenv("ARCHIVE_DIR", os.path.join(_data_dir(), "archive"))


def _default_bsm_path() -> str:
    return os.path.join(_data_dir(), "BSM.xlsx")


def _master_reports_dir() -> str:
    return os.path.join(_data_dir(), "master_reports")


def _staged_reports_dir() -> str:
    return os.path.join(_data_dir(), "staged_reports")


def _staged_race_dir() -> str:
    return os.path.join(_data_dir(), "staged_races")


def _ingested_index_path() -> str:
    return os.path.join(_data_dir(), "ingested_files.json")


def _storage_status_path() -> str:
    return os.path.join(_data_dir(), "storage_status.json")


def _pending_sync_path() -> str:
    return os.path.join(_data_dir(), "pending_db_sync.json")


def _master_sync_meta_path() -> str:
    return os.path.join(_data_dir(), ".master_sync_meta.json")


# Keep exported defaults matching initial env for callers importing constants cleanly
MASTER_DIR = _data_dir()
ARCHIVE_DIR = _archive_dir()
DEFAULT_BSM_PATH = _default_bsm_path()

# Canonical filenames inside storage master/ folder and local master_reports/
MASTER_REPORT_CANONICAL: Dict[str, str] = {
    "starter": "starter.docx",
    "vet": "veterinary.docx",
    "incident": "incidence.docx",
    "stewards": "stipe.docx",
}
MASTER_REPORT_ALIASES: Dict[str, List[str]] = {
    "starter": ["starter.docx"],
    "vet": ["veterinary.docx", "vet.docx"],
    "incident": ["incidence.docx", "incident.docx"],
    "stewards": ["stipe.docx", "stewards.docx", "stipendiary.docx"],
}

SOURCE_TO_FILETYPE: Dict[str, str] = {
    "starter": "STARTER",
    "vet": "VETERINARY",
    "incident": "INCIDENT",
    "stewards": "STIPE",
}

_ingest_lock = threading.RLock()


def compute_sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _atomic_write_json(path: str, data: Any) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{uuid.uuid4().hex}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, default=str)
    os.replace(tmp, path)


def _read_json(path: str, default: Any) -> Any:
    if not os.path.isfile(path):
        return default
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def validate_bsm_content(path: str) -> pd.DataFrame:
    """
    Validates a file from incoming/master strictly by content:
      - Readable first Excel sheet
      - Exactly 22 columns
      - Contains 'chgrat' (or legacy 'Change Rating')
      - Non-empty valid rows parseable by btc_rating_model.load_bsm()
    """
    try:
        raw_df = _read_first_excel_sheet(path)
    except Exception as e:
        raise ValueError(f"Unreadable Master Excel workbook: {e}")

    if raw_df is None or raw_df.empty:
        raise ValueError("Master Excel file contains no data rows.")

    expected_cols = len(STANDARD_BSM_COLUMNS)
    if raw_df.shape[1] != expected_cols:
        raise ValueError(
            f"Invalid Master file content: expected {expected_cols} columns with 'chgrat', found {raw_df.shape[1]}."
        )

    norm_headers = [normalize_col_name(c) for c in raw_df.columns]
    has_chgrat = any(h in ("chgrat", "change rating") for h in norm_headers)
    if not has_chgrat:
        raise ValueError("Invalid Master file content: missing mandatory 'chgrat' ('Change Rating') column.")

    std_df = read_bsm_standard_df(path)
    parsed_dates = pd.to_datetime(std_df[STANDARD_BSM_COLUMNS[1]], format="%d/%m/%Y", errors="coerce")
    if parsed_dates.isna().all():
        raise ValueError("Invalid Master file content: no valid dd/mm/yyyy race dates in column 2.")

    if std_df[STANDARD_BSM_COLUMNS[8]].dropna().astype(str).str.strip().eq("").all():
        raise ValueError("Invalid Master file content: 'HorseName' column is empty.")

    loaded = load_bsm(path)
    if loaded is None or loaded.empty:
        raise ValueError("Invalid Master file content: load_bsm() produced 0 valid rows.")
    return std_df


def validate_bwm_content(path: str) -> pd.DataFrame:
    """
    Validates a file from incoming/current_race strictly by content:
      - Readable first Excel sheet
      - Exactly 21 columns
      - Must NOT contain 'chgrat' (or legacy 'Change Rating')
      - Valid racedate (dd/mm/yyyy), HorseName, raceno, distance, compatible with load_bwm()
    """
    try:
        raw_df = _read_first_excel_sheet(path)
    except Exception as e:
        raise ValueError(f"Unreadable Current Race Excel workbook: {e}")

    if raw_df is None or raw_df.empty:
        raise ValueError("Current Race Excel file contains no data rows.")

    norm_headers = [normalize_col_name(c) for c in raw_df.columns]
    if any(h in ("chgrat", "change rating") for h in norm_headers):
        raise ValueError("Invalid Current Race file content: contains 'chgrat' column (looks like Master BSM).")

    expected_cols = len(STANDARD_BWM_COLUMNS)
    if raw_df.shape[1] != expected_cols:
        raise ValueError(
            f"Invalid Current Race file content: expected {expected_cols} columns without 'chgrat', found {raw_df.shape[1]}."
        )

    std_df = read_bwm_standard_df(path)
    for required_col in ("venue", "racedate", "raceno", "distance", "HorseName"):
        if required_col not in std_df.columns or std_df[required_col].isna().all():
            raise ValueError(f"Invalid Current Race file content: missing or empty '{required_col}'.")

    parsed_dates = pd.to_datetime(std_df["racedate"], format="%d/%m/%Y", errors="coerce")
    if parsed_dates.isna().all():
        raise ValueError("Invalid Current Race file content: no valid dd/mm/yyyy dates in 'racedate'.")

    loaded = load_bwm(path)
    if loaded is None or loaded.empty or loaded["d"].isna().all():
        raise ValueError("Invalid Current Race file content: load_bwm() produced 0 valid rows.")

    return std_df


def extract_report_structure(docx_path: str) -> Tuple[List[str], List[int]]:
    """
    Scans paragraphs of a .docx report using btc_rating_model's exact DAY_RE + '\\bday\\b'
    and RACE_RE rules. Returns (sorted unique ISO dates, matched race numbers).
    """
    doc = docx.Document(docx_path)
    dates_found: set[str] = set()
    races_found: List[int] = []

    for p in doc.paragraphs:
        val = (p.text or "").strip()
        if not val:
            continue
        if re.search(r"\bday\b", val, re.I):
            m = DAY_RE.search(val)
            if m:
                dt = datetime(int(m.group(3)), MONTHS[m.group(2)[:3].lower()], int(m.group(1))).date()
                dates_found.add(dt.isoformat())
                continue
        rm = RACE_RE.match(val)
        if rm:
            races_found.append(int(rm.group(1)))

    return sorted(dates_found), races_found


def validate_report_content(docx_path: str) -> List[str]:
    """
    Validates a converted .docx report file:
      - Must have at least one date line containing the word 'day' + DAY_RE
      - Must have at least one race heading matching RACE_RE
    Returns the sorted unique ISO date strings present in the report.
    """
    dates_found, races_found = extract_report_structure(docx_path)
    if not dates_found:
        raise ValueError(
            "Invalid report content: missing a date heading line containing the word 'day' "
            "(e.g. 'First Day, Saturday, 17th May, 2025')."
        )
    if not races_found:
        raise ValueError(
            "Invalid report content: missing race heading lines (e.g. '1st Race: 1. ...')."
        )
    return dates_found


def _local_master_report_path(src: str) -> str:
    return os.path.join(_master_reports_dir(), MASTER_REPORT_CANONICAL[src])


def _clear_ingested_entries_for_roles(roles: set[str]) -> None:
    if not roles:
        return
    index_path = _ingested_index_path()
    idx = _read_json(index_path, {})
    if not isinstance(idx, dict) or not idx:
        return
    filtered = {
        sha: rec
        for sha, rec in idx.items()
        if not (isinstance(rec, dict) and rec.get("role") in roles)
    }
    if len(filtered) != len(idx):
        _atomic_write_json(index_path, filtered)


def sync_master_from_storage(
    storage: Optional[StorageBackend] = None,
    bsm_only: bool = False,
) -> Dict[str, Any]:
    """
    Synchronizes master/BSM.xlsx and master/<report>.docx from StorageBackend down
    to local working files when missing locally, replaced, or deleted remotely.
    Never creates files on Google Drive.
    """
    with _ingest_lock:
        st = storage or get_storage()
        synced: Dict[str, Any] = {
            "bsm_synced": False,
            "bsm_removed": False,
            "reports_synced": [],
            "reports_removed": [],
        }
        bsm_path = _default_bsm_path()
        master_dir = _data_dir()
        master_rep_dir = _master_reports_dir()
        meta_path = _master_sync_meta_path()
        sync_meta: Dict[str, Any] = _read_json(meta_path, {})
        if not isinstance(sync_meta, dict):
            sync_meta = {}
        meta_dirty = False
        roles_to_clear: set[str] = set()

        master_items = st.list(FOLDER_MASTER)
        by_lower = {it.name.lower(): it for it in master_items}

        bsm_item = by_lower.get("bsm.xlsx")
        if bsm_item is not None:
            prev_bsm = sync_meta.get("bsm") if isinstance(sync_meta.get("bsm"), dict) else {}
            need_dl = not os.path.isfile(bsm_path)
            if not need_dl and bsm_item.size and os.path.getsize(bsm_path) != bsm_item.size:
                need_dl = True
            if not need_dl and prev_bsm and (
                prev_bsm.get("id") != bsm_item.id
                or (bsm_item.modified_time and prev_bsm.get("modified_time") != bsm_item.modified_time)
            ):
                need_dl = True
            if need_dl:
                os.makedirs(master_dir, exist_ok=True)
                tmp_dl = os.path.join(master_dir, f".dl_bsm_{uuid.uuid4().hex}.xlsx")
                try:
                    st.download(bsm_item, tmp_dl)
                    validate_bsm_content(tmp_dl)
                    os.replace(tmp_dl, bsm_path)
                    sync_meta["bsm"] = {
                        "id": bsm_item.id,
                        "size": bsm_item.size,
                        "modified_time": bsm_item.modified_time,
                    }
                    meta_dirty = True
                    roles_to_clear.add("MASTER")
                    synced["bsm_synced"] = True
                except Exception as e:
                    if os.path.exists(tmp_dl):
                        os.remove(tmp_dl)
                    log_error("STORAGE", f"Failed to sync master/BSM.xlsx: {e}")
            elif not prev_bsm and os.path.isfile(bsm_path):
                sync_meta["bsm"] = {
                    "id": bsm_item.id,
                    "size": bsm_item.size,
                    "modified_time": bsm_item.modified_time,
                }
                meta_dirty = True
        else:
            if os.path.isfile(bsm_path):
                try:
                    os.remove(bsm_path)
                except OSError:
                    pass
                synced["bsm_synced"] = True
                synced["bsm_removed"] = True
            if "bsm" in sync_meta:
                sync_meta.pop("bsm", None)
                meta_dirty = True
            if synced["bsm_removed"]:
                roles_to_clear.add("MASTER")

        if not bsm_only:
            os.makedirs(master_rep_dir, exist_ok=True)
            for src, aliases in MASTER_REPORT_ALIASES.items():
                found_item = None
                for alias in aliases:
                    if alias.lower() in by_lower:
                        found_item = by_lower[alias.lower()]
                        break
                local_dst = _local_master_report_path(src)
                if found_item is None:
                    if os.path.isfile(local_dst):
                        try:
                            os.remove(local_dst)
                        except OSError:
                            pass
                        synced["reports_synced"].append(src)
                        synced["reports_removed"].append(src)
                        roles_to_clear.add(SOURCE_TO_FILETYPE[src])
                    if src in sync_meta:
                        sync_meta.pop(src, None)
                        meta_dirty = True
                    continue

                prev_rep = sync_meta.get(src) if isinstance(sync_meta.get(src), dict) else {}
                need_dl = not os.path.isfile(local_dst)
                if not need_dl and found_item.size and os.path.getsize(local_dst) != found_item.size:
                    need_dl = True
                if not need_dl and prev_rep and (
                    prev_rep.get("id") != found_item.id
                    or (found_item.modified_time and prev_rep.get("modified_time") != found_item.modified_time)
                ):
                    need_dl = True
                if need_dl:
                    tmp_dl = os.path.join(master_rep_dir, f".dl_{src}_{uuid.uuid4().hex}.docx")
                    try:
                        st.download(found_item, tmp_dl)
                        validate_report_content(tmp_dl)
                        os.replace(tmp_dl, local_dst)
                        sync_meta[src] = {
                            "id": found_item.id,
                            "size": found_item.size,
                            "modified_time": found_item.modified_time,
                        }
                        meta_dirty = True
                        roles_to_clear.add(SOURCE_TO_FILETYPE[src])
                        synced["reports_synced"].append(src)
                    except Exception as e:
                        if os.path.exists(tmp_dl):
                            os.remove(tmp_dl)
                        log_error("STORAGE", f"Failed to sync master report for {src}: {e}")
                elif not prev_rep and os.path.isfile(local_dst):
                    sync_meta[src] = {
                        "id": found_item.id,
                        "size": found_item.size,
                        "modified_time": found_item.modified_time,
                    }
                    meta_dirty = True

        if meta_dirty:
            os.makedirs(master_dir, exist_ok=True)
            _atomic_write_json(meta_path, sync_meta)
        if roles_to_clear:
            _clear_ingested_entries_for_roles(roles_to_clear)

        return synced


def _find_master_report_item(st: StorageBackend, src: str) -> Optional[StorageItem]:
    aliases = MASTER_REPORT_ALIASES[src]
    return st.find_file(FOLDER_MASTER, aliases)


def _append_pending_db_sync(entry: Dict[str, Any]) -> None:
    path = _pending_sync_path()
    pending = _read_json(path, [])
    if not isinstance(pending, list):
        pending = []
    sha = entry.get("sha256")
    ft = entry.get("fileType")
    pending = [p for p in pending if not (p.get("sha256") == sha and p.get("fileType") == ft)]
    pending.append(entry)
    _atomic_write_json(path, pending)


def get_pending_db_sync() -> List[Dict[str, Any]]:
    pending = _read_json(_pending_sync_path(), [])
    return pending if isinstance(pending, list) else []


def ack_pending_db_sync(
    hashes: Optional[List[str]] = None,
    acks: Optional[List[Dict[str, str]]] = None,
    storage: Optional[StorageBackend] = None,
) -> int:
    """
    Acknowledges pending DB sync items.
    For Current Race files (fileType == 'RACE'),
    moves the incoming file from incoming/current_race to processed/ ONLY AFTER
    PostgreSQL confirms rows were saved (status == 'PROCESSED').
    """
    with _ingest_lock:
        status_by_sha: Dict[str, str] = {}
        for h in hashes or []:
            if h:
                status_by_sha[str(h)] = "PROCESSED"
        for a in acks or []:
            sha = str(a.get("sha256") or "")
            if sha:
                status_by_sha[sha] = str(a.get("status") or "PROCESSED").upper()

        if not status_by_sha:
            return 0

        pending = get_pending_db_sync()
        ingested_index: Dict[str, Any] = _read_json(_ingested_index_path(), {})
        if not isinstance(ingested_index, dict):
            ingested_index = {}

        st: Optional[StorageBackend] = None
        remaining: List[Dict[str, Any]] = []
        removed = 0

        for rec in pending:
            sha = rec.get("sha256")
            if sha not in status_by_sha:
                remaining.append(rec)
                continue

            ack_status = status_by_sha[sha]
            if rec.get("fileType") == "RACE" and rec.get("storage_item"):
                if ack_status in ("PROCESSED", "SKIPPED"):
                    rec_dates = rec.get("dates") or []
                    if not rec_dates and rec.get("stagedPath") and os.path.isfile(rec["stagedPath"]):
                        try:
                            df_tmp = validate_bwm_content(rec["stagedPath"])
                            rec_dates = sorted(
                                pd.to_datetime(df_tmp["racedate"], format="%d/%m/%Y", errors="coerce")
                                .dropna()
                                .dt.strftime("%Y-%m-%d")
                                .unique()
                                .tolist()
                            )
                        except Exception:
                            rec_dates = []
                    staged_rep_dir = _staged_reports_dir()
                    has_unmerged_staged = any(
                        os.path.isfile(os.path.join(staged_rep_dir, rd, f"{src}.docx"))
                        for rd in rec_dates
                        for src in ("starter", "vet", "incident", "stewards")
                    )
                    missing_for_race = get_missing_reports_by_date(rec_dates) if rec_dates else {}
                    if rec_dates and (missing_for_race or has_unmerged_staged):
                        ingested_index[sha] = {
                            "name": rec.get("fileName"),
                            "role": "RACE",
                            "status": "awaiting_reports",
                            "dates": rec_dates,
                            "staged_path": rec.get("stagedPath"),
                            "storage_item": rec.get("storage_item"),
                            "folder": rec.get("folder") or FOLDER_INCOMING_RACE,
                            "size": rec.get("size", 0),
                            "at": datetime.now().isoformat(),
                        }
                    else:
                        try:
                            if st is None:
                                st = storage or get_storage()
                            item = StorageItem(**rec["storage_item"])
                            st.move(item, FOLDER_PROCESSED)
                            log_info(
                                "INGEST",
                                f"file={rec.get('fileName')} folder={rec.get('folder') or FOLDER_INCOMING_RACE} "
                                f"type=RACE status=ACCEPTED moved_to={FOLDER_PROCESSED}",
                            )
                        except FileNotFoundError:
                            pass
                        except Exception as e:
                            log_error(
                                "INGEST",
                                f"file={rec.get('fileName')} folder={rec.get('folder') or FOLDER_INCOMING_RACE} "
                                f"type=RACE status=ERROR reason=Failed move to processed/: {e}",
                            )
                            remaining.append(rec)
                            continue
                        ingested_index[sha] = {
                            "name": rec.get("fileName"),
                            "role": "RACE",
                            "status": "processed",
                            "dates": rec_dates,
                            "staged_path": rec.get("stagedPath"),
                            "size": rec.get("size", 0),
                            "at": datetime.now().isoformat(),
                        }
                elif ack_status == "FAILED":
                    try:
                        if st is None:
                            st = storage or get_storage()
                        item = StorageItem(**rec["storage_item"])
                        st.move(item, FOLDER_ERROR)
                    except Exception as mv_err:
                        log_error(
                            "INGEST",
                            f"file={rec.get('fileName')} folder={rec.get('folder') or FOLDER_INCOMING_RACE} "
                            f"type=RACE status=ERROR reason=Move to error/ failed: {mv_err}",
                        )
                    log_error(
                        "INGEST",
                        f"file={rec.get('fileName')} folder={rec.get('folder') or FOLDER_INCOMING_RACE} "
                        f"type=RACE status=REJECTED moved_to={FOLDER_ERROR} reason=PostgreSQL import failed",
                    )
                    ingested_index[sha] = {
                        "name": rec.get("fileName"),
                        "role": "RACE",
                        "status": "error",
                        "size": rec.get("size", 0),
                        "at": datetime.now().isoformat(),
                    }

            removed += 1

        _atomic_write_json(_pending_sync_path(), remaining)
        _atomic_write_json(_ingested_index_path(), ingested_index)
        return removed


def get_storage_status_snapshot() -> Dict[str, Any]:
    st_err = None
    backend = (os.getenv("STORAGE_BACKEND") or "local").strip().lower()
    root = (os.getenv("STORAGE_ROOT") or os.path.join(BASE_DIR, "storage")).strip()

    folder_counts: Dict[str, int] = {}
    master_files: List[Dict[str, Any]] = []
    error_files: List[str] = []
    try:
        st = get_storage()
        backend = st.backend_name
        root = st.root
        error_items = st.list(FOLDER_ERROR)
        folder_counts = {
            FOLDER_INCOMING_MASTER: len(st.list(FOLDER_INCOMING_MASTER)),
            FOLDER_INCOMING_RACE: len(st.list(FOLDER_INCOMING_RACE)),
            FOLDER_INCOMING_REPORTS["starter"]: len(st.list(FOLDER_INCOMING_REPORTS["starter"])),
            FOLDER_INCOMING_REPORTS["vet"]: len(st.list(FOLDER_INCOMING_REPORTS["vet"])),
            FOLDER_INCOMING_REPORTS["incident"]: len(st.list(FOLDER_INCOMING_REPORTS["incident"])),
            FOLDER_INCOMING_REPORTS["stewards"]: len(st.list(FOLDER_INCOMING_REPORTS["stewards"])),
            FOLDER_MASTER: len(st.list(FOLDER_MASTER)),
            FOLDER_PROCESSED: len(st.list(FOLDER_PROCESSED)),
            FOLDER_ERROR: len(error_items),
        }
        error_files = [it.name for it in error_items[:15]]
        master_files = [
            {
                "name": it.name,
                "size": it.size,
                "modified_time": it.modified_time,
                "path": it.path,
            }
            for it in st.list(FOLDER_MASTER)
        ]
    except Exception as e:
        st_err = str(e)

    last_status = _read_json(_storage_status_path(), {})
    ingested_index = _read_json(_ingested_index_path(), {})
    pending_sync = get_pending_db_sync()

    master_reports_status = {
        src: {
            "initialized": os.path.isfile(_local_master_report_path(src)),
            "filename": MASTER_REPORT_CANONICAL[src],
            "path": _local_master_report_path(src),
            "dates_count": len(extract_report_structure(_local_master_report_path(src))[0])
            if os.path.isfile(_local_master_report_path(src))
            else 0,
        }
        for src in ("starter", "vet", "incident", "stewards")
    }

    staged_dir = _staged_reports_dir()
    staged_dates = sorted(
        d for d in os.listdir(staged_dir) if os.path.isdir(os.path.join(staged_dir, d))
    ) if os.path.isdir(staged_dir) else []
    staged_reports = {
        d: sorted(
            f[:-5]
            for f in os.listdir(os.path.join(staged_dir, d))
            if f.endswith(".docx")
        )
        for d in staged_dates
    }

    return {
        "backend": backend,
        "root": root,
        "connection_error": st_err,
        "folder_counts": folder_counts,
        "master_files": master_files,
        "error_files": error_files,
        "master_bsm_exists": os.path.isfile(_default_bsm_path()),
        "master_reports": master_reports_status,
        "staged_report_dates": staged_dates,
        "staged_reports": staged_reports,
        "canonical_folders": {
            "incoming_master": FOLDER_INCOMING_MASTER,
            "incoming_current_race": FOLDER_INCOMING_RACE,
            "incoming_reports": FOLDER_INCOMING_REPORTS,
            "master": FOLDER_MASTER,
            "processed": FOLDER_PROCESSED,
            "error": FOLDER_ERROR,
        },
        "ingested_hashes_count": len(ingested_index) if isinstance(ingested_index, dict) else 0,
        "pending_db_sync_count": len(pending_sync),
        "last_poll": last_status.get("last_poll"),
        "warnings": last_status.get("warnings", []),
        "recent_events": last_status.get("recent_events", [])[:25],
    }


def _record_status(
    summary: Dict[str, Any],
    events: List[Dict[str, Any]],
    warnings: List[str],
) -> None:
    status_path = _storage_status_path()
    prev = _read_json(status_path, {})
    prev_events = prev.get("recent_events", []) if isinstance(prev, dict) else []
    combined_events = (events + prev_events)[:50]
    _atomic_write_json(
        status_path,
        {
            "last_poll": {
                **summary,
                "finished_at": datetime.now().isoformat(),
            },
            "warnings": warnings[:25],
            "recent_events": combined_events,
        },
    )


def _archive_local_file(src_path: str, archive_prefix: str) -> None:
    arch = _archive_dir()
    os.makedirs(arch, exist_ok=True)
    ts = datetime.now().strftime("%Y-%m-%d_%H-%M-%S")
    dst = os.path.join(arch, f"{archive_prefix}_{ts}.xlsx")
    shutil.copy2(src_path, dst)


def run_folder_ingestion(
    convert_report_fn: Callable[[str, str], None],
    on_master_updated: Optional[Callable[[], None]] = None,
    on_reports_updated: Optional[Callable[[], None]] = None,
) -> Dict[str, Any]:
    """
    Runs one complete folder-ingestion pass using only StorageBackend:
      1. Syncs existing files from master/ if missing locally (ephemeral disk safe)
      2. Scans incoming/master -> incoming/reports/* -> incoming/current_race
      3. Deduplicates by SHA-256 hash ONLY when local staged/master artifacts exist;
         otherwise rebuilds staged copies automatically from incoming/* after restart
      4. First fetch for master/reports moves/saves a copy into master/
      5. Subsequent day reports stay in incoming/reports/* and stage locally until pre-rating merge
      6. Valid Current Race stays in incoming/current_race/ until ack_pending_db_sync confirms DB save
    """
    with _ingest_lock:
        t0 = datetime.now()
        st = get_storage()
        master_dir = _data_dir()
        master_rep_dir = _master_reports_dir()
        staged_rep_dir = _staged_reports_dir()
        staged_race_dir = _staged_race_dir()
        bsm_path = _default_bsm_path()

        os.makedirs(master_dir, exist_ok=True)
        os.makedirs(master_rep_dir, exist_ok=True)
        os.makedirs(staged_rep_dir, exist_ok=True)
        os.makedirs(staged_race_dir, exist_ok=True)

        index_path = _ingested_index_path()
        ingested_index: Dict[str, Any] = _read_json(index_path, {})
        if not isinstance(ingested_index, dict):
            ingested_index = {}

        boot_sync = sync_master_from_storage(st)

        saved_count = 0
        skipped_count = 0
        error_count = 0
        warnings: List[str] = []
        events: List[Dict[str, Any]] = []

        def _fail_item(item: StorageItem, file_type: str, sha: str, size: int, reason: str) -> None:
            nonlocal error_count
            error_count += 1
            moved_to = FOLDER_ERROR
            try:
                moved = st.move(item, FOLDER_ERROR)
                moved_to = moved.path
            except Exception as mv_err:
                reason = f"{reason} (move to error/ failed: {mv_err})"
            log_error(
                "INGEST",
                f"file={item.name} folder={item.folder} type={file_type} status=REJECTED moved_to={moved_to} reason={reason}",
            )
            evt = {
                "name": item.name,
                "folder": item.folder,
                "fileType": file_type,
                "status": "FAILED",
                "sha256": sha,
                "size": size,
                "movedTo": moved_to,
                "message": reason,
                "at": datetime.now().isoformat(),
            }
            events.append(evt)
            _append_pending_db_sync(
                {
                    "fileName": item.name,
                    "fileType": file_type,
                    "sha256": sha,
                    "size": size,
                    "status": "FAILED",
                    "errorText": reason,
                    "folder": item.folder,
                    "at": evt["at"],
                }
            )

        tmp_dir = tempfile.mkdtemp(prefix="hra_ingest_")
        master_changed = bool(boot_sync.get("bsm_synced"))
        reports_changed = bool(boot_sync.get("reports_synced"))

        pending_by_sha = {p.get("sha256"): p for p in get_pending_db_sync() if p.get("sha256")}

        try:
            # incoming/master (22 columns including chgrat)
            for item in st.list(FOLDER_INCOMING_MASTER):
                dl_path = os.path.join(tmp_dir, f"master_{uuid.uuid4().hex}_{item.name}")
                sha = ""
                size = item.size
                try:
                    st.download(item, dl_path)
                    sha = compute_sha256(dl_path)
                    size = os.path.getsize(dl_path)
                    if sha in ingested_index and ingested_index[sha].get("status") in ("master_init", "processed") and os.path.isfile(bsm_path):
                        st.move(item, FOLDER_PROCESSED)
                        skipped_count += 1
                        log_info(
                            "INGEST",
                            f"file={item.name} folder={item.folder} type=HISTORY status=SKIPPED moved_to={FOLDER_PROCESSED} reason=Duplicate SHA-256 hash",
                        )
                        events.append({
                            "name": item.name,
                            "folder": item.folder,
                            "fileType": "HISTORY",
                            "status": "SKIPPED",
                            "sha256": sha,
                            "size": size,
                            "movedTo": FOLDER_PROCESSED,
                            "message": "Duplicate SHA-256 hash already processed.",
                            "at": datetime.now().isoformat(),
                        })
                        continue

                    df_bsm = validate_bsm_content(dl_path)
                    if os.path.isfile(bsm_path):
                        _archive_local_file(bsm_path, "BSM")

                    tmp_local_bsm = os.path.join(master_dir, f".bsm_{uuid.uuid4().hex}.xlsx")
                    shutil.copy2(dl_path, tmp_local_bsm)
                    os.replace(tmp_local_bsm, bsm_path)

                    existing_master = st.find_file(FOLDER_MASTER, "BSM.xlsx")
                    if existing_master is not None:
                        st.update(f"{FOLDER_MASTER}/BSM.xlsx", bsm_path, file_id=existing_master.id)
                        st.move(item, FOLDER_PROCESSED)
                    else:
                        st.move(item, FOLDER_MASTER, new_name="BSM.xlsx")

                    ingested_index[sha] = {
                        "name": item.name,
                        "role": "MASTER",
                        "status": "master_init",
                        "size": size,
                        "rows": len(df_bsm),
                        "at": datetime.now().isoformat(),
                    }
                    master_changed = True
                    saved_count += 1
                    log_info(
                        "INGEST",
                        f"file={item.name} folder={item.folder} type=HISTORY status=ACCEPTED moved_to={FOLDER_MASTER}/BSM.xlsx rows={len(df_bsm)}",
                    )

                    sync_rec = {
                        "fileName": item.name,
                        "fileType": "HISTORY",
                        "sha256": sha,
                        "size": size,
                        "status": "PROCESSED",
                        "rows": len(df_bsm),
                        "folder": item.folder,
                        "at": datetime.now().isoformat(),
                    }
                    _append_pending_db_sync(sync_rec)
                    events.append({
                        "name": item.name,
                        "folder": item.folder,
                        "fileType": "HISTORY",
                        "status": "PROCESSED",
                        "sha256": sha,
                        "size": size,
                        "movedTo": f"{FOLDER_MASTER}/BSM.xlsx",
                        "message": f"Validated 22-col Master ({len(df_bsm)} rows) and initialized master/BSM.xlsx.",
                        "at": sync_rec["at"],
                    })
                except Exception as exc:
                    _fail_item(item, "HISTORY", sha, size, str(exc))

            # incoming/reports/{starter,veterinary,incidence,stipe}
            for src in ("starter", "vet", "incident", "stewards"):
                folder = FOLDER_INCOMING_REPORTS[src]
                ft_label = SOURCE_TO_FILETYPE[src]
                canon_name = MASTER_REPORT_CANONICAL[src]
                local_master_docx = _local_master_report_path(src)

                for item in st.list(folder):
                    dl_path = os.path.join(tmp_dir, f"rep_{src}_{uuid.uuid4().hex}_{item.name}")
                    sha = ""
                    size = item.size
                    try:
                        st.download(item, dl_path)
                        sha = compute_sha256(dl_path)
                        size = os.path.getsize(dl_path)

                        # Check if already staged and local file STILL exists on disk (not wiped by restart)
                        existing_rec = ingested_index.get(sha)
                        if existing_rec and existing_rec.get("status") == "staged":
                            sp = existing_rec.get("staged_path")
                            if sp and os.path.isfile(sp):
                                skipped_count += 1
                                events.append({
                                    "name": item.name,
                                    "folder": item.folder,
                                    "fileType": ft_label,
                                    "status": "SKIPPED",
                                    "sha256": sha,
                                    "size": size,
                                    "movedTo": folder,
                                    "message": "Already staged on local disk (retained in incoming until master merge).",
                                    "at": datetime.now().isoformat(),
                                })
                                continue

                        if existing_rec and existing_rec.get("status") in ("master_init", "processed") and os.path.isfile(local_master_docx):
                            rec_dates = existing_rec.get("dates") or []
                            master_dates_existing = set(extract_report_structure(local_master_docx)[0])
                            if rec_dates and all(d in master_dates_existing for d in rec_dates):
                                st.move(item, FOLDER_PROCESSED)
                                skipped_count += 1
                                log_info(
                                    "INGEST",
                                    f"file={item.name} folder={item.folder} type={ft_label} status=SKIPPED moved_to={FOLDER_PROCESSED} reason=Duplicate SHA-256 hash already in master",
                                )
                                events.append({
                                    "name": item.name,
                                    "folder": item.folder,
                                    "fileType": ft_label,
                                    "status": "SKIPPED",
                                    "sha256": sha,
                                    "size": size,
                                    "movedTo": FOLDER_PROCESSED,
                                    "message": "Duplicate SHA-256 hash already present in master report.",
                                    "at": datetime.now().isoformat(),
                                })
                                continue

                        conv_docx = os.path.join(tmp_dir, f"conv_{src}_{uuid.uuid4().hex}.docx")
                        convert_report_fn(dl_path, conv_docx)
                        incoming_dates = validate_report_content(conv_docx)

                        existing_remote_master = _find_master_report_item(st, src)
                        has_master_already = existing_remote_master is not None or os.path.isfile(local_master_docx)

                        if not has_master_already:
                            # First fetch of 12-month master report -> save copy in master/
                            ext = os.path.splitext(item.name)[1].lower()
                            if ext == ".docx":
                                st.move(item, FOLDER_MASTER, new_name=canon_name)
                            elif st.backend_name != "gdrive":
                                st.update(f"{FOLDER_MASTER}/{canon_name}", conv_docx)
                                st.move(item, FOLDER_PROCESSED)
                            else:
                                raise ValueError(
                                    f"Google Drive first-fetch master report for '{src}' must be .docx "
                                    f"(or pre-create master/{canon_name} before uploading non-.docx files)."
                                )

                            tmp_m = f"{local_master_docx}.tmp.{uuid.uuid4().hex}"
                            shutil.copy2(conv_docx, tmp_m)
                            os.replace(tmp_m, local_master_docx)

                            ingested_index[sha] = {
                                "name": item.name,
                                "role": ft_label,
                                "status": "master_init",
                                "dates": incoming_dates,
                                "size": size,
                                "at": datetime.now().isoformat(),
                            }
                            reports_changed = True
                            saved_count += 1
                            msg = f"First fetch: saved {len(incoming_dates)}-day {ft_label} report to master/{canon_name}."
                            moved_dest = f"{FOLDER_MASTER}/{canon_name}"
                            log_info(
                                "INGEST",
                                f"file={item.name} folder={item.folder} type={ft_label} status=ACCEPTED moved_to={moved_dest} dates={len(incoming_dates)}",
                            )
                        else:
                            # Master already exists -> check whether dates are already in master
                            master_dates: set[str] = set()
                            if os.path.isfile(local_master_docx):
                                master_dates = set(extract_report_structure(local_master_docx)[0])

                            dup_dates = [d for d in incoming_dates if d in master_dates]
                            new_dates = [d for d in incoming_dates if d not in master_dates]

                            if not new_dates:
                                warn_msg = (
                                    f"Skipped {ft_label} report '{item.name}': date(s) {', '.join(dup_dates)} "
                                    f"already present in master/{canon_name}."
                                )
                                warnings.append(warn_msg)
                                st.move(item, FOLDER_PROCESSED)
                                log_warn(
                                    "INGEST",
                                    f"file={item.name} folder={item.folder} type={ft_label} status=SKIPPED moved_to={FOLDER_PROCESSED} reason={warn_msg}",
                                )
                                ingested_index[sha] = {
                                    "name": item.name,
                                    "role": ft_label,
                                    "status": "processed",
                                    "dates": incoming_dates,
                                    "skipped_existing_date": True,
                                    "size": size,
                                    "at": datetime.now().isoformat(),
                                }
                                skipped_count += 1
                                events.append({
                                    "name": item.name,
                                    "folder": item.folder,
                                    "fileType": ft_label,
                                    "status": "SKIPPED",
                                    "sha256": sha,
                                    "size": size,
                                    "movedTo": FOLDER_PROCESSED,
                                    "message": warn_msg,
                                    "at": datetime.now().isoformat(),
                                })
                                continue

                            # Stage day report locally and keep file in incoming/reports/* until pre-rating merge.
                            stage_paths: List[str] = []
                            for stage_key in new_dates:
                                stage_day_dir = os.path.join(staged_rep_dir, stage_key)
                                os.makedirs(stage_day_dir, exist_ok=True)
                                stage_dst = os.path.join(stage_day_dir, f"{src}.docx")
                                tmp_s = f"{stage_dst}.tmp.{uuid.uuid4().hex}"
                                shutil.copy2(conv_docx, tmp_s)
                                os.replace(tmp_s, stage_dst)
                                stage_paths.append(stage_dst)

                            ingested_index[sha] = {
                                "name": item.name,
                                "role": ft_label,
                                "status": "staged",
                                "dates": new_dates,
                                "staged_path": stage_paths[0],
                                "storage_item": asdict(item),
                                "size": size,
                                "at": datetime.now().isoformat(),
                            }
                            reports_changed = True
                            saved_count += 1
                            msg = (
                                f"Staged {ft_label} report for date(s) {', '.join(new_dates)} "
                                f"(kept in {folder} until master merge)."
                            )
                            moved_dest = item.path
                            log_info(
                                "INGEST",
                                f"file={item.name} folder={item.folder} type={ft_label} status=STAGED dates={','.join(new_dates)}",
                            )

                        sync_rec = {
                            "fileName": item.name,
                            "fileType": ft_label,
                            "sha256": sha,
                            "size": size,
                            "status": "PROCESSED",
                            "dates": incoming_dates,
                            "folder": item.folder,
                            "at": datetime.now().isoformat(),
                        }
                        _append_pending_db_sync(sync_rec)
                        events.append({
                            "name": item.name,
                            "folder": item.folder,
                            "fileType": ft_label,
                            "status": "PROCESSED",
                            "sha256": sha,
                            "size": size,
                            "movedTo": moved_dest,
                            "message": msg,
                            "at": sync_rec["at"],
                        })
                    except Exception as exc:
                        _fail_item(item, ft_label, sha, size, str(exc))

            # incoming/current_race (21 columns without chgrat; kept until Postgres ack-sync)
            for item in st.list(FOLDER_INCOMING_RACE):
                dl_path = os.path.join(tmp_dir, f"race_{uuid.uuid4().hex}_{item.name}")
                sha = ""
                size = item.size
                try:
                    st.download(item, dl_path)
                    sha = compute_sha256(dl_path)
                    size = os.path.getsize(dl_path)

                    existing_pending = pending_by_sha.get(sha)
                    existing_race_rec = ingested_index.get(sha)
                    if (
                        existing_pending
                        and existing_pending.get("stagedPath")
                        and os.path.isfile(existing_pending["stagedPath"])
                    ) or (
                        isinstance(existing_race_rec, dict)
                        and existing_race_rec.get("role") == "RACE"
                        and existing_race_rec.get("status") in ("staged_pending_db", "awaiting_reports")
                        and existing_race_rec.get("staged_path")
                        and os.path.isfile(existing_race_rec["staged_path"])
                    ):
                        skipped_count += 1
                        events.append({
                            "name": item.name,
                            "folder": item.folder,
                            "fileType": "RACE",
                            "status": "SKIPPED",
                            "sha256": sha,
                            "size": size,
                            "movedTo": item.path,
                            "message": "Already staged for DB sync (kept in incoming/current_race until Postgres save and 4 report files are ready).",
                            "at": datetime.now().isoformat(),
                        })
                        continue

                    df_bwm = validate_bwm_content(dl_path)
                    race_dates_iso = sorted(
                        pd.to_datetime(df_bwm["racedate"], format="%d/%m/%Y", errors="coerce")
                        .dropna()
                        .dt.strftime("%Y-%m-%d")
                        .unique()
                        .tolist()
                    )
                    staged_race_path = os.path.join(staged_race_dir, f"{sha}_{os.path.basename(item.name)}")
                    tmp_r = f"{staged_race_path}.tmp.{uuid.uuid4().hex}"
                    shutil.copy2(dl_path, tmp_r)
                    os.replace(tmp_r, staged_race_path)

                    sync_rec = {
                        "fileName": item.name,
                        "fileType": "RACE",
                        "sha256": sha,
                        "size": size,
                        "status": "PROCESSED",
                        "rows": len(df_bwm),
                        "dates": race_dates_iso,
                        "stagedPath": staged_race_path,
                        "storage_item": asdict(item),
                        "folder": item.folder,
                        "at": datetime.now().isoformat(),
                    }
                    _append_pending_db_sync(sync_rec)
                    ingested_index[sha] = {
                        "name": item.name,
                        "role": "RACE",
                        "status": "staged_pending_db",
                        "rows": len(df_bwm),
                        "dates": race_dates_iso,
                        "staged_path": staged_race_path,
                        "storage_item": asdict(item),
                        "size": size,
                        "at": sync_rec["at"],
                    }
                    saved_count += 1
                    log_info(
                        "INGEST",
                        f"file={item.name} folder={item.folder} type=RACE status=VALIDATED rows={len(df_bwm)} awaiting_db_ack=true",
                    )
                    events.append({
                        "name": item.name,
                        "folder": item.folder,
                        "fileType": "RACE",
                        "status": "PROCESSED",
                        "sha256": sha,
                        "size": size,
                        "movedTo": item.path,
                        "message": f"Validated 21-col Current Race ({len(df_bwm)} runners); awaiting Postgres save before moving to processed/.",
                        "at": sync_rec["at"],
                    })
                except Exception as exc:
                    _fail_item(item, "RACE", sha, size, str(exc))

            _atomic_write_json(index_path, ingested_index)
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

        if master_changed and on_master_updated is not None:
            on_master_updated()
        elif reports_changed and on_reports_updated is not None:
            on_reports_updated()

        elapsed_ms = int((datetime.now() - t0).total_seconds() * 1000)
        summary = {
            "backend": st.backend_name,
            "root": st.root,
            "saved": saved_count,
            "skipped": skipped_count,
            "errors": error_count,
            "master_changed": master_changed,
            "reports_changed": reports_changed,
            "elapsed_ms": elapsed_ms,
        }
        _record_status(summary, events, warnings)

        pending_payloads = []
        for item_rec in get_pending_db_sync():
            rec_out = {k: v for k, v in item_rec.items() if k != "storage_item"}
            sp = item_rec.get("stagedPath")
            if item_rec.get("fileType") == "RACE" and sp and os.path.isfile(sp):
                with open(sp, "rb") as rf:
                    rec_out["contentBase64"] = base64.b64encode(rf.read()).decode("ascii")
            pending_payloads.append(rec_out)

        return {
            "success": True,
            **summary,
            "warnings": warnings,
            "events": events,
            "pending_db_sync": pending_payloads,
        }


NO_REPORT_LINE_TEXT = "No report available for this date"
NO_REPORT_LINES: Dict[str, str] = {
    "starter": "No starter report available for this date",
    "vet": "No veterinary report available for this date",
    "incident": "No incidence report available for this date",
    "stewards": "No stipe report available for this date",
}


def get_date_report_availability(race_dates: List[str]) -> Dict[str, Dict[str, Dict[str, str]]]:
    """
    For each ISO race date, checks whether each of the 4 report types exists in
    master_reports/<canon>.docx, staged_reports/<date>/<src>.docx, or is missing.
    Never writes or retrains; read-only check.
    """
    clean_dates = sorted({str(d).strip()[:10] for d in (race_dates or []) if str(d).strip()})
    if not clean_dates:
        return {}

    master_dates_by_src: Dict[str, set] = {}
    for src in ("starter", "vet", "incident", "stewards"):
        mp = _local_master_report_path(src)
        if os.path.isfile(mp):
            try:
                master_dates_by_src[src] = set(extract_report_structure(mp)[0])
            except Exception:
                master_dates_by_src[src] = set()
        else:
            master_dates_by_src[src] = set()

    staged_rep_dir = _staged_reports_dir()
    availability: Dict[str, Dict[str, Dict[str, str]]] = {}
    for iso_d in clean_dates:
        per_src: Dict[str, Dict[str, str]] = {}
        for src in ("starter", "vet", "incident", "stewards"):
            if iso_d in master_dates_by_src[src]:
                per_src[src] = {"source": "master", "message": "Master"}
            elif os.path.isfile(os.path.join(staged_rep_dir, iso_d, f"{src}.docx")):
                per_src[src] = {"source": "current", "message": "Current"}
            else:
                per_src[src] = {"source": "missing", "message": NO_REPORT_LINES.get(src, NO_REPORT_LINE_TEXT)}
        availability[iso_d] = per_src
    return availability


REPORT_DISPLAY_LABELS = {
    "starter": "Starter",
    "vet": "Veterinary",
    "incident": "Incidence",
    "stewards": "Stipe",
}


def get_missing_reports_by_date(race_dates: List[str]) -> Dict[str, List[str]]:
    """Returns missing canonical report labels per ISO date using get_date_report_availability."""
    availability = get_date_report_availability(race_dates)
    missing: Dict[str, List[str]] = {}
    for iso_d, per_src in availability.items():
        labels = [
            REPORT_DISPLAY_LABELS[src]
            for src in ("starter", "vet", "incident", "stewards")
            if per_src.get(src, {}).get("source") == "missing"
        ]
        if labels:
            missing[iso_d] = labels
    return missing


def get_missing_meeting_report_files(race_dates: List[str]) -> List[str]:
    """
    Checks at the meeting/upload level whether each of the 4 report types exists for
    the open race_dates:
      - If every open date is already in master_<type>.docx -> present.
      - Else, if at least one unmerged open date has a staged report -> file uploaded (present).
      - Else -> that report file is missing/not uploaded.
    """
    clean_dates = sorted({str(d).strip()[:10] for d in (race_dates or []) if str(d).strip()})
    if not clean_dates:
        return []
    availability = get_date_report_availability(clean_dates)
    missing_files: List[str] = []
    for src in ("starter", "vet", "incident", "stewards"):
        unmerged_dates = [
            d for d in clean_dates if availability.get(d, {}).get(src, {}).get("source") != "master"
        ]
        if not unmerged_dates:
            continue
        has_staged_file = any(
            availability.get(d, {}).get(src, {}).get("source") == "current"
            for d in unmerged_dates
        )
        if not has_staged_file:
            missing_files.append(REPORT_DISPLAY_LABELS[src])
    return missing_files


def _day_ordinal(day_num: int) -> str:
    if 11 <= (day_num % 100) <= 13:
        return f"{day_num}th"
    return f"{day_num}{ {1: 'st', 2: 'nd', 3: 'rd'}.get(day_num % 10, 'th') }"


def _docx_content_elements(doc: docx.document.Document) -> List[Any]:
    """Returns all top-level w:p and w:tbl elements read by btc_rating_model.iter_blocks()."""
    return [
        ch
        for ch in doc.element.body.iterchildren()
        if ch.tag.split("}")[1] in ("p", "tbl")
    ]


def _docx_elements_sha256(els: List[Any]) -> str:
    h = hashlib.sha256()
    for idx, el in enumerate(els):
        h.update(f"{idx}:".encode("utf-8"))
        h.update(etree.tostring(el))
    return h.hexdigest()


_MEETING_HEADING_RE = re.compile(
    r"\b(?:BANGALORE\b.*\bMEETING|WINTER\s+MEETING|SUMMER\s+MEETING)\b", re.I
)
_REPORT_TITLE_HEADING_RE = re.compile(
    r"^(?:STARTER'?S?\s*REMARKS?|VETERINARY\s+(?:EXAMINATION\s+)?REPORT|RACING\s+INCIDENTS?|STIPENDI?A?RY\s+STEWARDS?\s*REPORT|STIPE\s+REPORT)\s*$",
    re.I,
)
_RACE_HEADING_BOLD_RE = re.compile(r"^\s*\d+\s*(?:st|nd|rd|th)?\s*Race\s*:", re.I)


def _is_report_heading_text(text: str) -> bool:
    txt = str(text or "").strip()
    if not txt:
        return False
    if _MEETING_HEADING_RE.search(txt):
        return True
    if re.search(r"\bday\b", txt, re.I) and DAY_RE.search(txt):
        return True
    if _REPORT_TITLE_HEADING_RE.match(txt):
        return True
    if RACE_RE.match(txt) or _RACE_HEADING_BOLD_RE.match(txt):
        return True
    return False


def _bold_heading_paragraph_el(el: Any) -> Any:
    """Marks all runs bold on appended meeting/day/title/race heading paragraphs."""
    if el.tag.split("}")[1] != "p":
        return el
    txt = "".join(t for t in el.xpath(".//w:t/text()"))
    if not _is_report_heading_text(txt):
        return el
    for r in el.findall(f".//{qn('w:r')}"):
        rpr = r.find(qn("w:rPr"))
        if rpr is None:
            rpr = OxmlElement("w:rPr")
            r.insert(0, rpr)
        for tag in ("w:b", "w:bCs"):
            b_el = rpr.find(qn(tag))
            if b_el is None:
                rpr.append(OxmlElement(tag))
            else:
                val_attr = qn("w:val")
                if val_attr in b_el.attrib:
                    del b_el.attrib[val_attr]
    return el


def _append_element_before_sectpr(doc: docx.document.Document, el: Any) -> None:
    body = doc.element.body
    sect_pr = body.find(qn("w:sectPr"))
    if sect_pr is not None:
        sect_pr.addprevious(el)
    else:
        body.append(el)


def _move_staged_incoming_report_to_processed(
    st: StorageBackend,
    ingested_index: Dict[str, Any],
    src: str,
    iso_date: str,
    staged_path: str,
) -> None:
    ft_label = SOURCE_TO_FILETYPE[src]
    for sha, rec in list(ingested_index.items()):
        if not isinstance(rec, dict):
            continue
        if rec.get("status") != "staged" or rec.get("role") != ft_label:
            continue
        rec_dates = rec.get("dates") or []
        if iso_date in rec_dates or rec.get("staged_path") == staged_path:
            s_item = rec.get("storage_item")
            if s_item:
                try:
                    st.move(StorageItem(**s_item), FOLDER_PROCESSED)
                except FileNotFoundError:
                    pass
            rec["status"] = "processed"
            rec["merged_at"] = datetime.now().isoformat()


def _merge_day_reports_into_master(
    race_date_str: str,
    append_missing_no_report: bool,
    on_reports_updated: Optional[Callable[[], None]] = None,
) -> Dict[str, Any]:
    """
    Merges reports for a single race date into master/<type>.docx under full lock,
    backup, duplicate-date check, XML pre/post SHA-256 verification, atomic replace,
    storage.update(), staged cleanup, and incoming -> processed/ archival.
      - append_missing_no_report=False: appends every PRESENT (staged) report type before
        rating; leaves missing types untouched and silent.
      - append_missing_no_report=True: finalizes the date after all races are confirmed,
        writing the bold day heading + no-report line only for types still missing.
    """
    dt = pd.to_datetime(race_date_str, format="%d/%m/%Y", errors="coerce")
    if pd.isna(dt):
        dt = pd.to_datetime(race_date_str, errors="coerce")
    if pd.isna(dt):
        raise ValueError(f"Invalid race_date for master report finalization: {race_date_str!r}")

    target_date = dt.date()
    iso_date = target_date.isoformat()

    with _ingest_lock:
        data_dir = _data_dir()
        arch_dir = _archive_dir()
        master_rep_dir = _master_reports_dir()
        staged_rep_dir = _staged_reports_dir()
        os.makedirs(data_dir, exist_ok=True)
        os.makedirs(master_rep_dir, exist_ok=True)

        lock_path = os.path.join(data_dir, ".reports_master.lock")
        with open(lock_path, "w") as lock_fh:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
            try:
                st = get_storage()
                sync_master_from_storage(st)

                index_path = _ingested_index_path()
                ingested_index: Dict[str, Any] = _read_json(index_path, {})
                if not isinstance(ingested_index, dict):
                    ingested_index = {}

                results: List[Dict[str, Any]] = []
                warnings: List[str] = []
                errors: List[str] = []
                modified_any = False

                for src in ("starter", "vet", "incident", "stewards"):
                    ft_label = SOURCE_TO_FILETYPE[src]
                    canon_name = MASTER_REPORT_CANONICAL[src]
                    master_path = _local_master_report_path(src)
                    staged_path = os.path.join(staged_rep_dir, iso_date, f"{src}.docx")
                    has_staged = os.path.isfile(staged_path)

                    # Pre-rating mode: skip missing types silently without creating/touching master
                    if not append_missing_no_report and not has_staged:
                        results.append({
                            "source": src,
                            "fileType": ft_label,
                            "action": "skipped_missing_report",
                        })
                        continue

                    # Ensure master exists locally before checking/appending (if remote exists)
                    if not os.path.isfile(master_path):
                        remote_master = _find_master_report_item(st, src)
                        if remote_master is not None:
                            tmp_dl = os.path.join(master_rep_dir, f".dl_{src}_{uuid.uuid4().hex}.docx")
                            st.download(remote_master, tmp_dl)
                            os.replace(tmp_dl, master_path)
                        elif st.backend_name == "gdrive":
                            # Drive cannot create new files; only valid if moving an existing incoming .docx
                            moved_staged = False
                            if has_staged:
                                for _, rec in ingested_index.items():
                                    if (
                                        isinstance(rec, dict)
                                        and rec.get("status") == "staged"
                                        and rec.get("role") == ft_label
                                        and iso_date in (rec.get("dates") or [])
                                        and rec.get("storage_item")
                                        and str(rec["storage_item"].get("name", "")).lower().endswith(".docx")
                                    ):
                                        st.move(StorageItem(**rec["storage_item"]), FOLDER_MASTER, new_name=canon_name)
                                        shutil.copy2(staged_path, master_path)
                                        os.remove(staged_path)
                                        rec["status"] = "master_init"
                                        moved_staged = True
                                        modified_any = True
                                        results.append({
                                            "source": src,
                                            "fileType": ft_label,
                                            "action": "initialized_master",
                                            "digest_verified": True,
                                        })
                                        break
                            if not moved_staged:
                                warn_msg = (
                                    f"Skipped {ft_label} master append: master/{canon_name} does not exist on Google Drive "
                                    f"(service account cannot create new Drive files)."
                                )
                                warnings.append(warn_msg)
                                results.append({"source": src, "fileType": ft_label, "action": "skipped_missing_drive_master", "warning": warn_msg})
                            continue

                    has_local_master = os.path.isfile(master_path)
                    if has_local_master:
                        # Backup existing master .docx before any modification
                        backup_dir = os.path.join(arch_dir, "backups")
                        os.makedirs(backup_dir, exist_ok=True)
                        shutil.copy2(
                            master_path,
                            os.path.join(backup_dir, f"{src}_{datetime.now().strftime('%Y%m%d_%H%M%S_%f')}.docx"),
                        )

                        existing_dates = set(extract_report_structure(master_path)[0])
                        if iso_date in existing_dates:
                            if has_staged:
                                warn_msg = (
                                    f"Skipped {ft_label} master append: date {iso_date} already exists in master/{canon_name}."
                                )
                                warnings.append(warn_msg)
                                try:
                                    os.remove(staged_path)
                                except OSError:
                                    pass
                                _move_staged_incoming_report_to_processed(st, ingested_index, src, iso_date, staged_path)
                                results.append({
                                    "source": src,
                                    "fileType": ft_label,
                                    "action": "skipped_existing_date",
                                    "warning": warn_msg,
                                })
                            else:
                                results.append({
                                    "source": src,
                                    "fileType": ft_label,
                                    "action": "already_in_master",
                                })
                            continue

                        master_doc = docx.Document(master_path)
                    else:
                        master_doc = docx.Document()
                    orig_els = _docx_content_elements(master_doc)
                    orig_count = len(orig_els)
                    pre_digest = _docx_elements_sha256(orig_els)

                    if has_staged:
                        staged_doc = docx.Document(staged_path)
                        staged_els = _docx_content_elements(staged_doc)
                        if not staged_els:
                            raise ValueError(f"Staged {ft_label} report for {iso_date} contains no paragraphs or tables.")
                        for el in staged_els:
                            cloned = _bold_heading_paragraph_el(copy.deepcopy(el))
                            _append_element_before_sectpr(master_doc, cloned)
                        action_taken = "appended_report"
                    else:
                        day_heading = (
                            f"Race Day, {target_date.strftime('%A')}, "
                            f"{_day_ordinal(target_date.day)} {target_date.strftime('%B')}, {target_date.year}"
                        )
                        p_day = master_doc.add_paragraph()
                        p_day.add_run(day_heading).bold = True
                        master_doc.add_paragraph(NO_REPORT_LINES.get(src, NO_REPORT_LINE_TEXT))
                        action_taken = "appended_no_report_line"

                    tmp_master = os.path.join(master_rep_dir, f".{src}_{uuid.uuid4().hex}.docx")
                    master_doc.save(tmp_master)
                    gc.collect()

                    # Verify earlier elements 0..orig_count-1 are byte-identical
                    verify_doc = docx.Document(tmp_master)
                    post_els = _docx_content_elements(verify_doc)
                    post_digest = _docx_elements_sha256(post_els[:orig_count])
                    if post_digest != pre_digest or len(post_els) <= orig_count:
                        if os.path.exists(tmp_master):
                            os.remove(tmp_master)
                        raise RuntimeError(
                            f"Master {canon_name} immutability verification failed; aborting append."
                        )

                    # Upload verified temp .docx to storage FIRST; only replace local file if upload succeeds
                    try:
                        remote_master = _find_master_report_item(st, src)
                        if remote_master is not None:
                            st.update(f"{FOLDER_MASTER}/{canon_name}", tmp_master, file_id=remote_master.id)
                        elif st.backend_name != "gdrive":
                            st.update(f"{FOLDER_MASTER}/{canon_name}", tmp_master)
                        else:
                            raise FileNotFoundError(
                                f"Cannot update master/{canon_name} on Google Drive: target file does not exist."
                            )
                    except Exception as upload_err:
                        if os.path.exists(tmp_master):
                            os.remove(tmp_master)
                        err_msg = f"Failed to upload {ft_label} master/{canon_name} to storage: {upload_err}"
                        log_error("REPORTS", f"date={iso_date} type={ft_label} status=FAILED reason={err_msg}")
                        errors.append(err_msg)
                        results.append({
                            "source": src,
                            "fileType": ft_label,
                            "action": "upload_failed",
                            "error": err_msg,
                        })
                        continue

                    os.replace(tmp_master, master_path)

                    if has_staged:
                        try:
                            os.remove(staged_path)
                        except OSError:
                            pass
                        _move_staged_incoming_report_to_processed(st, ingested_index, src, iso_date, staged_path)

                    modified_any = True
                    results.append({
                        "source": src,
                        "fileType": ft_label,
                        "action": action_taken,
                        "orig_blocks": orig_count,
                        "new_blocks": len(post_els),
                        "digest_verified": True,
                        "pre_digest": pre_digest,
                        "post_digest": post_digest,
                    })

                # Clean up empty staged date dir
                day_stage_dir = os.path.join(staged_rep_dir, iso_date)
                if os.path.isdir(day_stage_dir) and not os.listdir(day_stage_dir):
                    try:
                        os.rmdir(day_stage_dir)
                    except OSError:
                        pass

                _atomic_write_json(index_path, ingested_index)

                # Persist warnings to storage_status.json for Admin visibility
                if warnings:
                    status_path = _storage_status_path()
                    prev = _read_json(status_path, {})
                    if not isinstance(prev, dict):
                        prev = {}
                    prev_warnings = prev.get("warnings") if isinstance(prev.get("warnings"), list) else []
                    merged_warnings = list(dict.fromkeys(warnings + prev_warnings))[:25]
                    prev["warnings"] = merged_warnings
                    _atomic_write_json(status_path, prev)

                if modified_any:
                    log_info(
                        "REPORTS",
                        f"date={iso_date} mode={'finalize' if append_missing_no_report else 'pre_rating_append'} results={len(results)} warnings={len(warnings)}",
                    )
                if modified_any and on_reports_updated is not None:
                    on_reports_updated()

                if errors:
                    raise RuntimeError("; ".join(errors))

                return {
                    "success": True,
                    "race_date": iso_date,
                    "modified": modified_any,
                    "warnings": warnings,
                    "results": results,
                }
            finally:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)


def append_day_reports_to_master(
    race_date_str: str,
    on_reports_updated: Optional[Callable[[], None]] = None,
    append_missing_no_report: bool = False,
) -> Dict[str, Any]:
    """
    Before rating runs for a race day: appends every PRESENT (staged) report type
    for race_date_str to its master/<type>.docx. When append_missing_no_report=True,
    writes the bold day heading + 'No ... report available for this date' line for
    any date absent inside an uploaded report file.
    """
    return _merge_day_reports_into_master(
        race_date_str,
        append_missing_no_report=append_missing_no_report,
        on_reports_updated=on_reports_updated,
    )


def archive_ready_race_files(
    storage: Optional[StorageBackend] = None,
) -> int:
    """
    Moves awaiting_reports Current Race files from incoming/current_race to processed/
    once all dates in the file exist in all 4 master reports (no missing reports).
    """
    with _ingest_lock:
        index_path = _ingested_index_path()
        ingested_index: Dict[str, Any] = _read_json(index_path, {})
        if not isinstance(ingested_index, dict):
            return 0
        st: Optional[StorageBackend] = None
        moved = 0
        changed = False
        for sha, rec in list(ingested_index.items()):
            if not isinstance(rec, dict) or rec.get("role") != "RACE" or rec.get("status") != "awaiting_reports":
                continue
            rec_dates = rec.get("dates") or []
            if rec_dates and get_missing_reports_by_date(rec_dates):
                continue
            s_item = rec.get("storage_item")
            if s_item:
                try:
                    if st is None:
                        st = storage or get_storage()
                    st.move(StorageItem(**s_item), FOLDER_PROCESSED)
                    log_info(
                        "INGEST",
                        f"file={rec.get('name')} folder={rec.get('folder') or FOLDER_INCOMING_RACE} "
                        f"type=RACE status=ACCEPTED moved_to={FOLDER_PROCESSED}",
                    )
                except FileNotFoundError:
                    pass
                except Exception as e:
                    log_error(
                        "INGEST",
                        f"file={rec.get('name')} folder={rec.get('folder') or FOLDER_INCOMING_RACE} "
                        f"type=RACE status=ERROR reason=Failed move to processed/: {e}",
                    )
                    continue
            rec["status"] = "processed"
            rec.pop("storage_item", None)
            rec["archived_at"] = datetime.now().isoformat()
            moved += 1
            changed = True
        if changed:
            _atomic_write_json(index_path, ingested_index)
        return moved


def finalize_day_reports_in_master(
    race_date_str: str,
    on_reports_updated: Optional[Callable[[], None]] = None,
) -> Dict[str, Any]:
    """
    When ALL races of a race day are confirmed:
      Appends any still-present staged reports and writes the day heading +
      no-report line for types still missing for race_date_str.
    """
    return _merge_day_reports_into_master(
        race_date_str,
        append_missing_no_report=True,
        on_reports_updated=on_reports_updated,
    )
