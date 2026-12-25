"""
Handles file I/O — saving uploads to disk, binding them to their owner, and
reading them back into Pandas.

Swap this module when moving from local files to object storage / database
without touching the calculation or route layers.

On-disk layout
--------------
For one upload with id ``ab12…`` three files may exist in ``UPLOAD_DIR``::

    ab12….csv               the raw uploaded bytes
    ab12….mapping.json      the user-confirmed {raw_column: canonical_field} map
    ab12….meta.json         owner + original filename + upload timestamp

Ownership (security)
--------------------
``file_id`` is an unguessable UUID4 hex, but "unguessable" is not
"authorised": any signed-in user who obtained someone else's id could
otherwise read that shop's entire sales ledger and download their P&L.
So the uploader's identity is written to the ``.meta.json`` sidecar at
upload time and ``assert_owner()`` is called on **every** later read. A
mismatch (or a missing sidecar) raises ``PermissionError``, which the route
layer converts to a 404 — deliberately not a 403, so the response never
confirms that some other user's file exists.

Durable storage and local cache
-------------------------------
``UPLOAD_DIR`` is only a short-lived cache. When the user confirms a mapping,
the upload route persists the raw bytes to Cloudflare R2 and the metadata +
mapping to D1 (see ``cloud_storage``). On this host, ``assert_owner()`` is the
gate that also restores a saved upload into ``UPLOAD_DIR`` when the local copy
is gone — after a Render restart, a TTL sweep, or on a different device —
before any downstream reader touches the file. Local-only mode (Cloudflare not
configured) keeps the pre-cloud behaviour: uploads live in ``UPLOAD_DIR`` and
expire with it.

Cleanup strategy
----------------
Local files are NOT deleted right after the first successful ``/process`` or
``/analytics`` call, because the dashboard re-fetches the same ``file_id``
whenever the user changes a filter (see ``Dashboard.jsx``). Instead a TTL
sweep (``sweep_expired_uploads``) removes local cache copies older than
``UPLOAD_TTL_MINUTES``. It runs once at app startup and on a background
interval (see ``app/main.py``). This sweep is cache housekeeping only:
saved uploads in R2/D1 are never auto-deleted by TTL, and deleting a saved
upload (or the account) is the only way their bytes are freed.
"""

import csv
import json
import logging
import re
import time
import uuid
from pathlib import Path

import pandas as pd

from app.core.config import UPLOAD_DIR, UPLOAD_TTL_MINUTES
from app.services import cloud_storage

logger = logging.getLogger("senova.uploads")

# ── file_id format ──────────────────────────────────────────────────────────
# Every id we generate is ``uuid4().hex`` — exactly 32 lowercase hex chars.
# Validating against that shape *before* touching the filesystem means a
# hostile value ("../../.env", a 10 MB string, a null byte) is rejected at
# the door rather than relying on later path handling to be safe.
_FILE_ID_PATTERN = re.compile(r"^[0-9a-f]{32}$")


def validate_file_id(file_id: str) -> str:
    """
    Return ``file_id`` unchanged if it matches our generated id format.

    Raises ``ValueError`` otherwise. Called at the start of every public
    function in this module, so no caller can accidentally skip it.
    """
    if not isinstance(file_id, str) or not _FILE_ID_PATTERN.match(file_id):
        raise ValueError("Malformed file id.")
    return file_id


def _ensure_upload_dir() -> Path:
    """Create ``UPLOAD_DIR`` on first use and return its absolute path."""
    Path(UPLOAD_DIR).mkdir(parents=True, exist_ok=True)
    return Path(UPLOAD_DIR).resolve()


# ── Writing ─────────────────────────────────────────────────────────────────


def save_upload(file_bytes: bytes, original_filename: str, owner: str) -> str:
    """
    Persist an uploaded file plus its ownership metadata.

    ``owner`` is the caller's verified identity (Firebase email or uid, from
    ``get_current_user``). It is stored alongside the file so every later
    read can be authorised — see the module docstring.

    Returns the generated ``file_id`` that the rest of the system uses as a
    lookup key.
    """
    file_id = uuid.uuid4().hex
    # Only the extension is taken from the user-supplied filename; the name
    # itself is never used to build a path, so a crafted filename cannot
    # escape the upload directory.
    ext = Path(original_filename).suffix.lower()
    dest = _ensure_upload_dir() / f"{file_id}{ext}"
    dest.write_bytes(file_bytes)

    _write_meta(
        file_id,
        {
            "owner": owner,
            # Kept for display only (report headers, PDF filename). Truncated
            # so an absurdly long name can't bloat the sidecar.
            "original_filename": Path(original_filename).name[:200],
            "uploaded_at": time.time(),
        },
    )
    return file_id


def _write_meta(file_id: str, meta: dict) -> None:
    """Write the ``.meta.json`` sidecar (owner, original filename, timestamp)."""
    _meta_path(file_id).write_text(json.dumps(meta), encoding="utf-8")


def save_column_mapping(file_id: str, mapping: dict[str, str]) -> None:
    """
    Persist the user-confirmed ``{raw_column: canonical_field}`` mapping so
    subsequent reads of this file (different filters, PDF export, detailed
    ledger, …) don't need the frontend to resend it every time.
    """
    validate_file_id(file_id)
    _mapping_path(file_id).write_text(json.dumps(mapping), encoding="utf-8")


# ── Path helpers ────────────────────────────────────────────────────────────


def _resolve_path(file_id: str) -> Path:
    """
    Find the raw data file on disk for ``file_id``.

    Matches on ``Path.stem`` rather than joining a user string onto a
    directory, so the sidecars (``{id}.mapping``/``{id}.meta`` stems) are
    never mistaken for the data file. Raises ``FileNotFoundError`` when
    nothing matches.
    """
    validate_file_id(file_id)
    upload_dir = _ensure_upload_dir()
    for candidate in upload_dir.iterdir():
        if candidate.is_file() and candidate.stem == file_id:
            return candidate
    raise FileNotFoundError(f"No uploaded file found for id '{file_id}'.")


def _mapping_path(file_id: str) -> Path:
    """Sidecar JSON storing the user-confirmed column mapping for a file."""
    return _ensure_upload_dir() / f"{validate_file_id(file_id)}.mapping.json"


def _registry_path(file_id: str) -> Path:
    """Sidecar JSON storing the extra columns registry for a file."""
    return _ensure_upload_dir() / f"{validate_file_id(file_id)}.registry.json"


def save_extra_registry(file_id: str, registry: dict) -> None:
    """Persist the per-file extra columns registry."""
    validate_file_id(file_id)
    _registry_path(file_id).write_text(json.dumps(registry), encoding="utf-8")


def load_extra_registry(file_id: str) -> dict | None:
    """Return the per-file extra columns registry, or None if not found."""
    path = _registry_path(file_id)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except (json.JSONDecodeError, OSError):
        return None


def _meta_path(file_id: str) -> Path:
    """Sidecar JSON storing owner + original filename for a file."""
    return _ensure_upload_dir() / f"{validate_file_id(file_id)}.meta.json"


def _aicache_path(file_id: str) -> Path:
    """
    Sidecar JSON storing cached Gemini column verdicts for a file.

    Lives here, alongside the other sidecars, because this module owns the
    on-disk layout. ``sweep_expired_uploads`` needs no change for it: the sweep
    removes *every* file in ``UPLOAD_DIR`` past the TTL window, sidecars
    included, and this sits in the same directory with its own mtime.
    """
    return _ensure_upload_dir() / f"{validate_file_id(file_id)}.aicache.json"


# ── Reading ─────────────────────────────────────────────────────────────────


def load_upload_meta(file_id: str) -> dict | None:
    """Return the parsed ``.meta.json`` sidecar, or ``None`` if it's missing/corrupt."""
    path = _meta_path(file_id)
    if not path.exists():
        return None
    try:
        meta = json.loads(path.read_text(encoding="utf-8"))
        return meta if isinstance(meta, dict) else None
    except (json.JSONDecodeError, OSError):
        return None


def _owners_match(stored: str | None, caller: str | None) -> bool:
    """Case/whitespace-insensitive identity comparison for ownership checks."""
    return bool(stored) and bool(caller) and (
        cloud_storage.normalize_owner(stored) == cloud_storage.normalize_owner(caller)
    )


def _restore_from_cloud(file_id: str, owner: str) -> bool:
    """
    Materialise a saved upload from Cloudflare R2 + D1 into the local temp dir.

    Called when this process has no local copy (Render restarted, local TTL
    sweep removed the cache, or the user opened a saved upload on another
    device). Only uploads owned by ``owner`` are ever fetched. Returns False on
    missing/foreign files or a cloud failure so callers can keep translating
    everything to a single 404.
    """
    if not cloud_storage.cloud_enabled():
        return False
    try:
        upload = cloud_storage.get_upload(owner, file_id)
        if not upload:
            return False
        data = cloud_storage.download_upload_bytes(upload)
        if data is None:
            return False

        upload_dir = _ensure_upload_dir()
        ext = str(upload.get("ext") or Path(upload.get("filename") or "").suffix or "").lower()
        if ext not in {".csv", ".xlsx"}:
            ext = Path(upload.get("filename") or "upload.csv").suffix.lower()
        if ext not in {".csv", ".xlsx"}:
            ext = ".csv"
        (upload_dir / f"{file_id}{ext}").write_bytes(data)

        _write_meta(
            file_id,
            {
                "owner": cloud_storage.normalize_owner(owner),
                "original_filename": upload.get("filename") or "upload",
                "uploaded_at": upload.get("uploaded_at") or time.time(),
                "restored_from_cloud": True,
            },
        )
        mapping = upload.get("mapping")
        if isinstance(mapping, dict):
            _mapping_path(file_id).write_text(json.dumps(mapping), encoding="utf-8")
        registry = upload.get("registry")
        if isinstance(registry, dict):
            _registry_path(file_id).write_text(json.dumps(registry), encoding="utf-8")
        logger.info("Restored upload %s from Cloudflare storage.", file_id)
        return True
    except (cloud_storage.CloudStorageError, OSError) as exc:
        logger.warning("Could not restore upload %s from Cloudflare storage: %s", file_id, exc)
        return False


def assert_owner(file_id: str, owner: str) -> None:
    """
    Authorise ``owner`` to read ``file_id``, restoring a saved upload if this
    process no longer has it on local disk.

    Raises ``PermissionError`` when the ownership sidecar is missing and the
    file isn't a saved upload of this caller (an orphaned or pre-upgrade
    local file — treated as not-yours by default) or names a different user.
    Route handlers translate this to a 404 so the API never reveals whether
    another user's file exists.
    """
    meta = load_upload_meta(file_id)
    if meta is not None:
        if not _owners_match(meta.get("owner"), owner):
            raise PermissionError("This file does not belong to the current user.")
        try:
            _resolve_path(file_id)
            return
        except FileNotFoundError:
            # Sidecar survived but raw bytes are gone — try the durable copy.
            if _restore_from_cloud(file_id, owner):
                return
            raise PermissionError("This file does not belong to the current user.")

    if _restore_from_cloud(file_id, owner):
        return
    raise PermissionError("This file does not belong to the current user.")


def read_upload_bytes(file_id: str) -> bytes:
    """Raw bytes of a locally cached upload (after assert_owner has passed)."""
    return _resolve_path(file_id).read_bytes()


def load_column_mapping(file_id: str) -> dict[str, str] | None:
    """Return the previously confirmed column mapping, or ``None`` if never confirmed."""
    path = _mapping_path(file_id)
    if not path.exists():
        return None
    try:
        mapping = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    # Defensive shape check: a hand-edited or truncated sidecar must not be
    # able to feed non-string values into the DataFrame rename step.
    if not isinstance(mapping, dict):
        return None
    return {str(k): str(v) for k, v in mapping.items()}


def get_original_filename(file_id: str, fallback: str | None = None) -> str:
    """
    Best-effort original filename for a stored upload, for display in report
    headers and the PDF title. Prefers the name recorded in the metadata
    sidecar, then the on-disk name, then ``fallback``.
    """
    try:
        validate_file_id(file_id)
    except ValueError:
        return fallback or "upload"

    meta = load_upload_meta(file_id)
    if meta and meta.get("original_filename"):
        return str(meta["original_filename"])
    try:
        return _resolve_path(file_id).name
    except FileNotFoundError:
        return fallback or file_id


def get_file_mtime(file_id: str) -> float:
    """
    Last-modified timestamp of the raw data file.

    Used as part of the normalised-DataFrame cache key so a re-uploaded or
    re-written file can never serve stale cached analytics.
    """
    return _resolve_path(file_id).stat().st_mtime


def _sniff_delimiter(path: Path) -> str:
    """Detect the CSV delimiter from a small sample. Falls back to comma."""
    try:
        with open(path, "r", encoding="utf-8-sig", errors="replace") as f:
            sample = f.read(2048)
        if not sample.strip():
            return ","
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
        return dialect.delimiter
    except csv.Error:
        return ","


def read_to_dataframe(file_id: str) -> pd.DataFrame:
    """
    Read the previously uploaded file into a Pandas DataFrame.
    Supports ``.csv`` and ``.xlsx``.

    For CSV: auto-detects the delimiter (``,`` ``;`` tab ``|``) and tries
    ``utf-8-sig`` first, then ``latin-1`` as a fallback for non-ASCII data
    exported by older Windows POS software.
    """
    path = _resolve_path(file_id)

    if path.suffix == ".csv":
        sep = _sniff_delimiter(path)
        try:
            # Read source cells as text first. This preserves IDs such as
            # "00123" and avoids irreversible identifier mangling before the
            # deterministic column classifier has decided how a column is used.
            df = pd.read_csv(path, sep=sep, encoding="utf-8-sig", engine="python", dtype=str)
        except UnicodeDecodeError:
            df = pd.read_csv(path, sep=sep, encoding="latin-1", engine="python", dtype=str)
    elif path.suffix == ".xlsx":
        # Keep workbook identifiers as objects, then restore Excel's explicit
        # zero-padding display format (e.g. numeric 101 with format 00000 ->
        # "00101"). Pandas alone discards that formatting, which silently
        # changes IDs before the column classifier sees them.
        df = pd.read_excel(path, engine="openpyxl", dtype=object)
        try:
            from openpyxl import load_workbook

            workbook = load_workbook(path, read_only=False, data_only=True)
            worksheet = workbook.active
            for column_index, header in enumerate(df.columns, start=1):
                for row_index in range(2, len(df) + 2):
                    cell = worksheet.cell(row=row_index, column=column_index)
                    number_format = (cell.number_format or "").split(";")[0].strip()
                    if (
                        isinstance(cell.value, (int, float))
                        and not isinstance(cell.value, bool)
                        and float(cell.value).is_integer()
                        and re.fullmatch(r"0{2,}", number_format)
                    ):
                        df.iat[row_index - 2, column_index - 1] = str(int(cell.value)).zfill(len(number_format))
            workbook.close()
        except Exception:
            # A malformed style table must not block a valid workbook upload.
            # The underlying value remains available even if display padding
            # could not be recovered.
            pass
    else:
        raise ValueError(f"Unsupported file extension: {path.suffix}")

    return df


# ── Deletion ────────────────────────────────────────────────────────────────


def cleanup(file_id: str) -> None:
    """Remove an upload and all sidecars (mapping, metadata, AI cache, and extra registry)."""
    try:
        path = _resolve_path(file_id)
    except (FileNotFoundError, ValueError):
        pass
    else:
        if path.exists():
            path.unlink()

    for sidecar in (_mapping_path(file_id), _meta_path(file_id), _aicache_path(file_id), _registry_path(file_id)):
        if sidecar.exists():
            sidecar.unlink()


def cleanup_owner_local(owner: str) -> int:
    """
    Remove locally cached uploads (data + sidecars) owned by ``owner``.

    Used after account deletion; persistent R2/D1 data is removed separately.
    Best-effort: malformed or unreadable sidecars are skipped.
    """
    upload_dir = _ensure_upload_dir()
    removed = 0
    for meta_file in upload_dir.glob("*.meta.json"):
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(meta, dict) or not _owners_match(meta.get("owner"), owner):
            continue
        file_id = meta_file.name[: -len(".meta.json")]
        try:
            validate_file_id(file_id)
            cleanup(file_id)
            removed += 1
        except (ValueError, OSError):
            continue
    return removed


def sweep_expired_uploads() -> int:
    """
    Delete every locally cached file in ``UPLOAD_DIR`` older than
    ``UPLOAD_TTL_MINUTES`` (data files and sidecars alike, since they share the
    same mtime window).

    This sweep is local-cache housekeeping only: uploads saved to Cloudflare
    R2 + D1 are never auto-deleted by TTL. If a saved upload is reopened after
    its local cache copy was swept, ``assert_owner`` restores it on demand.

    Returns the number of files removed. Safe to call repeatedly (startup +
    periodic timer) — never raises on individual file errors, so one locked
    or mid-write file can't abort the whole sweep.
    """
    upload_dir = _ensure_upload_dir()
    ttl_seconds = UPLOAD_TTL_MINUTES * 60
    now = time.time()
    removed = 0

    for candidate in upload_dir.iterdir():
        if not candidate.is_file():
            continue
        try:
            if now - candidate.stat().st_mtime > ttl_seconds:
                candidate.unlink()
                removed += 1
        except OSError:
            # Removed concurrently or locked by another process — skip it.
            continue

    return removed
