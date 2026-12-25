"""
Saved-upload management routes, backed by Cloudflare R2 + D1.

The dashboard itself lives on Render (free, ephemeral disk). These routes let
the frontend list and manage durable uploads without ever touching Cloudflare
credentials: the Render backend verifies the Firebase ID token, scopes every
query to that account email, and mediates all R2/D1 access.

Quota
-----
25 MiB per verified email account (``STORAGE_QUOTA_MB``). Files are never
auto-deleted; users free space by deleting uploads here or by deleting their
account (``DELETE /uploads/account``, which must run before the Firebase
identity is removed).
"""

from __future__ import annotations

import logging
import mimetypes
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from app.services import cloud_storage, mapping_memory
from app.services.file_handler import cleanup, cleanup_owner_local, validate_file_id
from app.utils.auth_verifier import get_current_user

logger = logging.getLogger("senova.uploads_api")

router = APIRouter()


class StorageUsage(BaseModel):
    used_bytes: int
    limit_bytes: int
    file_count: int


class SavedUpload(BaseModel):
    file_id: str
    filename: str
    ext: str = ""
    size_bytes: int
    uploaded_at: float
    has_mapping: bool = False


class SavedUploadsResponse(BaseModel):
    uploads: list[SavedUpload] = Field(default_factory=list)
    usage: StorageUsage
    cloud_enabled: bool


class DeleteUploadResponse(BaseModel):
    message: str
    file_id: str
    freed_bytes: int
    usage: StorageUsage | None = None


class DeleteAccountDataResponse(BaseModel):
    message: str
    deleted_uploads: int


def _empty_usage() -> StorageUsage:
    return StorageUsage(used_bytes=0, limit_bytes=cloud_storage.quota_limit_bytes(), file_count=0)


@router.get("/", response_model=SavedUploadsResponse)
def list_saved_uploads(user: str = Depends(get_current_user)):
    """List the caller's durable uploads plus their 25 MB quota usage."""
    if not cloud_storage.cloud_enabled():
        return SavedUploadsResponse(uploads=[], usage=_empty_usage(), cloud_enabled=False)

    try:
        uploads = cloud_storage.list_uploads(user)
        usage = cloud_storage.get_usage(user)
    except cloud_storage.CloudStorageError:
        logger.exception("Could not load saved uploads from Cloudflare.")
        raise HTTPException(
            status_code=502,
            detail="Saved uploads are temporarily unavailable. Please try again.",
        )

    return SavedUploadsResponse(
        uploads=[SavedUpload(**item) for item in uploads],
        usage=StorageUsage(**usage),
        cloud_enabled=True,
    )


# Defined before /{file_id} so "account" is never treated as a file id.
@router.delete("/account", response_model=DeleteAccountDataResponse)
def delete_account_data(user: str = Depends(get_current_user)):
    """
    Permanently delete every saved upload + remembered mapping for the caller.

    Called by the frontend after Firebase re-authentication succeeds and
    before the Firebase account itself is deleted. Any Cloudflare failure
    aborts account deletion (502) so the user can retry rather than leaving
    orphaned shop data behind.
    """
    deleted = 0
    if cloud_storage.cloud_enabled():
        try:
            deleted = cloud_storage.delete_all_for_owner(user)
        except cloud_storage.CloudStorageError:
            logger.exception("Could not wipe Cloudflare data for account deletion.")
            raise HTTPException(
                status_code=502,
                detail="Could not clear saved uploads before deleting your account. Please try again.",
            )

    # Best-effort local cleanup so the ephemeral Render disk doesn't keep
    # cached copies until the next TTL sweep.
    mapping_memory.purge_local(user)
    try:
        cleanup_owner_local(user)
    except OSError:
        logger.warning("Local upload cache cleanup after account deletion failed.")

    return DeleteAccountDataResponse(message="All saved data deleted.", deleted_uploads=deleted)


@router.get("/{file_id}/download")
def download_saved_upload(file_id: str, user: str = Depends(get_current_user)):
    """Return one owned saved upload's original file bytes as an attachment."""
    try:
        validate_file_id(file_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Upload not found.")

    if not cloud_storage.cloud_enabled():
        raise HTTPException(status_code=404, detail="Upload not found.")

    try:
        upload = cloud_storage.get_upload(user, file_id)
        if upload is None:
            raise HTTPException(status_code=404, detail="Upload not found.")
        data = cloud_storage.download_upload_bytes(upload)
    except cloud_storage.CloudStorageError:
        logger.exception("Could not download upload %s from Cloudflare.", file_id)
        raise HTTPException(
            status_code=502,
            detail="Could not download this file. Please try again.",
        )

    if data is None:
        raise HTTPException(status_code=404, detail="Upload not found.")

    filename = str(upload.get("filename") or "upload.csv")
    media_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
    # Header-safe ASCII fallback: print only, never CR/LF or quotes, so a
    # filename can't break the Content-Disposition header.
    ascii_name = "".join(
        ch for ch in filename.encode("ascii", "ignore").decode("ascii") if ch.isprintable() and ch not in '\\/"'
    ).strip() or f"upload{upload.get('ext') or ''}"
    headers = {
        "Content-Disposition": (
            f'attachment; filename="{ascii_name}"; '
            f"filename*=UTF-8''{quote(filename, safe='')}"
        ),
        "Content-Length": str(len(data)),
        "Cache-Control": "private, no-store",
    }
    return Response(content=data, media_type=media_type, headers=headers)


@router.delete("/{file_id}", response_model=DeleteUploadResponse)
def delete_saved_upload(file_id: str, user: str = Depends(get_current_user)):
    """Delete one owned saved upload from R2 + D1 and free its bytes."""
    try:
        validate_file_id(file_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Upload not found.")

    if not cloud_storage.cloud_enabled():
        raise HTTPException(status_code=404, detail="Upload not found.")

    try:
        deleted = cloud_storage.delete_upload(user, file_id)
    except cloud_storage.CloudStorageError:
        logger.exception("Could not delete upload %s from Cloudflare.", file_id)
        raise HTTPException(
            status_code=502,
            detail="Could not delete this upload. Please try again.",
        )

    if deleted is None:
        # Same 404 for missing and someone else's upload.
        raise HTTPException(status_code=404, detail="Upload not found.")

    try:
        cleanup(file_id)
    except OSError:
        logger.warning("Local cache cleanup after deleting %s failed.", file_id)

    usage = None
    try:
        usage = StorageUsage(**cloud_storage.get_usage(user))
    except cloud_storage.CloudStorageError:
        logger.warning("Could not refresh usage after deleting %s.", file_id)

    return DeleteUploadResponse(
        message="Upload deleted.",
        file_id=file_id,
        freed_bytes=int(deleted.get("size_bytes") or 0),
        usage=usage,
    )
