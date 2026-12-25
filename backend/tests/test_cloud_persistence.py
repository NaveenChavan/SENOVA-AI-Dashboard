"""
Cloud persistence contract tests — exercised against an in-memory fake.

Why a fake and not the real Cloudflare account
----------------------------------------------
The production credentials live in gitignored env vars; tests must never touch
real R2/D1 (conftest forces ``CLOUD_STORAGE_ENABLED=false``). These tests
replace the module-level Cloudflare functions with an in-memory store so the
real route + ``file_handler`` integration is still exercised end to end:

* confirm-mapping persists raw bytes + metadata;
* wiping the ephemeral local cache (Render restart / TTL sweep) and opening the
  dashboard again restores the upload from durable storage;
* the per-email quota (25 MiB default) rejects oversized writes with 413;
* saved uploads can be listed, isolated per owner, deleted, and wiped on
  account deletion.
"""

from __future__ import annotations

import io
import json
import time
from pathlib import Path

import pytest

from app.services import cloud_storage, file_handler
from app.utils.auth_verifier import get_current_user


class FakeCloud:
    def __init__(self) -> None:
        self.uploads: dict[str, dict] = {}
        self.memory: dict[tuple[str, str, str], tuple[str, float]] = {}
        self.persist_error: Exception | None = None
        self.quota_reject_bytes: int | None = None

    # -- helpers -----------------------------------------------------------
    @staticmethod
    def _owner(owner: str) -> str:
        return cloud_storage.normalize_owner(owner)

    def _owned(self, owner: str) -> list[dict]:
        return [u for u in self.uploads.values() if u["owner_email"] == self._owner(owner)]

    # -- upload storage API ------------------------------------------------
    def check_quota(self, owner: str, add_bytes: int) -> None:
        used = sum(u["size_bytes"] for u in self._owned(owner))
        limit = cloud_storage.quota_limit_bytes()
        if used + int(add_bytes) > limit:
            raise cloud_storage.QuotaExceededError(used, limit, int(add_bytes))

    def get_usage(self, owner: str) -> dict:
        owned = self._owned(owner)
        return {
            "used_bytes": sum(u["size_bytes"] for u in owned),
            "limit_bytes": cloud_storage.quota_limit_bytes(),
            "file_count": len(owned),
        }

    def persist_upload(self, file_id, owner, original_filename, data, mapping, registry=None):
        if self.persist_error is not None:
            raise self.persist_error
        if self.quota_reject_bytes is not None:
            limit = cloud_storage.quota_limit_bytes()
            used = sum(u["size_bytes"] for u in self._owned(owner))
            raise cloud_storage.QuotaExceededError(used, limit, int(self.quota_reject_bytes))
        owner_norm = self._owner(owner)
        ext = Path(original_filename).suffix.lower() or ".csv"
        now = time.time()
        safe_name = Path(original_filename).name[:200]
        existing = self.uploads.get(file_id)
        if existing is not None and existing["owner_email"] == owner_norm:
            existing.update(
                filename=safe_name,
                ext=ext,
                size_bytes=len(data),
                mapping=dict(mapping),
                registry=registry,
                uploaded_at=now,
                data=data,
            )
            return
        self.check_quota(owner_norm, len(data))
        self.uploads[file_id] = {
            "file_id": file_id,
            "owner_email": owner_norm,
            "filename": safe_name,
            "ext": ext,
            "size_bytes": len(data),
            "r2_key": f"uploads/{cloud_storage.owner_hash(owner_norm)}/{file_id}{ext}",
            "mapping": dict(mapping),
            "registry": registry,
            "uploaded_at": now,
            "data": bytes(data),
        }

    def get_upload(self, owner: str, file_id: str):
        upload = self.uploads.get(file_id)
        if not upload or upload["owner_email"] != self._owner(owner):
            return None
        return {
            "file_id": file_id,
            "owner_email": upload["owner_email"],
            "filename": upload["filename"],
            "original_filename": upload["filename"],
            "ext": upload["ext"],
            "size_bytes": upload["size_bytes"],
            "r2_key": upload["r2_key"],
            "mapping": dict(upload["mapping"]) if upload["mapping"] is not None else None,
            "registry": upload["registry"],
            "uploaded_at": upload["uploaded_at"],
        }

    def download_upload_bytes(self, upload: dict):
        stored = self.uploads.get(upload["file_id"])
        return bytes(stored["data"]) if stored else None

    def list_uploads(self, owner: str) -> list[dict]:
        return [
            {
                "file_id": u["file_id"],
                "filename": u["filename"],
                "ext": u["ext"],
                "size_bytes": u["size_bytes"],
                "uploaded_at": u["uploaded_at"],
                "has_mapping": u["mapping"] is not None,
            }
            for u in sorted(self._owned(owner), key=lambda x: x["uploaded_at"], reverse=True)
        ]

    def delete_upload(self, owner: str, file_id: str):
        upload = self.uploads.get(file_id)
        if not upload or upload["owner_email"] != self._owner(owner):
            return None
        del self.uploads[file_id]
        return {k: v for k, v in upload.items() if k != "data"}

    def delete_all_for_owner(self, owner: str) -> int:
        owner_norm = self._owner(owner)
        ids = [fid for fid, u in self.uploads.items() if u["owner_email"] == owner_norm]
        for fid in ids:
            del self.uploads[fid]
        for key in [k for k in self.memory if k[0] == owner_norm]:
            del self.memory[key]
        return len(ids)

    # -- mapping memory API -------------------------------------------------
    def memory_load(self, owner, template_sig):
        owner_norm = self._owner(owner)
        return [
            (hdr, canonical)
            for (o, sig, hdr), (canonical, _ts) in self.memory.items()
            if o == owner_norm and sig == template_sig
        ]

    def memory_set(self, owner, template_sig, normalized_header, canonical_field, confirmed_at):
        self.memory[(self._owner(owner), template_sig, normalized_header)] = (
            canonical_field,
            float(confirmed_at),
        )

    def memory_delete_entry(self, owner, template_sig, normalized_header):
        return self.memory.pop((self._owner(owner), template_sig, normalized_header), None) is not None

    def memory_delete_template(self, owner, template_sig):
        owner_norm = self._owner(owner)
        keys = [k for k in self.memory if k[0] == owner_norm and k[1] == template_sig]
        for key in keys:
            del self.memory[key]
        return bool(keys)

    def memory_clear(self, owner):
        owner_norm = self._owner(owner)
        keys = [k for k in self.memory if k[0] == owner_norm]
        for key in keys:
            del self.memory[key]
        return True

    def memory_list(self, owner):
        owner_norm = self._owner(owner)
        templates: dict[str, dict] = {}
        for (o, sig, hdr), (canonical, ts) in self.memory.items():
            if o != owner_norm:
                continue
            entry = templates.setdefault(
                sig, {"template_signature": sig, "updated_at": ts, "mappings": {}}
            )
            entry["mappings"][hdr] = canonical
            entry["updated_at"] = max(entry["updated_at"], ts)
        return list(templates.values())


@pytest.fixture
def cloud(monkeypatch, tmp_path):
    fake = FakeCloud()
    monkeypatch.setattr(cloud_storage, "cloud_enabled", lambda: True)
    for name in (
        "check_quota",
        "get_usage",
        "persist_upload",
        "get_upload",
        "download_upload_bytes",
        "list_uploads",
        "delete_upload",
        "delete_all_for_owner",
    ):
        monkeypatch.setattr(cloud_storage, name, getattr(fake, name))
    for name in (
        "memory_load",
        "memory_set",
        "memory_delete_entry",
        "memory_delete_template",
        "memory_clear",
        "memory_list",
    ):
        monkeypatch.setattr(cloud_storage, name, getattr(fake, name))
    monkeypatch.setattr(file_handler, "UPLOAD_DIR", str(tmp_path / "local-cache"))
    return fake


def _upload_and_confirm(client, raw_sales_frame, mapping):
    csv_bytes = raw_sales_frame.to_csv(index=False).encode("utf-8")
    preview = client.post(
        "/upload/",
        files={"file": ("shop-export.csv", io.BytesIO(csv_bytes), "text/csv")},
    )
    assert preview.status_code == 201, preview.text
    file_id = preview.json()["file_id"]
    confirm = client.post(
        f"/upload/{file_id}/confirm-mapping", json={"mapping": mapping}
    )
    return file_id, csv_bytes, confirm


def _act_as(app, user: str) -> None:
    app.dependency_overrides[get_current_user] = lambda: user


def test_confirm_persists_and_restores_after_local_cache_wipe(
    client, cloud, raw_sales_frame, mapping, monkeypatch, tmp_path
):
    from app.main import app
    from app.services import frame_cache

    file_id, csv_bytes, confirm = _upload_and_confirm(client, raw_sales_frame, mapping)
    assert confirm.status_code == 200, confirm.text

    assert file_id in cloud.uploads
    assert cloud.uploads[file_id]["data"] == csv_bytes
    assert cloud.uploads[file_id]["mapping"] == mapping
    assert cloud.get_usage("owner@shop.test")["used_bytes"] == len(csv_bytes)

    # Simulate a Render restart / TTL sweep: local cache disappears entirely
    # and the process sees a brand-new (empty) upload directory.
    file_handler.cleanup(file_id)
    frame_cache.clear()
    assert not Path(file_handler.UPLOAD_DIR, f"{file_id}.csv").exists()

    monkeypatch.setattr(file_handler, "UPLOAD_DIR", str(tmp_path / "other-device"))
    restored = client.get(f"/process/{file_id}")
    assert restored.status_code == 200, restored.text
    assert restored.json()["summary"]["revenue"]["value"] > 0
    assert Path(file_handler.UPLOAD_DIR, f"{file_id}.csv").exists()
    assert Path(file_handler.UPLOAD_DIR, f"{file_id}.mapping.json").exists()

    # Saved upload's owner can still be verified from the restored sidecars.
    _act_as(app, "someone-else@shop.test")
    intruder = client.get(f"/process/{file_id}")
    assert intruder.status_code == 404
    _act_as(app, "owner@shop.test")


def test_quota_rejects_upload_before_mapping(client, cloud, raw_sales_frame, monkeypatch):
    monkeypatch.setattr(cloud_storage, "quota_limit_bytes", lambda: 1024)
    csv_bytes = raw_sales_frame.to_csv(index=False).encode("utf-8")
    response = client.post(
        "/upload/",
        files={"file": ("too-big.csv", io.BytesIO(csv_bytes), "text/csv")},
    )
    assert response.status_code == 413
    detail = response.json()["detail"]
    assert detail["code"] == "storage_quota_exceeded"
    assert "Storage limit reached" in detail["message"]
    assert cloud.uploads == {}
    # Nothing should be written locally when the quota check rejects step 1.
    local_dir = Path(file_handler.UPLOAD_DIR)
    assert not local_dir.exists() or not any(local_dir.iterdir())


def test_confirm_quota_failure_is_retryable(client, cloud, raw_sales_frame, mapping):
    csv_bytes = raw_sales_frame.to_csv(index=False).encode("utf-8")
    preview = client.post(
        "/upload/",
        files={"file": ("shop-export.csv", io.BytesIO(csv_bytes), "text/csv")},
    )
    assert preview.status_code == 201, preview.text
    file_id = preview.json()["file_id"]

    # Pre-check passed, but the authoritative write is over quota (another tab
    # could have consumed space in between).
    cloud.quota_reject_bytes = len(csv_bytes)
    rejected = client.post(f"/upload/{file_id}/confirm-mapping", json={"mapping": mapping})
    assert rejected.status_code == 413
    assert rejected.json()["detail"]["code"] == "storage_quota_exceeded"
    assert cloud.uploads == {}

    # Space freed or retry: the upload survived locally and now saves cleanly.
    cloud.quota_reject_bytes = None
    retried = client.post(f"/upload/{file_id}/confirm-mapping", json={"mapping": mapping})
    assert retried.status_code == 200, retried.text
    assert file_id in cloud.uploads


def test_confirm_cloud_outage_returns_502_not_fake_success(
    client, cloud, raw_sales_frame, mapping
):
    csv_bytes = raw_sales_frame.to_csv(index=False).encode("utf-8")
    preview = client.post(
        "/upload/",
        files={"file": ("shop-export.csv", io.BytesIO(csv_bytes), "text/csv")},
    )
    file_id = preview.json()["file_id"]
    cloud.persist_error = cloud_storage.CloudStorageError("R2 offline")
    failed = client.post(f"/upload/{file_id}/confirm-mapping", json={"mapping": mapping})
    assert failed.status_code == 502
    assert "cloud storage" in failed.json()["detail"].lower()
    assert cloud.uploads == {}

    cloud.persist_error = None
    ok = client.post(f"/upload/{file_id}/confirm-mapping", json={"mapping": mapping})
    assert ok.status_code == 200, ok.text


def test_saved_uploads_list_delete_and_owner_isolation(
    client, cloud, raw_sales_frame, mapping
):
    from app.main import app

    file_id, csv_bytes, confirm = _upload_and_confirm(client, raw_sales_frame, mapping)
    assert confirm.status_code == 200

    listing = client.get("/uploads/")
    assert listing.status_code == 200
    body = listing.json()
    assert body["cloud_enabled"] is True
    assert body["usage"]["used_bytes"] == len(csv_bytes)
    assert body["usage"]["limit_bytes"] == 25 * 1024 * 1024
    assert body["usage"]["file_count"] == 1
    assert [u["file_id"] for u in body["uploads"]] == [file_id]
    assert body["uploads"][0]["filename"] == "shop-export.csv"
    assert body["uploads"][0]["size_bytes"] == len(csv_bytes)

    # Someone else cannot see or delete it (404, never 403).
    _act_as(app, "someone-else@shop.test")
    other_list = client.get("/uploads/")
    assert other_list.json()["uploads"] == []
    assert client.delete(f"/uploads/{file_id}").status_code == 404
    assert file_id in cloud.uploads
    _act_as(app, "owner@shop.test")

    deleted = client.delete(f"/uploads/{file_id}")
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["freed_bytes"] == len(csv_bytes)
    assert deleted.json()["usage"]["used_bytes"] == 0
    assert file_id not in cloud.uploads
    assert client.get("/uploads/").json()["uploads"] == []

    # Deleted data is unreachable from the dashboard too.
    frame_cache_clear_and_assert_404(client, file_id)


def frame_cache_clear_and_assert_404(client, file_id):
    from app.services import frame_cache

    frame_cache.clear()
    assert client.get(f"/process/{file_id}").status_code == 404


def test_account_delete_wipe_endpoint(client, cloud, raw_sales_frame, mapping):
    file_id, _csv_bytes, confirm = _upload_and_confirm(client, raw_sales_frame, mapping)
    assert confirm.status_code == 200
    assert file_id in cloud.uploads

    wiped = client.delete("/uploads/account")
    assert wiped.status_code == 200, wiped.text
    assert wiped.json()["deleted_uploads"] == 1
    assert cloud.uploads == {}
    assert client.get("/uploads/").json()["uploads"] == []


def test_cloud_disabled_falls_back_to_local_only(client, raw_sales_frame, mapping):
    """With conftest's CLOUD_STORAGE_ENABLED=false the old flow still works."""
    file_id, _csv_bytes, confirm = _upload_and_confirm(client, raw_sales_frame, mapping)
    assert confirm.status_code == 200
    listing = client.get("/uploads/")
    assert listing.status_code == 200
    assert listing.json()["cloud_enabled"] is False
    assert listing.json()["uploads"] == []
    # Local analytics still works.
    assert client.get(f"/process/{file_id}").status_code == 200


def test_saved_upload_listing_survives_json_mapping_shapes(client, cloud, raw_sales_frame, mapping):
    """D1 stores mapping/registry as JSON TEXT; restoration must parse both."""
    file_id, _csv_bytes, confirm = _upload_and_confirm(client, raw_sales_frame, mapping)
    assert confirm.status_code == 200
    stored = cloud.uploads[file_id]
    # Round-trip through JSON to mirror what D1 would return after TEXT storage.
    stored["mapping"] = json.loads(json.dumps(stored["mapping"]))
    upload = cloud_storage.get_upload("owner@shop.test", file_id)
    assert upload["mapping"]["Item Name"] == "Item"
    assert upload["mapping"]["Bill Date"] == "Date"


def test_saved_upload_download_returns_original_bytes_with_owner_isolation(
    client, cloud, raw_sales_frame, mapping
):
    from app.main import app

    file_id, csv_bytes, confirm = _upload_and_confirm(client, raw_sales_frame, mapping)
    assert confirm.status_code == 200

    download = client.get(f"/uploads/{file_id}/download")
    assert download.status_code == 200
    assert download.content == csv_bytes
    assert download.headers["content-type"].startswith("text/csv")
    disposition = download.headers["content-disposition"]
    assert disposition.startswith("attachment;")
    assert "shop-export.csv" in disposition
    assert download.headers["cache-control"] == "private, no-store"

    # Someone else gets the same 404 as a missing file (never 403).
    _act_as(app, "someone-else@shop.test")
    assert client.get(f"/uploads/{file_id}/download").status_code == 404
    _act_as(app, "owner@shop.test")

    assert client.get("/uploads/not-a-valid-id/download").status_code == 404

    assert client.delete(f"/uploads/{file_id}").status_code == 200
    assert client.get(f"/uploads/{file_id}/download").status_code == 404


def test_saved_upload_download_sanitizes_unsafe_filename_headers(
    client, cloud, raw_sales_frame, mapping
):
    file_id, _, confirm = _upload_and_confirm(client, raw_sales_frame, mapping)
    assert confirm.status_code == 200

    cloud.uploads[file_id]["filename"] = 'evil"\r\nX-Injected: 1-रिपोर्ट.csv'
    download = client.get(f"/uploads/{file_id}/download")
    assert download.status_code == 200

    disposition = download.headers["content-disposition"]
    assert "\r" not in disposition and "\n" not in disposition
    assert "x-injected" not in download.headers
    # ASCII fallback keeps only printable, quote-free characters; the real
    # Unicode name survives percent-encoded in filename*.
    assert 'filename="evilX-Injected: 1-.csv"' in disposition
    assert "filename*=UTF-8''" in disposition
    assert "%E0%A4%B0%E0%A4%BF%E0%A4%AA%E0%A5%8B%E0%A4%B0%E0%A5%8D%E0%A4%9F" in disposition
    assert "%0D%0A" in disposition
