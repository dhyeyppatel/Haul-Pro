#!/usr/bin/env python3
"""
Zero-dependency Python Automatic Folder Backup Watcher
-------------------------------------------------------
Uses Python standard library only (no pip packages required).
Works on Windows, macOS, Linux, and Android (Termux).

Features:
- Bottom-up Merkle folder hashing:
  Hashes every subfolder (file count, total bytes, child hashes, file metadata)
  up to the root directory (e.g. D:\\).
  If a folder's hash hasn't changed, that entire folder is skipped without
  checking or re-uploading its files. If a new folder/subfolder or file is added
  anywhere, parent hashes and the root hash change immediately.
- Files > 45 MB (Telegram Bot API 50 MB limit):
  Automatically streamed and split into 45 MB chunks (.part001, .part002, ...)
  with part number, total size, and SHA-256 metadata in the Telegram caption.
- Telegram Forum Topics:
  Supports --thread-id for supergroups with Topics enabled.
- Maintains a local SQLite database (backup_state.db) AND optionally syncs
  folder hashes & file records with Cloudflare D1 via worker.js (/api/state).

Usage:
  python auto_backup.py --dir "D:/" --url "https://your-worker.workers.dev" --chat "-1001234567890"
"""

import argparse
import datetime
import gzip
import hashlib
import hmac
import json
import math
import mimetypes
import os
import re
import socket
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

CHUNK_BYTES = 45 * 1024 * 1024  # Single upload limit (safe margin under Telegram 50 MB)
GROUP_CHUNK_BYTES = 20 * 1024 * 1024  # 20 MB chunks when sending via sendMediaGroup
UPLOAD_DELAY_SEC = 3.1  # Polite pacing (~19 msgs/min) to stay under Telegram group rate limits
IGNORED_NAMES = {
    "backup_state.db",
    "backup_state.db-wal",
    "backup_state.db-shm",
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
    "$RECYCLE.BIN",
    "System Volume Information",
    "Windows",
    "Program Files",
    "Program Files (x86)",
    "ProgramData",
    "Recovery",
    "PerfLogs",
    "AppData",
    "Config.Msi",
    "MSOCache",
    "OneDriveTemp",
    "node_modules",
    ".git",
    "__pycache__",
    ".venv",
    "venv",
    "Cache",
    "Code Cache",
    "GPUCache",
    "Crashpad",
    "Service Worker",
}
IGNORED_NAMES_LOWER = {n.lower() for n in IGNORED_NAMES}


def init_db(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS folder_hashes (
            rel_dir TEXT PRIMARY KEY,
            folder_hash TEXT NOT NULL,
            file_count INTEGER NOT NULL,
            total_bytes INTEGER NOT NULL,
            updated_at REAL NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS backed_up_files (
            rel_path TEXT PRIMARY KEY,
            size INTEGER NOT NULL,
            mtime_ns TEXT NOT NULL,
            message_id INTEGER,
            updated_at REAL NOT NULL
        )
        """
    )
    conn.commit()
    return conn


def load_local_state(conn: sqlite3.Connection):
    folders = {}
    for rel_dir, fhash, fcount, tbytes in conn.execute(
        "SELECT rel_dir, folder_hash, file_count, total_bytes FROM folder_hashes"
    ):
        folders[rel_dir] = {
            "folder_hash": fhash,
            "file_count": fcount,
            "total_bytes": tbytes,
        }

    files = {}
    for rel_path, size, mtime_ns, msg_id in conn.execute(
        "SELECT rel_path, size, mtime_ns, message_id FROM backed_up_files"
    ):
        files[rel_path] = {
            "size": size,
            "mtime_ns": str(mtime_ns),
            "message_id": msg_id,
        }
    return folders, files


def save_local_folders(conn: sqlite3.Connection, folder_items):
    now = time.time()
    conn.executemany(
        """
        INSERT INTO folder_hashes (rel_dir, folder_hash, file_count, total_bytes, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(rel_dir) DO UPDATE SET
            folder_hash = excluded.folder_hash,
            file_count = excluded.file_count,
            total_bytes = excluded.total_bytes,
            updated_at = excluded.updated_at
        """,
        [
            (f["rel_dir"], f["folder_hash"], f["file_count"], f["total_bytes"], now)
            for f in folder_items
        ],
    )
    conn.commit()


def save_local_file(conn: sqlite3.Connection, rel_path: str, size: int, mtime_ns: str, message_id):
    conn.execute(
        """
        INSERT INTO backed_up_files (rel_path, size, mtime_ns, message_id, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(rel_path) DO UPDATE SET
            size = excluded.size,
            mtime_ns = excluded.mtime_ns,
            message_id = excluded.message_id,
            updated_at = excluded.updated_at
        """,
        (rel_path, size, mtime_ns, message_id, time.time()),
    )
    conn.commit()


def compute_merkle_tree(root_dir: str):
    """
    Walks root_dir bottom-up and computes a Merkle hash for every directory
    based on its direct files (name, size, mtime_ns) and its child directories
    (name, child_hash, child_file_count, child_total_bytes).
    """
    folder_map = {}        # rel_dir -> {folder_hash, file_count, total_bytes}
    direct_files_map = {}  # rel_dir -> list of file metadata dicts
    child_dirs_map = {}    # rel_dir -> list of child rel_dir

    def walk_dir(abs_dir: str, rel_dir: str):
        direct_files = []
        child_rels = []

        try:
            entries = sorted(os.scandir(abs_dir), key=lambda e: e.name)
        except PermissionError as exc:
            print(f"[WARN] Permission denied: {abs_dir} ({exc})")
            entries = []

        for entry in entries:
            if entry.name in IGNORED_NAMES or entry.name.lower() in IGNORED_NAMES_LOWER:
                continue
            try:
                if entry.is_dir(follow_symlinks=False):
                    child_rel = entry.name if rel_dir == "." else f"{rel_dir}/{entry.name}"
                    walk_dir(entry.path, child_rel)
                    child_rels.append((entry.name, child_rel))
                elif entry.is_file(follow_symlinks=False):
                    st = entry.stat(follow_symlinks=False)
                    file_rel = entry.name if rel_dir == "." else f"{rel_dir}/{entry.name}"
                    direct_files.append(
                        {
                            "name": entry.name,
                            "rel_path": file_rel,
                            "full_path": entry.path,
                            "size": st.st_size,
                            "mtime_ns": str(st.st_mtime_ns),
                        }
                    )
            except OSError as exc:
                print(f"[WARN] Skipping {entry.path}: {exc}")

        total_files = len(direct_files) + sum(
            folder_map[c_rel]["file_count"] for _, c_rel in child_rels
        )
        total_bytes = sum(f["size"] for f in direct_files) + sum(
            folder_map[c_rel]["total_bytes"] for _, c_rel in child_rels
        )

        hasher = hashlib.sha256()
        hasher.update(f"D|{rel_dir}|{total_files}|{total_bytes}\n".encode("utf-8"))
        for f in direct_files:
            hasher.update(
                f"F|{f['name']}|{f['size']}|{f['mtime_ns']}\n".encode("utf-8")
            )
        for c_name, c_rel in child_rels:
            c_info = folder_map[c_rel]
            hasher.update(
                f"S|{c_name}|{c_info['folder_hash']}|{c_info['file_count']}|{c_info['total_bytes']}\n".encode(
                    "utf-8"
                )
            )

        folder_map[rel_dir] = {
            "rel_dir": rel_dir,
            "folder_hash": hasher.hexdigest(),
            "file_count": total_files,
            "total_bytes": total_bytes,
        }
        direct_files_map[rel_dir] = direct_files
        child_dirs_map[rel_dir] = [c_rel for _, c_rel in child_rels]

    walk_dir(root_dir, ".")
    return folder_map, direct_files_map, child_dirs_map


def file_sha256(file_path: str) -> str:
    h = hashlib.sha256()
    with open(file_path, "rb") as fp:
        while True:
            buf = fp.read(1024 * 1024)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


def mtime_ns_to_iso(mtime_ns_str: str) -> str:
    sec = int(mtime_ns_str) / 1_000_000_000
    return datetime.datetime.fromtimestamp(sec, tz=datetime.timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )


def http_json(url: str, method: str = "GET", payload=None, access_key: str = ""):
    headers = {"User-Agent": "TelegramFileBackup/1.0"}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if access_key:
        headers["X-Access-Key"] = access_key

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def send_multipart_with_retry(url: str, body: bytes, headers: dict, timeout: int = 180):
    max_attempts = 5
    for attempt in range(1, max_attempts + 1):
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                result = json.loads(resp.read().decode("utf-8"))
            if not result.get("ok"):
                raise RuntimeError(result.get("error", "Unknown upload error"))
            return result
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            retry_after = 0
            try:
                parsed = json.loads(err_body)
                retry_after = int(parsed.get("retry_after") or 0)
            except Exception:
                pass
            if not retry_after:
                m = re.search(r"retry after (\d+)", err_body, re.IGNORECASE)
                if m:
                    retry_after = int(m.group(1))

            if (exc.code == 429 or retry_after > 0) and attempt < max_attempts:
                wait_sec = max(5, retry_after + 1)
                print(
                    f"[RATE LIMIT] Telegram asked to wait {wait_sec}s "
                    f"(attempt {attempt}/{max_attempts})..."
                )
                time.sleep(wait_sec)
                continue

            if exc.code in (502, 503, 504) and attempt < max_attempts:
                wait_sec = 3 * attempt
                print(f"[RETRY] HTTP {exc.code}, retrying in {wait_sec}s...")
                time.sleep(wait_sec)
                continue

            raise RuntimeError(f"HTTP {exc.code}: {err_body}") from exc


def post_chunk_to_worker(
    worker_url: str,
    chat_id: str,
    thread_id: str,
    owner_id: str,
    root_dir: str,
    auto_topic: bool,
    device: str,
    file_item: dict,
    chunk_bytes: bytes,
    upload_filename: str,
    mime_type: str,
    sha256_hex: str,
    file_mtime_iso: str,
    chunk_info: str = "",
    access_key: str = "",
):
    boundary = f"----PyBackup{uuid.uuid4().hex}"
    crlf = b"\r\n"
    parts = []

    def add_field(name: str, value: str):
        if not value:
            return
        parts.append(f"--{boundary}".encode("utf-8"))
        parts.append(f'Content-Disposition: form-data; name="{name}"'.encode("utf-8"))
        parts.append(b"")
        parts.append(str(value).encode("utf-8"))

    add_field("chat_id", chat_id)
    add_field("message_thread_id", thread_id)
    add_field("owner_id", owner_id)
    add_field("root_path", root_dir)
    add_field("auto_topic", "true" if auto_topic else "false")
    add_field("device", device)
    add_field("relative_path", file_item["rel_path"])
    add_field("sha256", sha256_hex)
    add_field("file_mtime", file_mtime_iso)
    add_field("mime_type", mime_type)
    add_field("silent", "true")
    if chunk_info:
        add_field("chunk_info", chunk_info)
        add_field("total_size", str(file_item["size"]))

    parts.append(f"--{boundary}".encode("utf-8"))
    parts.append(
        f'Content-Disposition: form-data; name="file"; filename="{upload_filename}"'.encode(
            "utf-8"
        )
    )
    parts.append(f"Content-Type: {mime_type}".encode("utf-8"))
    parts.append(b"")
    parts.append(chunk_bytes)
    parts.append(f"--{boundary}--".encode("utf-8"))
    parts.append(b"")

    body = crlf.join(parts)
    headers = {
        "User-Agent": "TelegramFileBackup/1.0",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Content-Length": str(len(body)),
    }
    if access_key:
        headers["X-Access-Key"] = access_key

    return send_multipart_with_retry(
        f"{worker_url}/api/backup", body, headers, timeout=180
    )


def post_group_to_worker(
    worker_url: str,
    chat_id: str,
    thread_id: str,
    owner_id: str,
    root_dir: str,
    auto_topic: bool,
    device: str,
    file_item: dict,
    chunk_tuples: list,  # list of (part_filename, bytes)
    mime_type: str,
    sha256_hex: str,
    file_mtime_iso: str,
    chunk_range: str,
    total_parts: int,
    access_key: str = "",
):
    boundary = f"----PyBackupGroup{uuid.uuid4().hex}"
    crlf = b"\r\n"
    parts = []

    def add_field(name: str, value: str):
        if not value:
            return
        parts.append(f"--{boundary}".encode("utf-8"))
        parts.append(f'Content-Disposition: form-data; name="{name}"'.encode("utf-8"))
        parts.append(b"")
        parts.append(str(value).encode("utf-8"))

    add_field("chat_id", chat_id)
    add_field("message_thread_id", thread_id)
    add_field("owner_id", owner_id)
    add_field("root_path", root_dir)
    add_field("auto_topic", "true" if auto_topic else "false")
    add_field("device", device)
    add_field("original_name", file_item["name"])
    add_field("relative_path", file_item["rel_path"])
    add_field("sha256", sha256_hex)
    add_field("file_mtime", file_mtime_iso)
    add_field("mime_type", mime_type)
    add_field("chunk_range", chunk_range)
    add_field("total_parts", str(total_parts))
    add_field("total_size", str(file_item["size"]))
    add_field("silent", "true")

    for part_name, chunk_bytes in chunk_tuples:
        parts.append(f"--{boundary}".encode("utf-8"))
        parts.append(
            f'Content-Disposition: form-data; name="files"; filename="{part_name}"'.encode(
                "utf-8"
            )
        )
        parts.append(f"Content-Type: {mime_type}".encode("utf-8"))
        parts.append(b"")
        parts.append(chunk_bytes)

    parts.append(f"--{boundary}--".encode("utf-8"))
    parts.append(b"")

    body = crlf.join(parts)
    headers = {
        "User-Agent": "TelegramFileBackup/1.0",
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Content-Length": str(len(body)),
    }
    if access_key:
        headers["X-Access-Key"] = access_key

    return send_multipart_with_retry(
        f"{worker_url}/api/backup-group", body, headers, timeout=240
    )


def upload_file_or_chunks(
    worker_url: str,
    chat_id: str,
    thread_id: str,
    owner_id: str,
    root_dir: str,
    auto_topic: bool,
    device: str,
    file_item: dict,
    access_key: str = "",
):
    mime_type = mimetypes.guess_type(file_item["name"])[0] or "application/octet-stream"
    sha256_hex = file_sha256(file_item["full_path"])
    file_mtime_iso = mtime_ns_to_iso(file_item["mtime_ns"])

    if file_item["size"] <= CHUNK_BYTES:
        with open(file_item["full_path"], "rb") as fp:
            data = fp.read()
        return post_chunk_to_worker(
            worker_url=worker_url,
            chat_id=chat_id,
            thread_id=thread_id,
            owner_id=owner_id,
            root_dir=root_dir,
            auto_topic=auto_topic,
            device=device,
            file_item=file_item,
            chunk_bytes=data,
            upload_filename=file_item["name"],
            mime_type=mime_type,
            sha256_hex=sha256_hex,
            file_mtime_iso=file_mtime_iso,
            access_key=access_key,
        )

    total_parts = math.ceil(file_item["size"] / GROUP_CHUNK_BYTES)
    # Group into batches of 2..4 chunks (<= 80 MB per Worker request)
    batches = []
    idx = 0
    while idx < total_parts:
        rem = total_parts - idx
        take = 3 if rem == 5 else min(4, rem)
        batches.append((idx, idx + take))
        idx += take

    first_result = None
    with open(file_item["full_path"], "rb") as fp:
        for b_start, b_end in batches:
            chunk_tuples = []
            for part_idx in range(b_start, b_end):
                chunk_data = fp.read(GROUP_CHUNK_BYTES)
                part_name = f"{file_item['name']}.part{part_idx + 1:03d}"
                chunk_tuples.append((part_name, chunk_data))
            chunk_range = f"{b_start + 1}-{b_end}"
            print(f"  [MEDIA GROUP {chunk_range}/{total_parts}] {file_item['name']}...")
            res = post_group_to_worker(
                worker_url=worker_url,
                chat_id=chat_id,
                thread_id=thread_id,
                owner_id=owner_id,
                root_dir=root_dir,
                auto_topic=auto_topic,
                device=device,
                file_item=file_item,
                chunk_tuples=chunk_tuples,
                mime_type=mime_type,
                sha256_hex=sha256_hex,
                file_mtime_iso=file_mtime_iso,
                chunk_range=chunk_range,
                total_parts=total_parts,
                access_key=access_key,
            )
            if first_result is None:
                first_result = res
    return first_result


def fetch_d1_state(worker_url: str, chat_id: str, device: str, root_dir: str, access_key: str):
    qs = urllib.parse.urlencode(
        {"chat_id": chat_id, "device": device, "root_path": root_dir}
    )
    try:
        res = http_json(f"{worker_url}/api/state?{qs}", method="GET", access_key=access_key)
        if res.get("ok") and res.get("d1_enabled"):
            return True, res.get("folders", {}), res.get("files", {})
        return False, {}, {}
    except Exception as exc:
        print(f"[WARN] Could not fetch D1 state (using local SQLite): {exc}")
        return False, {}, {}


def push_d1_state(
    worker_url: str,
    chat_id: str,
    owner_id: str,
    device: str,
    root_dir: str,
    folders_to_sync: list,
    files_to_sync: list,
    access_key: str,
):
    if not folders_to_sync and not files_to_sync:
        return
    try:
        http_json(
            f"{worker_url}/api/state",
            method="POST",
            payload={
                "chat_id": chat_id,
                "owner_id": owner_id,
                "device": device,
                "root_path": root_dir,
                "folders": folders_to_sync,
                "files": files_to_sync,
            },
            access_key=access_key,
        )
    except Exception as exc:
        print(f"[WARN] Failed to sync state to D1: {exc}")


def send_backup_log(
    worker_url: str,
    log_chat_id: str,
    thread_id: str,
    text: str,
    access_key: str = "",
):
    if not log_chat_id or not text:
        return
    try:
        http_json(
            f"{worker_url}/api/log",
            method="POST",
            payload={
                "chat_id": log_chat_id,
                "message_thread_id": thread_id,
                "text": text,
            },
            access_key=access_key,
        )
    except Exception as exc:
        print(f"[WARN] Could not send log message: {exc}")


def run_sync_cycle(
    conn: sqlite3.Connection,
    root_dir: str,
    worker_url: str,
    chat_id: str,
    thread_id: str,
    owner_id: str,
    auto_topic: bool,
    device: str,
    access_key: str,
    d1_enabled: bool,
    log_chat_id: str = "",
):
    stored_folders, stored_files = load_local_state(conn)
    folder_map, direct_files_map, child_dirs_map = compute_merkle_tree(root_dir)

    root_info = folder_map["."]
    prev_root = stored_folders.get(".")
    if prev_root and prev_root["folder_hash"] == root_info["folder_hash"]:
        return 0, 0  # Nothing changed anywhere in root_dir

    changed_folders = []
    synced_files = []
    uploaded_count = 0
    failed_count = 0

    def inspect_dir(rel_dir: str):
        nonlocal uploaded_count, failed_count
        current_info = folder_map[rel_dir]
        prev_info = stored_folders.get(rel_dir)

        if prev_info and prev_info["folder_hash"] == current_info["folder_hash"]:
            return  # Entire subtree is identical -> skip

        print(
            f"[CHANGE] {rel_dir} (files: {current_info['file_count']}, "
            f"bytes: {current_info['total_bytes']})"
        )

        dir_had_failure = False
        folder_uploaded = 0
        for f in direct_files_map.get(rel_dir, []):
            if f["size"] == 0:
                continue

            prev_file = stored_files.get(f["rel_path"])
            if (
                prev_file
                and prev_file["size"] == f["size"]
                and prev_file["mtime_ns"] == f["mtime_ns"]
            ):
                continue

            try:
                print(f"[UPLOAD] {f['rel_path']} ({f['size']} bytes)...")
                res = upload_file_or_chunks(
                    worker_url,
                    chat_id,
                    thread_id,
                    owner_id,
                    root_dir,
                    auto_topic,
                    device,
                    f,
                    access_key,
                )
                msg_id = res.get("message_id")
                tg_file_id = res.get("tg_file_id", "")
                save_local_file(conn, f["rel_path"], f["size"], f["mtime_ns"], msg_id)
                synced_files.append(
                    {
                        "rel_path": f["rel_path"],
                        "size": f["size"],
                        "mtime_ns": f["mtime_ns"],
                        "message_id": msg_id,
                        "tg_file_id": tg_file_id,
                    }
                )
                uploaded_count += 1
                folder_uploaded += 1
                print(f"[OK] {f['rel_path']} -> Telegram msg #{msg_id}")
                time.sleep(UPLOAD_DELAY_SEC)
            except Exception as exc:
                failed_count += 1
                dir_had_failure = True
                print(f"[FAIL] {f['rel_path']}: {exc}")

        if folder_uploaded > 0 and not dir_had_failure:
            full_folder = (
                root_dir
                if rel_dir == "."
                else (
                    f"{root_dir}{rel_dir}"
                    if root_dir.endswith(("\\", "/"))
                    else f"{root_dir}\\{rel_dir}" if os.name == "nt" else f"{root_dir}/{rel_dir}"
                )
            )
            target_log_chat = log_chat_id or chat_id
            log_text = (
                f"✅ <b>Folder Backed Up</b>\n"
                f"<code>{full_folder}</code>\n"
                f"Uploaded: {folder_uploaded} file(s) | Device: {device}"
            )
            send_backup_log(worker_url, target_log_chat, thread_id, log_text, access_key)
            time.sleep(UPLOAD_DELAY_SEC)

        for child_rel in child_dirs_map.get(rel_dir, []):
            inspect_dir(child_rel)

        if not dir_had_failure and failed_count == 0:
            changed_folders.append(current_info)

    inspect_dir(".")

    if changed_folders:
        save_local_folders(conn, changed_folders)

    return uploaded_count, failed_count


def compute_local_db_hash(conn: sqlite3.Connection) -> str:
    h = hashlib.sha256()
    for rel_path, size, mtime_ns in conn.execute(
        "SELECT rel_path, size, mtime_ns FROM backed_up_files ORDER BY rel_path"
    ):
        h.update(f"F|{rel_path}|{size}|{mtime_ns}\n".encode("utf-8"))
    for rel_dir, fhash in conn.execute(
        "SELECT rel_dir, folder_hash FROM folder_hashes ORDER BY rel_dir"
    ):
        h.update(f"D|{rel_dir}|{fhash}\n".encode("utf-8"))
    return h.hexdigest()


def encrypt_snapshot_bytes(raw_bytes: bytes, passphrase: str) -> bytes:
    """Zero-dependency authenticated encryption: PBKDF2-HMAC-SHA256 + SHA256-CTR + HMAC-SHA256."""
    salt = os.urandom(16)
    master = hashlib.pbkdf2_hmac("sha256", passphrase.encode("utf-8"), salt, 100_000, dklen=64)
    enc_key, mac_key = master[:32], master[32:]
    nonce = os.urandom(16)

    compressed = gzip.compress(raw_bytes, compresslevel=6)
    out = bytearray(len(compressed))
    counter = 0
    for i in range(0, len(compressed), 32):
        ks = hashlib.sha256(enc_key + nonce + counter.to_bytes(8, "big")).digest()
        block = compressed[i : i + 32]
        for j, b in enumerate(block):
            out[i + j] = b ^ ks[j]
        counter += 1

    payload = b"TGBK1" + salt + nonce + bytes(out)
    tag = hmac.new(mac_key, payload, hashlib.sha256).digest()
    return payload + tag


def sync_encrypted_db_if_changed(
    conn: sqlite3.Connection,
    db_path: str,
    root_dir: str,
    worker_url: str,
    chat_id: str,
    thread_id: str,
    owner_id: str,
    device: str,
    access_key: str = "",
) -> bool:
    """
    Compares local DB hash with D1 checkpoint hash.
    If identical -> 0 writes!
    If changed -> encrypts local DB, uploads to Telegram, and updates 1 D1 checkpoint row.
    """
    local_hash = compute_local_db_hash(conn)
    qs = urllib.parse.urlencode(
        {"chat_id": chat_id, "device": device, "root_path": root_dir}
    )
    try:
        cp = http_json(f"{worker_url}/api/checkpoint?{qs}", method="GET", access_key=access_key)
        if cp.get("ok") and cp.get("db_hash") == local_hash:
            return False  # No changes -> 0 writes!
    except Exception:
        pass

    conn.commit()
    with open(db_path, "rb") as fp:
        raw_db = fp.read()

    secret = access_key or owner_id or chat_id
    encrypted = encrypt_snapshot_bytes(raw_db, secret)
    safe_dev = re.sub(r"[^a-zA-Z0-9._-]+", "_", device)[:32]
    snap_name = f"state_{safe_dev}_{hashlib.sha256(root_dir.encode()).hexdigest()[:6]}.db.enc"

    res = post_chunk_to_worker(
        worker_url=worker_url,
        chat_id=chat_id,
        thread_id=thread_id,
        owner_id=owner_id,
        root_dir=root_dir,
        auto_topic=False,
        device=device,
        file_item={
            "name": snap_name,
            "rel_path": snap_name,
            "size": len(encrypted),
        },
        chunk_bytes=encrypted,
        upload_filename=snap_name,
        mime_type="application/octet-stream",
        sha256_hex=local_hash,
        file_mtime_iso=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        access_key=access_key,
    )
    msg_id = int(res.get("message_id") or 0)

    try:
        http_json(
            f"{worker_url}/api/checkpoint",
            method="POST",
            payload={
                "chat_id": chat_id,
                "device": device,
                "root_path": root_dir,
                "db_hash": local_hash,
                "snapshot_msg_id": msg_id,
            },
            access_key=access_key,
        )
    except Exception as exc:
        print(f"[WARN] Failed to save checkpoint: {exc}")

    return True


def main():
    parser = argparse.ArgumentParser(
        description="Zero-dependency Python Merkle-hash folder backup watcher for Telegram"
    )
    parser.add_argument("--dir", required=True, help="Root directory to watch & back up")
    parser.add_argument("--url", required=True, help="Cloudflare Worker URL")
    parser.add_argument("--chat", required=True, help="Target Telegram Chat ID")
    parser.add_argument(
        "--thread-id", default="", help="Optional Forum Topic ID (message_thread_id)"
    )
    parser.add_argument(
        "--auto-topic",
        action="store_true",
        help="Auto-create a Telegram Forum Topic for each folder (requires Manage Topics admin right)",
    )
    parser.add_argument(
        "--owner-id",
        default="",
        help="Your Telegram User ID (for Bot File Shelf). Send /myid to the bot to get it.",
    )
    parser.add_argument("--device", default=socket.gethostname(), help="Device name tag")
    parser.add_argument("--key", default="", help="Optional Worker ACCESS_KEY")
    parser.add_argument(
        "--interval",
        type=int,
        default=180,
        help="Background poll interval in seconds (default: 180 = 3 minutes)",
    )
    parser.add_argument(
        "--once", action="store_true", help="Run a single backup check and exit"
    )
    parser.add_argument(
        "--db",
        default="",
        help="Path to local SQLite DB (default: <dir>/backup_state.db)",
    )
    args = parser.parse_args()

    root_dir = os.path.abspath(args.dir)
    if not os.path.isdir(root_dir):
        print(f"Error: Directory does not exist: {root_dir}", file=sys.stderr)
        sys.exit(1)

    worker_url = args.url.rstrip("/")
    db_path = args.db or os.path.join(root_dir, "backup_state.db")
    conn = init_db(db_path)

    local_count = conn.execute("SELECT COUNT(*) FROM backed_up_files").fetchone()[0]
    if local_count == 0:
        d1_enabled, d1_folders, d1_files = fetch_d1_state(
            worker_url, args.chat, args.device, root_dir, args.key
        )
        if d1_enabled and d1_files:
            print(f"Seeded {len(d1_files)} file(s) from Cloudflare D1")
            for rel_path, info in d1_files.items():
                save_local_file(
                    conn, rel_path, info["size"], str(info["mtime_ns"]), info.get("message_id")
                )

    print(f"Watching: {root_dir}")
    topic_note = f" (topic #{args.thread_id})" if args.thread_id else ""
    print(f"Target:   {worker_url} -> chat_id {args.chat}{topic_note} (device: {args.device})")

    owner_id = args.owner_id.strip() or (args.chat.strip() if not args.chat.strip().startswith("-") else "")
    last_hourly_sync = 0.0

    while True:
        uploaded, failed = run_sync_cycle(
            conn,
            root_dir,
            worker_url,
            args.chat,
            args.thread_id,
            owner_id,
            args.auto_topic,
            args.device,
            args.key,
            False,
        )
        if uploaded or failed:
            print(f"Cycle complete: {uploaded} uploaded, {failed} failed.")
        now_ts = time.time()
        if now_ts - last_hourly_sync >= 3600:
            last_hourly_sync = now_ts
            if sync_encrypted_db_if_changed(
                conn,
                db_path,
                root_dir,
                worker_url,
                args.chat,
                args.thread_id,
                owner_id,
                args.device,
                args.key,
            ):
                print("[SYNC] Encrypted local DB snapshot updated in Telegram.")
            print(f"Cycle complete: {uploaded} uploaded, {failed} failed.")
        if args.once:
            break
        time.sleep(max(5, args.interval))


if __name__ == "__main__":
    main()
