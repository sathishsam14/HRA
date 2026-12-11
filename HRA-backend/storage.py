"""
Unified storage layer supporting gdrive and local via STORAGE_BACKEND.

Google Drive rule: service accounts cannot own files, so files().create() is never used;
existing files are updated with files().update() and moved via addParents/removeParents.
"""

from __future__ import annotations

import json
import os
import posixpath
import shutil
import threading
import uuid
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime
from typing import Dict, List, Optional, Sequence, Union


FOLDER_INCOMING_MASTER = "incoming/master"
FOLDER_INCOMING_RACE = "incoming/current_race"
FOLDER_INCOMING_REPORTS: Dict[str, str] = {
    "starter": "incoming/reports/starter",
    "vet": "incoming/reports/veterinary",
    "incident": "incoming/reports/incidence",
    "stewards": "incoming/reports/stipe",
}
FOLDER_MASTER = "master"
FOLDER_PROCESSED = "processed"
FOLDER_ERROR = "error"

ARCHIVE_DEST_FOLDERS = {FOLDER_PROCESSED, FOLDER_ERROR}


@dataclass
class StorageItem:
    """Normalized metadata for a file returned by StorageBackend."""

    id: str
    name: str
    folder: str
    path: str
    size: int = 0
    modified_time: str = ""
    mime_type: str = ""
    parents: List[str] = field(default_factory=list)


def _norm_rel(rel_path: str) -> str:
    cleaned = posixpath.normpath(str(rel_path or "").replace("\\", "/")).strip("/")
    if cleaned in ("", "."):
        return ""
    if cleaned == ".." or cleaned.startswith("../"):
        raise ValueError(f"Unsafe relative storage path: {rel_path!r}")
    return cleaned


def _split_rel(rel_path: str) -> tuple[str, str]:
    norm = _norm_rel(rel_path)
    if not norm:
        raise ValueError("Empty storage path")
    folder, name = posixpath.split(norm)
    return folder, name


def _atomic_local_copy(src: str, dst: str) -> None:
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = f"{dst}.tmp.{uuid.uuid4().hex}"
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)


def _archive_collision_name(name: str) -> str:
    ts = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
    return f"{ts}_{name}"


class StorageBackend(ABC):
    """Abstract storage interface — the only I/O layer used by HRA-backend ingestion & sync."""

    backend_name: str = "base"

    def __init__(self, root: str):
        self.root = root

    @abstractmethod
    def list(self, folder: str) -> List[StorageItem]:
        """Lists non-hidden files directly inside the given relative folder."""

    @abstractmethod
    def download(self, item: Union[StorageItem, str], local_dest: str) -> str:
        """Downloads a storage item (or relative path) into local_dest atomically."""

    @abstractmethod
    def update(self, target_rel_path: str, local_src: str, file_id: Optional[str] = None) -> StorageItem:
        """Updates the contents of an existing file (never calls Drive files().create())."""

    @abstractmethod
    def move(self, item: StorageItem, dest_folder: str, new_name: Optional[str] = None) -> StorageItem:
        """Moves an existing file to dest_folder (optionally renaming it)."""

    def find_file(self, folder: str, names: Union[str, Sequence[str]]) -> Optional[StorageItem]:
        """Finds the first matching file by case-insensitive filename inside folder."""
        candidates = [names] if isinstance(names, str) else list(names)
        lower_targets = [c.lower() for c in candidates]
        items = self.list(folder)
        by_lower = {it.name.lower(): it for it in items}
        for t in lower_targets:
            if t in by_lower:
                return by_lower[t]
        return None

    def exists(self, rel_path: str) -> bool:
        folder, name = _split_rel(rel_path)
        return self.find_file(folder, name) is not None


class LocalStorage(StorageBackend):
    """Local filesystem storage rooted at STORAGE_ROOT."""

    backend_name = "local"

    def _abs_folder(self, folder: str) -> str:
        norm = _norm_rel(folder)
        target = os.path.abspath(os.path.join(self.root, norm)) if norm else os.path.abspath(self.root)
        root_abs = os.path.abspath(self.root)
        if target != root_abs and not target.startswith(root_abs + os.sep):
            raise ValueError(f"Path escapes STORAGE_ROOT: {folder!r}")
        return target

    def _abs_file(self, rel_path: str) -> str:
        folder, name = _split_rel(rel_path)
        return os.path.join(self._abs_folder(folder), name)

    def list(self, folder: str) -> List[StorageItem]:
        folder_norm = _norm_rel(folder)
        abs_dir = self._abs_folder(folder_norm)
        if not os.path.isdir(abs_dir):
            return []

        items: List[StorageItem] = []
        for entry in sorted(os.scandir(abs_dir), key=lambda e: e.name.lower()):
            if entry.name.startswith(".") or not entry.is_file():
                continue
            stat = entry.stat()
            rel = posixpath.join(folder_norm, entry.name) if folder_norm else entry.name
            items.append(
                StorageItem(
                    id=rel,
                    name=entry.name,
                    folder=folder_norm,
                    path=rel,
                    size=stat.st_size,
                    modified_time=datetime.fromtimestamp(stat.st_mtime).isoformat(),
                )
            )
        return items

    def download(self, item: Union[StorageItem, str], local_dest: str) -> str:
        rel = item.path if isinstance(item, StorageItem) else _norm_rel(item)
        src = self._abs_file(rel)
        if not os.path.isfile(src):
            raise FileNotFoundError(f"Local storage file not found: {rel}")
        _atomic_local_copy(src, local_dest)
        return local_dest

    def update(self, target_rel_path: str, local_src: str, file_id: Optional[str] = None) -> StorageItem:
        if not os.path.isfile(local_src):
            raise FileNotFoundError(f"Local source file not found: {local_src}")
        rel = _norm_rel(file_id or target_rel_path)
        folder, name = _split_rel(rel)
        dst = self._abs_file(rel)
        _atomic_local_copy(local_src, dst)
        stat = os.stat(dst)
        return StorageItem(
            id=rel,
            name=name,
            folder=folder,
            path=rel,
            size=stat.st_size,
            modified_time=datetime.fromtimestamp(stat.st_mtime).isoformat(),
        )

    def move(self, item: StorageItem, dest_folder: str, new_name: Optional[str] = None) -> StorageItem:
        dest_norm = _norm_rel(dest_folder)
        target_name = new_name or item.name
        src_abs = self._abs_file(item.path)
        if not os.path.isfile(src_abs):
            raise FileNotFoundError(f"Local source file not found for move: {item.path}")

        dest_dir = self._abs_folder(dest_norm)
        os.makedirs(dest_dir, exist_ok=True)
        dest_abs = os.path.join(dest_dir, target_name)

        if dest_norm in ARCHIVE_DEST_FOLDERS and os.path.exists(dest_abs):
            target_name = _archive_collision_name(target_name)
            dest_abs = os.path.join(dest_dir, target_name)

        shutil.move(src_abs, dest_abs)
        stat = os.stat(dest_abs)
        new_rel = posixpath.join(dest_norm, target_name) if dest_norm else target_name
        return StorageItem(
            id=new_rel,
            name=target_name,
            folder=dest_norm,
            path=new_rel,
            size=stat.st_size,
            modified_time=datetime.fromtimestamp(stat.st_mtime).isoformat(),
        )


class GDriveStorage(StorageBackend):
    """
    Google Drive storage rooted at STORAGE_ROOT (Drive root folder ID).
    Never calls files().create() anywhere because service accounts cannot own Drive files.
    """

    backend_name = "gdrive"

    def __init__(self, root: str):
        super().__init__((root or "").strip())
        if not self.root:
            raise ValueError("STORAGE_ROOT (Google Drive root folder ID) is required when STORAGE_BACKEND=gdrive")
        self._folder_cache: Dict[str, str] = {"": self.root}
        self._lock = threading.Lock()
        self._service_local = threading.local()

    def _load_credentials(self):
        from google.oauth2 import service_account

        scopes = ["https://www.googleapis.com/auth/drive"]
        raw = (
            os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON")
            or os.getenv("GOOGLE_APPLICATION_CREDENTIALS")
            or ""
        ).strip()
        if not raw:
            raise ValueError(
                "GOOGLE_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS is required for STORAGE_BACKEND=gdrive"
            )
        if raw.startswith("{"):
            info = json.loads(raw)
            return service_account.Credentials.from_service_account_info(info, scopes=scopes)
        return service_account.Credentials.from_service_account_file(raw, scopes=scopes)

    def _service(self):
        from googleapiclient.discovery import build

        svc = getattr(self._service_local, "svc", None)
        if svc is None:
            creds = self._load_credentials()
            svc = build("drive", "v3", credentials=creds, cache_discovery=False)
            self._service_local.svc = svc
        return svc

    def _resolve_folder_id(self, folder: str) -> Optional[str]:
        norm = _norm_rel(folder)
        if not norm:
            return self.root
        with self._lock:
            if norm in self._folder_cache:
                return self._folder_cache[norm]

        svc = self._service()
        cur_id = self.root
        built_parts: List[str] = []
        for segment in norm.split("/"):
            built_parts.append(segment)
            partial = "/".join(built_parts)
            with self._lock:
                cached = self._folder_cache.get(partial)
            if cached:
                cur_id = cached
                continue

            escaped = segment.replace("'", "\\'")
            q = (
                f"'{cur_id}' in parents and "
                f"mimeType = 'application/vnd.google-apps.folder' and "
                f"name = '{escaped}' and trashed = false"
            )
            resp = (
                svc.files()
                .list(
                    q=q,
                    spaces="drive",
                    fields="files(id,name)",
                    pageSize=10,
                    supportsAllDrives=True,
                    includeItemsFromAllDrives=True,
                )
                .execute()
            )
            matches = resp.get("files", [])
            if not matches:
                return None
            cur_id = matches[0]["id"]
            with self._lock:
                self._folder_cache[partial] = cur_id
        return cur_id

    def list(self, folder: str) -> List[StorageItem]:
        folder_norm = _norm_rel(folder)
        folder_id = self._resolve_folder_id(folder_norm)
        if not folder_id:
            return []

        svc = self._service()
        q = (
            f"'{folder_id}' in parents and "
            f"mimeType != 'application/vnd.google-apps.folder' and "
            f"trashed = false"
        )
        items: List[StorageItem] = []
        page_token: Optional[str] = None
        while True:
            resp = (
                svc.files()
                .list(
                    q=q,
                    spaces="drive",
                    fields="nextPageToken,files(id,name,size,mimeType,modifiedTime,parents)",
                    pageSize=100,
                    pageToken=page_token,
                    supportsAllDrives=True,
                    includeItemsFromAllDrives=True,
                )
                .execute()
            )
            for f in resp.get("files", []):
                name = f.get("name", "")
                if not name or name.startswith("."):
                    continue
                rel = posixpath.join(folder_norm, name) if folder_norm else name
                items.append(
                    StorageItem(
                        id=f["id"],
                        name=name,
                        folder=folder_norm,
                        path=rel,
                        size=int(f.get("size") or 0),
                        modified_time=str(f.get("modifiedTime") or ""),
                        mime_type=str(f.get("mimeType") or ""),
                        parents=list(f.get("parents") or [folder_id]),
                    )
                )
            page_token = resp.get("nextPageToken")
            if not page_token:
                break
        return sorted(items, key=lambda x: x.name.lower())

    def download(self, item: Union[StorageItem, str], local_dest: str) -> str:
        from googleapiclient.http import MediaIoBaseDownload

        if isinstance(item, StorageItem):
            file_id = item.id
            label = item.path
        else:
            folder, name = _split_rel(item)
            found = self.find_file(folder, name)
            if not found:
                raise FileNotFoundError(f"Google Drive file not found: {item}")
            file_id = found.id
            label = found.path

        svc = self._service()
        request = svc.files().get_media(fileId=file_id, supportsAllDrives=True)
        os.makedirs(os.path.dirname(local_dest), exist_ok=True)
        tmp = f"{local_dest}.tmp.{uuid.uuid4().hex}"
        with open(tmp, "wb") as fh:
            downloader = MediaIoBaseDownload(fh, request)
            done = False
            while not done:
                _, done = downloader.next_chunk()
        if not os.path.isfile(tmp):
            raise RuntimeError(f"Failed to download Google Drive file: {label}")
        os.replace(tmp, local_dest)
        return local_dest

    def update(self, target_rel_path: str, local_src: str, file_id: Optional[str] = None) -> StorageItem:
        from googleapiclient.http import MediaFileUpload

        if not os.path.isfile(local_src):
            raise FileNotFoundError(f"Local source file not found: {local_src}")

        folder, name = _split_rel(target_rel_path)
        fid = file_id
        if not fid:
            existing = self.find_file(folder, name)
            if not existing:
                raise FileNotFoundError(
                    f"Cannot update '{target_rel_path}' on Google Drive: target file does not exist and "
                    "service accounts cannot call files().create()."
                )
            fid = existing.id

        svc = self._service()
        media = MediaFileUpload(local_src, resumable=True)
        updated = (
            svc.files()
            .update(
                fileId=fid,
                media_body=media,
                supportsAllDrives=True,
                fields="id,name,size,mimeType,modifiedTime,parents",
            )
            .execute()
        )
        return StorageItem(
            id=updated["id"],
            name=updated.get("name", name),
            folder=folder,
            path=posixpath.join(folder, updated.get("name", name)) if folder else updated.get("name", name),
            size=int(updated.get("size") or os.path.getsize(local_src)),
            modified_time=str(updated.get("modifiedTime") or ""),
            mime_type=str(updated.get("mimeType") or ""),
            parents=list(updated.get("parents") or []),
        )

    def move(self, item: StorageItem, dest_folder: str, new_name: Optional[str] = None) -> StorageItem:
        dest_norm = _norm_rel(dest_folder)
        dest_id = self._resolve_folder_id(dest_norm)
        if not dest_id:
            raise FileNotFoundError(
                f"Destination Google Drive folder '{dest_norm}' does not exist under STORAGE_ROOT={self.root}"
            )

        remove_parents = ",".join(item.parents) if item.parents else ""
        if not remove_parents:
            src_id = self._resolve_folder_id(item.folder)
            if src_id:
                remove_parents = src_id

        body = {"name": new_name} if new_name and new_name != item.name else {}
        svc = self._service()
        updated = (
            svc.files()
            .update(
                fileId=item.id,
                addParents=dest_id,
                removeParents=remove_parents,
                body=body or None,
                supportsAllDrives=True,
                fields="id,name,size,mimeType,modifiedTime,parents",
            )
            .execute()
        )
        final_name = updated.get("name", new_name or item.name)
        new_rel = posixpath.join(dest_norm, final_name) if dest_norm else final_name
        return StorageItem(
            id=updated["id"],
            name=final_name,
            folder=dest_norm,
            path=new_rel,
            size=int(updated.get("size") or item.size),
            modified_time=str(updated.get("modifiedTime") or ""),
            mime_type=str(updated.get("mimeType") or item.mime_type),
            parents=list(updated.get("parents") or [dest_id]),
        )


def get_storage() -> StorageBackend:
    """Builds the active StorageBackend strictly from STORAGE_BACKEND and STORAGE_ROOT."""
    backend = (os.getenv("STORAGE_BACKEND") or "local").strip().lower()
    if backend == "gdrive":
        root = (os.getenv("STORAGE_ROOT") or os.getenv("GDRIVE_ROOT_FOLDER_ID") or "").strip()
        return GDriveStorage(root)
    if backend == "local":
        base_dir = os.path.dirname(os.path.abspath(__file__))
        root = (os.getenv("STORAGE_ROOT") or os.path.join(base_dir, "storage")).strip()
        return LocalStorage(root)
    raise ValueError(f"Unsupported STORAGE_BACKEND: {backend!r} (expected gdrive or local)")
