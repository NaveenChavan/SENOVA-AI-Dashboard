"""
Cloudflare persistent storage — R2 (raw upload bytes) + D1 (metadata).

Why this exists
---------------
Render's free instance has an ephemeral disk, so uploads written to
``temp_uploads/`` vanish on every restart/redeploy and are swept after
``UPLOAD_TTL_MINUTES``. This module is the durable home for the data the
dashboard needs to survive a closed tab, a Render spin-down or a switch to
another device:

* **R2** — the raw uploaded CSV/XLSX bytes under private keys
  ``uploads/<sha256(owner)>/<file_id><ext>``. The email itself never appears
  in an object key.
* **D1** — one row per upload (owner, filename, size, R2 key, confirmed
  mapping, extra-column registry, upload timestamp) plus remembered column
  mappings, both keyed by the verified email identity from
  ``get_current_user``.

Quota
-----
``STORAGE_QUOTA_MB`` (default 25 MiB) is enforced per normalised account
email in the database: a new upload is inserted only when the sum of the
account's existing raw upload sizes plus the new file fits. There is no
automatic deletion — users free space by deleting saved uploads explicitly or
by deleting their account.

Access model
------------
Only the Render backend talks to Cloudflare; credentials live in backend env
vars and never reach the frontend. Callers must already have been authorised
by ``get_current_user`` before any function here is called.
"""

from __future__ import annotations

import hashlib
import json
import logging
import mimetypes
import threading
import time
from pathlib import Path
from typing import Any

import boto3
import httpx
from botocore.config import Config as BotoConfig
from botocore.exceptions import ClientError

from app.core.config import (
    CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN,
    CLOUDFLARE_D1_DATABASE_ID,
    CLOUDFLARE_R2_ACCESS_KEY_ID,
    CLOUDFLARE_R2_BUCKET,
    CLOUDFLARE_R2_ENDPOINT,
    CLOUDFLARE_R2_SECRET_ACCESS_KEY,
    CLOUD_STORAGE_ENABLED,
    STORAGE_QUOTA_MB,
)

logger = logging.getLogger("senova.storage")

_D1_TIMEOUT_SECONDS = 20.0
_SCHEMA_LOCK = threading.Lock()
_SCHEMA_READY = False
_S3_CLIENT = None
_S3_LOCK = threading.Lock()


class CloudStorageError(RuntimeError):
    """Any failure talking to Cloudflare R2 / D1 (or missing configuration)."""


class QuotaExceededError(CloudStorageError):
    """A write would push the account over its per-email storage limit."""

    def __init__(self, used_bytes: int, limit_bytes: int, required_bytes: int):
        self.used_bytes = int(used_bytes)
        self.limit_bytes = int(limit_bytes)
        self.required_bytes = int(required_bytes)
        self.available_bytes = max(0, self.limit_bytes - self.used_bytes)
        super().__init__(
            f"Storage limit reached: {self.used_bytes} of {self.limit_bytes} bytes used."
        )


def cloud_enabled() -> bool:
    """True only when the feature flag and every Cloudflare credential exist."""
    return bool(
        CLOUD_STORAGE_ENABLED
        and CLOUDFLARE_ACCOUNT_ID
        and CLOUDFLARE_API_TOKEN
        and CLOUDFLARE_D1_DATABASE_ID
        and CLOUDFLARE_R2_BUCKET
        and CLOUDFLARE_R2_ACCESS_KEY_ID
        and CLOUDFLARE_R2_SECRET_ACCESS_KEY
    )


def _require_enabled() -> None:
    if not cloud_enabled():
        raise CloudStorageError("Cloud storage is not configured.")


def normalize_owner(owner: str) -> str:
    """Canonical account identity used for quota and ownership checks."""
    return str(owner or "").strip().lower()


def owner_hash(owner: str) -> str:
    """Non-reversible owner key used in R2 object paths."""
    return hashlib.sha256(normalize_owner(owner).encode("utf-8")).hexdigest()


def quota_limit_bytes() -> int:
    return max(1, STORAGE_QUOTA_MB) * 1024 * 1024


def format_mb(num_bytes: int) -> str:
    """Compact human label used in user-facing quota errors (25 MiB → 25 MB)."""
    mb = num_bytes / (1024 * 1024)
    if mb >= 10:
        return f"{mb:.1f} MB".replace(".0 MB", " MB")
    return f"{mb:.2f} MB"


def _r2_key(owner: str, file_id: str, ext: str) -> str:
    return f"uploads/{owner_hash(owner)}/{file_id}{ext}"


# ── D1 (metadata) ──────────────────────────────────────────────────────────


def _d1_url() -> str:
    return (
        "https://api.cloudflare.com/client/v4/accounts/"
        f"{CLOUDFLARE_ACCOUNT_ID}/d1/database/{CLOUDFLARE_D1_DATABASE_ID}/query"
    )


def _d1_query(sql: str, params: list[Any] | None = None) -> tuple[list[dict], dict]:
    """Run one parameterised SQL statement against D1 and return (rows, meta)."""
    _require_enabled()
    headers = {
        "Authorization": f"Bearer {CLOUDFLARE_API_TOKEN}",
        "Content-Type": "application/json",
    }
    payload = {"sql": sql, "params": list(params or [])}
    try:
        response = httpx.post(
            _d1_url(), json=payload, headers=headers, timeout=_D1_TIMEOUT_SECONDS
        )
    except httpx.HTTPError as exc:
        raise CloudStorageError(f"Cloudflare D1 request failed: {exc}") from exc

    try:
        body = response.json()
    except ValueError as exc:
        raise CloudStorageError(
            f"Cloudflare D1 returned a non-JSON response (HTTP {response.status_code})."
        ) from exc

    errors = body.get("errors") or []
    if response.status_code >= 400 or not body.get("success"):
        message = "; ".join(str(e.get("message", e)) for e in errors) or (
            f"HTTP {response.status_code}"
        )
        raise CloudStorageError(f"Cloudflare D1 error: {message}")

    results = body.get("result") or []
    if not results:
        return [], {}
    first = results[0] or {}
    if isinstance(first, dict) and first.get("success") is False:
        raise CloudStorageError("Cloudflare D1 statement failed.")
    rows = first.get("results") or []
    meta = first.get("meta") or {}
    return rows, meta


def ensure_schema() -> None:
    """Create the two tables + owner index once per process."""
    global _SCHEMA_READY
    if _SCHEMA_READY:
        return
    with _SCHEMA_LOCK:
        if _SCHEMA_READY:
            return
        _d1_query(
            """
            CREATE TABLE IF NOT EXISTS uploads (
                file_id TEXT PRIMARY KEY,
                owner_email TEXT NOT NULL,
                original_filename TEXT NOT NULL,
                ext TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                r2_key TEXT NOT NULL,
                mapping_json TEXT,
                registry_json TEXT,
                uploaded_at REAL NOT NULL
            )
            """
        )
        _d1_query(
            "CREATE INDEX IF NOT EXISTS idx_uploads_owner_email ON uploads (owner_email)"
        )
        _d1_query(
            """
            CREATE TABLE IF NOT EXISTS mapping_memory (
                owner_email TEXT NOT NULL,
                template_signature TEXT NOT NULL,
                normalized_header TEXT NOT NULL,
                canonical_field TEXT NOT NULL,
                confirmed_at REAL NOT NULL,
                PRIMARY KEY (owner_email, template_signature, normalized_header)
            )
            """
        )
        _SCHEMA_READY = True


def _json_load(value: Any) -> Any:
    if value is None or value == "":
        return None
    if isinstance(value, (dict, list)):
        return value
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return None


# ── R2 (objects) ───────────────────────────────────────────────────────────


def _s3():
    """Lazily build the private S3-compatible R2 client."""
    global _S3_CLIENT
    if _S3_CLIENT is not None:
        return _S3_CLIENT
    with _S3_LOCK:
        if _S3_CLIENT is not None:
            return _S3_CLIENT
        _require_enabled()
        endpoint = CLOUDFLARE_R2_ENDPOINT.strip() or (
            f"https://{CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"
        )
        _S3_CLIENT = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=CLOUDFLARE_R2_ACCESS_KEY_ID,
            aws_secret_access_key=CLOUDFLARE_R2_SECRET_ACCESS_KEY,
            region_name="auto",
            config=BotoConfig(
                signature_version="s3v4",
                connect_timeout=10,
                read_timeout=30,
                retries={"max_attempts": 3, "mode": "standard"},
            ),
        )
        return _S3_CLIENT


def _put_object(key: str, data: bytes, ext: str = "") -> None:
    content_type = mimetypes.guess_type(f"upload{ext}")[0] or "application/octet-stream"
    try:
        _s3().put_object(Bucket=CLOUDFLARE_R2_BUCKET, Key=key, Body=data, ContentType=content_type)
    except Exception as exc:  # botocore raises several transport/HTTP error types
        raise CloudStorageError(f"Cloudflare R2 upload failed: {exc}") from exc


def _get_object(key: str) -> bytes | None:
    try:
        response = _s3().get_object(Bucket=CLOUDFLARE_R2_BUCKET, Key=key)
        return response["Body"].read()
    except ClientError as exc:
        code = str(exc.response.get("Error", {}).get("Code", ""))
        status = exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
        if code in {"NoSuchKey", "404", "NotFound"} or status == 404:
            return None
        raise CloudStorageError(f"Cloudflare R2 download failed: {exc}") from exc
    except Exception as exc:
        raise CloudStorageError(f"Cloudflare R2 download failed: {exc}") from exc


def _delete_object(key: str) -> None:
    try:
        _s3().delete_object(Bucket=CLOUDFLARE_R2_BUCKET, Key=key)
    except ClientError as exc:
        code = str(exc.response.get("Error", {}).get("Code", ""))
        if code in {"NoSuchKey", "404", "NotFound"}:
            return
        raise CloudStorageError(f"Cloudflare R2 delete failed: {exc}") from exc
    except Exception as exc:
        raise CloudStorageError(f"Cloudflare R2 delete failed: {exc}") from exc


def _delete_objects(keys: list[str]) -> None:
    if not keys:
        return
    try:
        s3 = _s3()
        for start in range(0, len(keys), 1000):
            chunk = keys[start : start + 1000]
            response = s3.delete_objects(
                Bucket=CLOUDFLARE_R2_BUCKET,
                Delete={"Objects": [{"Key": key} for key in chunk], "Quiet": True},
            )
            # delete_objects answers HTTP 200 even when individual keys failed;
            # surface those as an error so account deletion aborts instead of
            # dropping D1 rows while R2 objects are still sitting in the bucket.
            errors = (response or {}).get("Errors") or []
            if errors:
                detail = "; ".join(
                    f"{e.get('Key')}: {e.get('Message') or e.get('Code') or 'delete failed'}"
                    for e in errors[:5]
                )
                raise CloudStorageError(
                    f"Cloudflare R2 batch delete failed for {len(errors)} object(s): {detail}"
                )
    except CloudStorageError:
        raise
    except Exception as exc:
        raise CloudStorageError(f"Cloudflare R2 batch delete failed: {exc}") from exc


# ── Uploads (metadata + bytes) ─────────────────────────────────────────────


def _row_to_upload(row: dict) -> dict:
    return {
        "file_id": row.get("file_id"),
        "owner_email": row.get("owner_email"),
        "filename": row.get("original_filename") or "upload",
        "original_filename": row.get("original_filename") or "upload",
        "ext": row.get("ext") or "",
        "size_bytes": int(row.get("size_bytes") or 0),
        "r2_key": row.get("r2_key") or "",
        "mapping": _json_load(row.get("mapping_json")),
        "registry": _json_load(row.get("registry_json")),
        "uploaded_at": float(row.get("uploaded_at") or 0),
    }


def _get_row(owner: str, file_id: str) -> dict | None:
    rows, _meta = _d1_query(
        """
        SELECT file_id, owner_email, original_filename, ext, size_bytes, r2_key,
               mapping_json, registry_json, uploaded_at
        FROM uploads
        WHERE file_id = ? AND owner_email = ?
        """,
        [file_id, normalize_owner(owner)],
    )
    return rows[0] if rows else None


def get_usage(owner: str) -> dict:
    """Quota snapshot for the account (raw bytes only)."""
    _require_enabled()
    ensure_schema()
    rows, _meta = _d1_query(
        """
        SELECT COALESCE(SUM(size_bytes), 0) AS used_bytes, COUNT(*) AS file_count
        FROM uploads
        WHERE owner_email = ?
        """,
        [normalize_owner(owner)],
    )
    row = rows[0] if rows else {}
    return {
        "used_bytes": int(row.get("used_bytes") or 0),
        "limit_bytes": quota_limit_bytes(),
        "file_count": int(row.get("file_count") or 0),
    }


def _quota_error(used: int, extra: int) -> QuotaExceededError:
    limit = quota_limit_bytes()
    return QuotaExceededError(used_bytes=used, limit_bytes=limit, required_bytes=extra)


def check_quota(owner: str, add_bytes: int) -> None:
    """Raise QuotaExceededError unless ``add_bytes`` still fits the account."""
    usage = get_usage(owner)
    if usage["used_bytes"] + int(add_bytes) > usage["limit_bytes"]:
        raise _quota_error(usage["used_bytes"], int(add_bytes))


def persist_upload(
    file_id: str,
    owner: str,
    original_filename: str,
    data: bytes,
    mapping: dict[str, str],
    registry: dict | None = None,
) -> None:
    """
    Save (or update) one confirmed upload in R2 + D1.

    A brand-new upload is inserted with an atomic quota-guarded INSERT so
    concurrent confirmations for the same account cannot both slip past the
    limit. Re-confirming an already-saved upload updates its metadata without
    counting the bytes twice and without re-uploading the unchanged raw file.
    """
    _require_enabled()
    ensure_schema()
    owner_norm = normalize_owner(owner)
    ext = Path(original_filename).suffix.lower() or ".csv"
    key = _r2_key(owner_norm, file_id, ext)
    now = time.time()
    mapping_json = json.dumps(mapping or {}, ensure_ascii=False)
    registry_json = json.dumps(registry, ensure_ascii=False) if registry is not None else None
    safe_name = Path(original_filename).name[:200] or f"upload{ext}"

    existing = _get_row(owner_norm, file_id)
    if existing is not None:
        # Raw bytes are immutable for a given file_id; only metadata changes.
        _d1_query(
            """
            UPDATE uploads
            SET original_filename = ?, ext = ?, size_bytes = ?, r2_key = ?,
                mapping_json = ?, registry_json = ?, uploaded_at = ?
            WHERE file_id = ? AND owner_email = ?
            """,
            [
                safe_name,
                ext,
                len(data),
                key,
                mapping_json,
                registry_json,
                now,
                file_id,
                owner_norm,
            ],
        )
        return

    # New upload → bytes first, then the quota-guarded row. If the row cannot
    # be written (quota or transport), remove the just-uploaded object so the
    # bucket does not accumulate orphans.
    _put_object(key, data, ext)
    try:
        rows, _meta = _d1_query(
            """
            INSERT INTO uploads (
                file_id, owner_email, original_filename, ext, size_bytes, r2_key,
                mapping_json, registry_json, uploaded_at
            )
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
            WHERE (
                SELECT COALESCE(SUM(size_bytes), 0) FROM uploads WHERE owner_email = ?
            ) + ? <= ?
            """,
            [
                file_id,
                owner_norm,
                safe_name,
                ext,
                len(data),
                key,
                mapping_json,
                registry_json,
                now,
                owner_norm,
                len(data),
                quota_limit_bytes(),
            ],
        )
        # Verify the row really landed. If the guarded INSERT selected no row,
        # the account is at its limit (possibly due to a concurrent write).
        inserted = _get_row(owner_norm, file_id)
        if inserted is None:
            usage = get_usage(owner_norm)
            raise _quota_error(usage["used_bytes"], len(data))
    except QuotaExceededError:
        _safe_delete(key)
        raise
    except Exception:
        _safe_delete(key)
        raise


def _safe_delete(key: str) -> None:
    try:
        _delete_object(key)
    except Exception as exc:  # best-effort cleanup after a failed insert
        logger.warning("Could not clean up R2 object after failed save: %s", exc)


def get_upload(owner: str, file_id: str) -> dict | None:
    """Return one upload's metadata only if it belongs to ``owner``."""
    _require_enabled()
    ensure_schema()
    row = _get_row(owner, file_id)
    return _row_to_upload(row) if row else None


def download_upload_bytes(upload: dict) -> bytes | None:
    """Download the raw bytes for a metadata row returned by get_upload()."""
    _require_enabled()
    key = upload.get("r2_key")
    if not key:
        return None
    return _get_object(str(key))


def list_uploads(owner: str) -> list[dict]:
    """All saved uploads for the account, newest first."""
    _require_enabled()
    ensure_schema()
    rows, _meta = _d1_query(
        """
        SELECT file_id, original_filename, ext, size_bytes, uploaded_at,
               mapping_json IS NOT NULL AS has_mapping
        FROM uploads
        WHERE owner_email = ?
        ORDER BY uploaded_at DESC
        """,
        [normalize_owner(owner)],
    )
    return [
        {
            "file_id": row.get("file_id"),
            "filename": row.get("original_filename") or "upload",
            "ext": row.get("ext") or "",
            "size_bytes": int(row.get("size_bytes") or 0),
            "uploaded_at": float(row.get("uploaded_at") or 0),
            "has_mapping": bool(row.get("has_mapping")),
        }
        for row in rows
    ]


def delete_upload(owner: str, file_id: str) -> dict | None:
    """
    Permanently delete one owned upload from R2 and D1.

    Returns the deleted metadata (so callers can report freed bytes) or None
    when the file does not exist / belongs to someone else.
    """
    _require_enabled()
    ensure_schema()
    owner_norm = normalize_owner(owner)
    row = _get_row(owner_norm, file_id)
    if row is None:
        return None
    upload = _row_to_upload(row)
    # Object delete is idempotent; do it before dropping the row so a failed
    # R2 call leaves the metadata in place for a retry.
    _delete_object(upload["r2_key"])
    _d1_query(
        "DELETE FROM uploads WHERE file_id = ? AND owner_email = ?",
        [file_id, owner_norm],
    )
    return upload


def delete_all_for_owner(owner: str) -> int:
    """
    Wipe every saved upload and remembered mapping for an account.

    Used before deleting the Firebase identity so no orphaned data stays
    behind under the email. Raises CloudStorageError on failure so the caller
    can abort account deletion and let the user retry.
    """
    _require_enabled()
    ensure_schema()
    owner_norm = normalize_owner(owner)
    rows, _meta = _d1_query(
        "SELECT r2_key FROM uploads WHERE owner_email = ?", [owner_norm]
    )
    keys = [str(row["r2_key"]) for row in rows if row.get("r2_key")]
    _delete_objects(keys)
    _d1_query("DELETE FROM uploads WHERE owner_email = ?", [owner_norm])
    _d1_query("DELETE FROM mapping_memory WHERE owner_email = ?", [owner_norm])
    return len(keys)


# ── Mapping memory (D1-backed in cloud mode) ───────────────────────────────


def memory_load(owner: str, template_sig: str) -> list[tuple[str, str]]:
    ensure_schema()
    rows, _meta = _d1_query(
        """
        SELECT normalized_header, canonical_field
        FROM mapping_memory
        WHERE owner_email = ? AND template_signature = ?
        """,
        [normalize_owner(owner), template_sig],
    )
    return [
        (str(row.get("normalized_header") or ""), str(row.get("canonical_field") or ""))
        for row in rows
    ]


def memory_set(
    owner: str,
    template_sig: str,
    normalized_header: str,
    canonical_field: str,
    confirmed_at: float,
) -> None:
    ensure_schema()
    _d1_query(
        """
        INSERT INTO mapping_memory (
            owner_email, template_signature, normalized_header, canonical_field, confirmed_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(owner_email, template_signature, normalized_header)
        DO UPDATE SET canonical_field = excluded.canonical_field, confirmed_at = excluded.confirmed_at
        """,
        [
            normalize_owner(owner),
            template_sig,
            normalized_header,
            canonical_field,
            float(confirmed_at),
        ],
    )


def memory_delete_entry(owner: str, template_sig: str, normalized_header: str) -> bool:
    ensure_schema()
    owner_norm = normalize_owner(owner)
    existing, _meta = _d1_query(
        """
        SELECT 1 AS present FROM mapping_memory
        WHERE owner_email = ? AND template_signature = ? AND normalized_header = ?
        LIMIT 1
        """,
        [owner_norm, template_sig, normalized_header],
    )
    if not existing:
        return False
    _d1_query(
        """
        DELETE FROM mapping_memory
        WHERE owner_email = ? AND template_signature = ? AND normalized_header = ?
        """,
        [owner_norm, template_sig, normalized_header],
    )
    return True


def memory_delete_template(owner: str, template_sig: str) -> bool:
    ensure_schema()
    owner_norm = normalize_owner(owner)
    existing, _meta = _d1_query(
        """
        SELECT 1 AS present FROM mapping_memory
        WHERE owner_email = ? AND template_signature = ?
        LIMIT 1
        """,
        [owner_norm, template_sig],
    )
    if not existing:
        return False
    _d1_query(
        "DELETE FROM mapping_memory WHERE owner_email = ? AND template_signature = ?",
        [owner_norm, template_sig],
    )
    return True


def memory_clear(owner: str) -> bool:
    ensure_schema()
    _d1_query(
        "DELETE FROM mapping_memory WHERE owner_email = ?", [normalize_owner(owner)]
    )
    return True


def memory_list(owner: str) -> list[dict]:
    ensure_schema()
    rows, _meta = _d1_query(
        """
        SELECT template_signature, normalized_header, canonical_field, confirmed_at
        FROM mapping_memory
        WHERE owner_email = ?
        ORDER BY confirmed_at DESC
        """,
        [normalize_owner(owner)],
    )
    templates: dict[str, dict] = {}
    for row in rows:
        sig = str(row.get("template_signature") or "")
        if not sig:
            continue
        confirmed_at = float(row.get("confirmed_at") or 0)
        entry = templates.setdefault(
            sig,
            {"template_signature": sig, "updated_at": confirmed_at, "mappings": {}},
        )
        entry["mappings"][str(row.get("normalized_header") or "")] = str(
            row.get("canonical_field") or ""
        )
        if confirmed_at > entry["updated_at"]:
            entry["updated_at"] = confirmed_at
    return list(templates.values())
