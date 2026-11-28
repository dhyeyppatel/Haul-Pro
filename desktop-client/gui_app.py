#!/usr/bin/env python3
"""
Telegram Personal File Backup - Desktop GUI (Windows / macOS / Linux)
---------------------------------------------------------------------
- Hardcoded Worker URL (clean UI, no Worker URL field).
- Defaults to Full Device backup (User folders + local drives), with optional
  folder/file browsing.
- Single "Backup" button (always continuous background Merkle-hash sync).
- Closing the window (X) hides it to background and keeps backing up;
  re-launching the .exe brings the window back. Use "Quit App" to exit.
"""

import ctypes
import hashlib
import json
import os
import queue
import socket
import sys
import threading
import time
import tkinter as tk
from tkinter import filedialog, scrolledtext, ttk

import auto_backup

WORKER_URL = "https://media-hosting.dhyeyp254.workers.dev"
FULL_DEVICE_VALUE = "__FULL_DEVICE__"
FULL_DEVICE_DISPLAY = "Full Device (User Folders + Local Drives)"
SINGLE_INSTANCE_PORT = 47291

CONFIG_DIR = os.path.join(
    os.environ.get("APPDATA") or os.path.expanduser("~"), "TelegramFileBackup"
)
CONFIG_PATH = os.path.join(CONFIG_DIR, "config.json")


def get_full_device_roots():
    """Returns local drives starting with D:\\ (and other non-C drives), then C:\\."""
    roots = []
    if os.name == "nt":
        other_drives = []
        has_c = False
        try:
            bitmask = ctypes.windll.kernel32.GetLogicalDrives()
            for idx in range(26):
                if bitmask & (1 << idx):
                    letter = chr(65 + idx)
                    drive = f"{letter}:\\"
                    drive_type = ctypes.windll.kernel32.GetDriveTypeW(drive)
                    # 2 = DRIVE_REMOVABLE, 3 = DRIVE_FIXED
                    if drive_type in (2, 3) and os.path.isdir(drive):
                        if letter.upper() == "C":
                            has_c = True
                        else:
                            other_drives.append(drive)
        except Exception:
            pass
        # Start with D:\ (and any other drives) first, then C:\
        other_drives.sort(key=lambda d: (0 if d.upper().startswith("D:") else 1, d))
        roots.extend(other_drives)
        if has_c and os.path.isdir("C:\\"):
            roots.append("C:\\")
    if not roots:
        roots.append(os.path.expanduser("~"))
    return roots


def db_path_for_root(root_dir: str) -> str:
    os.makedirs(CONFIG_DIR, exist_ok=True)
    digest = hashlib.sha256(root_dir.encode("utf-8")).hexdigest()[:12]
    return os.path.join(CONFIG_DIR, f"state_{digest}.db")


def try_wake_existing_instance() -> bool:
    """If another instance is already running, ask it to show its window and return True."""
    try:
        with socket.create_connection(("127.0.0.1", SINGLE_INSTANCE_PORT), timeout=0.5) as s:
            s.sendall(b"SHOW")
        return True
    except OSError:
        return False


class BackupApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title("Telegram Personal File Backup")
        self.root.geometry("760x660")
        self.root.configure(bg="#0b1120")
        try:
            base = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(__file__)))
            icon_path = os.path.join(base, "app_icon.ico")
            if os.path.exists(icon_path):
                self.root.iconbitmap(icon_path)
        except Exception:
            pass

        self.log_queue = queue.Queue()
        self.stop_event = threading.Event()
        self.worker_thread = None

        self._setup_styles()
        self._build_ui()
        self._load_config()
        self._start_ipc_listener()
        self.root.protocol("WM_DELETE_WINDOW", self.hide_to_background)
        self._poll_logs()

    def _setup_styles(self):
        style = ttk.Style()
        style.theme_use("clam")
        style.configure("TFrame", background="#0b1120")
        style.configure("Card.TFrame", background="#111827", relief="flat")
        style.configure(
            "TLabel", background="#111827", foreground="#f1f5f9", font=("Segoe UI", 9)
        )
        style.configure(
            "Header.TLabel",
            background="#0b1120",
            foreground="#f1f5f9",
            font=("Segoe UI", 14, "bold"),
        )
        style.configure(
            "Sub.TLabel",
            background="#0b1120",
            foreground="#94a3b8",
            font=("Segoe UI", 9),
        )
        style.configure(
            "Section.TLabel",
            background="#111827",
            foreground="#38bdf8",
            font=("Segoe UI", 10, "bold"),
        )
        style.configure(
            "TCheckbutton",
            background="#111827",
            foreground="#f1f5f9",
            font=("Segoe UI", 9),
        )
        style.configure("TButton", font=("Segoe UI", 9, "bold"), padding=6)

    def _entry(self, parent, textvariable, show="", readonly=False):
        return tk.Entry(
            parent,
            textvariable=textvariable,
            show=show,
            state="readonly" if readonly else "normal",
            readonlybackground="#0b1120",
            bg="#0b1120",
            fg="#f1f5f9",
            insertbackground="#f1f5f9",
            relief="solid",
            bd=1,
            highlightthickness=1,
            highlightbackground="#334155",
            highlightcolor="#0ea5e9",
            font=("Segoe UI", 9),
        )

    def _build_ui(self):
        outer = ttk.Frame(self.root, padding=14)
        outer.pack(fill="both", expand=True)

        ttk.Label(outer, text="Telegram Personal File Backup", style="Header.TLabel").pack(
            anchor="w"
        )
        ttk.Label(
            outer,
            text="Append-only Merkle-hash backup. Closing (X) keeps it running in the background.",
            style="Sub.TLabel",
        ).pack(anchor="w", pady=(0, 10))

        # --- Card 1: Telegram Destination ---
        c1 = ttk.Frame(outer, style="Card.TFrame", padding=12)
        c1.pack(fill="x", pady=(0, 10))
        ttk.Label(c1, text="1. Telegram Destination", style="Section.TLabel").grid(
            row=0, column=0, columnspan=4, sticky="w", pady=(0, 8)
        )

        self.var_chat = tk.StringVar()
        self.var_thread = tk.StringVar()
        self.var_owner = tk.StringVar()
        self.var_device = tk.StringVar(value=socket.gethostname())
        self.var_log_chat = tk.StringVar()
        self.var_key = tk.StringVar()

        fields = [
            ("Chat ID:", self.var_chat, 1, 0, 1, ""),
            ("Forum Topic ID (opt):", self.var_thread, 1, 2, 1, ""),
            ("Telegram User ID (opt):", self.var_owner, 2, 0, 1, ""),
            ("Device Name:", self.var_device, 2, 2, 1, ""),
            ("Log Chat ID (opt):", self.var_log_chat, 3, 0, 1, ""),
            ("Personal Key (/mykey):", self.var_key, 3, 2, 1, "*"),
        ]
        for label, var, r, c, span, show in fields:
            ttk.Label(c1, text=label).grid(row=r, column=c, sticky="w", padx=(0, 6), pady=4)
            ent = self._entry(c1, var, show=show)
            ent.grid(row=r, column=c + 1, columnspan=span, sticky="ew", padx=(0, 10), pady=4)

        c1.columnconfigure(1, weight=1)
        c1.columnconfigure(3, weight=1)

        btn_row1 = ttk.Frame(c1, style="Card.TFrame")
        btn_row1.grid(row=4, column=0, columnspan=4, sticky="w", pady=(6, 0))
        ttk.Button(
            btn_row1, text="Save & Verify Bot Access", command=self.verify_chat
        ).pack(side="left", padx=(0, 8))
        self.lbl_verify = ttk.Label(btn_row1, text="Not verified", foreground="#94a3b8")
        self.lbl_verify.pack(side="left")

        # --- Card 2: Backup Scope & Schedule ---
        c2 = ttk.Frame(outer, style="Card.TFrame", padding=12)
        c2.pack(fill="x", pady=(0, 10))
        ttk.Label(c2, text="2. Backup Scope & Schedule", style="Section.TLabel").grid(
            row=0, column=0, columnspan=4, sticky="w", pady=(0, 8)
        )

        self.var_dir = tk.StringVar(value=FULL_DEVICE_DISPLAY)
        self.selected_dir = FULL_DEVICE_VALUE
        self.var_interval = tk.StringVar(value="3")
        self.var_auto_topic = tk.BooleanVar(value=False)

        ttk.Label(c2, text="Backup Source:").grid(row=1, column=0, sticky="w", padx=(0, 6))
        self._entry(c2, self.var_dir, readonly=True).grid(
            row=1, column=1, sticky="ew", padx=(0, 8)
        )
        ttk.Button(c2, text="Browse Folder...", command=self.pick_folder).grid(
            row=1, column=2, padx=(0, 6)
        )
        ttk.Button(c2, text="Full Device", command=self.reset_full_device).grid(
            row=1, column=3
        )

        opts = ttk.Frame(c2, style="Card.TFrame")
        opts.grid(row=2, column=0, columnspan=4, sticky="ew", pady=(8, 4))
        ttk.Label(opts, text="Check every (minutes):").pack(side="left", padx=(0, 6))
        ent_int = self._entry(opts, self.var_interval)
        ent_int.configure(width=6)
        ent_int.pack(side="left", padx=(0, 16))
        ttk.Checkbutton(
            opts,
            text="Auto-create Forum Topic per folder",
            variable=self.var_auto_topic,
        ).pack(side="left")

        btn_row2 = ttk.Frame(c2, style="Card.TFrame")
        btn_row2.grid(row=3, column=0, columnspan=4, sticky="w", pady=(8, 0))
        self.btn_backup = ttk.Button(
            btn_row2, text="Backup", command=self.start_backup
        )
        self.btn_backup.pack(side="left", padx=(0, 8))
        self.btn_stop = ttk.Button(
            btn_row2, text="Stop", command=self.stop_backup, state="disabled"
        )
        self.btn_stop.pack(side="left", padx=(0, 8))
        ttk.Button(btn_row2, text="Upload Files...", command=self.upload_single_files).pack(
            side="left", padx=(0, 8)
        )
        ttk.Button(btn_row2, text="Quit App", command=self.quit_app).pack(side="left")

        c2.columnconfigure(1, weight=1)

        # --- Card 3: Activity Log ---
        c3 = ttk.Frame(outer, style="Card.TFrame", padding=12)
        c3.pack(fill="both", expand=True)
        ttk.Label(c3, text="3. Activity Log", style="Section.TLabel").pack(
            anchor="w", pady=(0, 6)
        )
        self.log_box = scrolledtext.ScrolledText(
            c3,
            bg="#0b1120",
            fg="#e2e8f0",
            insertbackground="#f1f5f9",
            font=("Consolas", 9),
            relief="solid",
            bd=1,
            state="disabled",
        )
        self.log_box.pack(fill="both", expand=True)

    def _start_ipc_listener(self):
        def listen():
            try:
                srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                srv.bind(("127.0.0.1", SINGLE_INSTANCE_PORT))
                srv.listen(2)
                while True:
                    conn, _ = srv.accept()
                    with conn:
                        data = conn.recv(64)
                        if b"SHOW" in data:
                            self.root.after(0, self.show_window)
            except OSError:
                pass

        threading.Thread(target=listen, daemon=True).start()

    def show_window(self):
        self.root.deiconify()
        self.root.lift()
        self.root.focus_force()

    def hide_to_background(self):
        self.log("Window hidden; continuing in background. Re-open app to view.")
        self.root.withdraw()

    def quit_app(self):
        self.stop_event.set()
        self.root.destroy()
        os._exit(0)

    def log(self, msg: str):
        ts = time.strftime("%H:%M:%S")
        self.log_queue.put(f"[{ts}] {msg}")

    def _poll_logs(self):
        while not self.log_queue.empty():
            line = self.log_queue.get_nowait()
            self.log_box.configure(state="normal")
            self.log_box.insert("end", line + "\n")
            self.log_box.see("end")
            self.log_box.configure(state="disabled")
        self.root.after(150, self._poll_logs)

    def _load_config(self):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as fp:
                cfg = json.load(fp)
            self.var_chat.set(cfg.get("chat", ""))
            self.var_thread.set(cfg.get("thread", ""))
            self.var_owner.set(cfg.get("owner", ""))
            self.var_device.set(cfg.get("device", socket.gethostname()))
            self.var_log_chat.set(cfg.get("log_chat", ""))
            self.var_key.set(cfg.get("key", ""))
            saved_dir = cfg.get("dir", FULL_DEVICE_VALUE) or FULL_DEVICE_VALUE
            self.selected_dir = saved_dir
            self.var_dir.set(
                FULL_DEVICE_DISPLAY if saved_dir == FULL_DEVICE_VALUE else saved_dir
            )
            self.var_interval.set(str(cfg.get("interval", "3")))
            self.var_auto_topic.set(bool(cfg.get("auto_topic", False)))
        except Exception:
            pass

    def _save_config(self):
        os.makedirs(CONFIG_DIR, exist_ok=True)
        cfg = {
            "chat": self.var_chat.get().strip(),
            "thread": self.var_thread.get().strip(),
            "owner": self.var_owner.get().strip(),
            "device": self.var_device.get().strip() or socket.gethostname(),
            "log_chat": self.var_log_chat.get().strip(),
            "key": self.var_key.get().strip(),
            "dir": self.selected_dir,
            "interval": self.var_interval.get().strip() or "3",
            "auto_topic": bool(self.var_auto_topic.get()),
        }
        with open(CONFIG_PATH, "w", encoding="utf-8") as fp:
            json.dump(cfg, fp, indent=2)
        return cfg

    def pick_folder(self):
        chosen = filedialog.askdirectory(title="Select Folder to Back Up")
        if chosen:
            self.selected_dir = os.path.abspath(chosen)
            self.var_dir.set(self.selected_dir)
            self._save_config()

    def reset_full_device(self):
        self.selected_dir = FULL_DEVICE_VALUE
        self.var_dir.set(FULL_DEVICE_DISPLAY)
        self._save_config()

    def verify_chat(self):
        cfg = self._save_config()
        if not cfg["chat"]:
            self.lbl_verify.configure(text="Enter Chat ID.", foreground="#ef4444")
            return

        self.lbl_verify.configure(text="Verifying...", foreground="#38bdf8")

        def worker():
            try:
                res = auto_backup.http_json(
                    f"{WORKER_URL}/api/verify-chat",
                    method="POST",
                    payload={"chat_id": cfg["chat"]},
                    access_key=cfg["key"],
                )
                if not res.get("ok"):
                    err = res.get("error", "Verification failed")
                    self.root.after(
                        0, lambda: self.lbl_verify.configure(text=err, foreground="#ef4444")
                    )
                    self.log(f"[VERIFY FAIL] {err}")
                    return
                chat_title = res["chat"]["title"]
                is_forum = res["chat"].get("is_forum", False)
                can_topics = res.get("can_manage_topics", False)
                msg = f"Connected: {chat_title} ({res['member_status']})"
                if is_forum:
                    self.root.after(0, lambda: self.var_auto_topic.set(can_topics))
                    msg += (
                        " [Forum: Topics OK]"
                        if can_topics
                        else " [Forum: Needs Manage Topics]"
                    )
                color = "#10b981" if res.get("can_post") else "#f59e0b"
                self.root.after(0, lambda: self.lbl_verify.configure(text=msg, foreground=color))
                self.log(f"[VERIFY OK] {msg}")
            except Exception as exc:
                self.root.after(
                    0, lambda: self.lbl_verify.configure(text=str(exc), foreground="#ef4444")
                )
                self.log(f"[VERIFY ERROR] {exc}")

        threading.Thread(target=worker, daemon=True).start()

    def _run_sync_worker(self):
        cfg = self._save_config()
        if not cfg["chat"]:
            self.log("[ERROR] Please enter your Telegram Chat ID.")
            self.root.after(0, self._set_idle_buttons)
            return

        if cfg["dir"] == FULL_DEVICE_VALUE:
            roots = get_full_device_roots()
        else:
            root_dir = os.path.abspath(cfg["dir"])
            if not os.path.isdir(root_dir):
                self.log(f"[ERROR] Folder does not exist: {root_dir}")
                self.root.after(0, self._set_idle_buttons)
                return
            roots = [root_dir]

        owner_id = cfg["owner"] or (cfg["chat"] if not cfg["chat"].startswith("-") else "")
        interval_sec = max(10, int(float(cfg["interval"] or 3) * 60))

        self.log(f"Backup started for {len(roots)} location(s): {', '.join(roots)}")
        last_hourly_sync = {}
        seeded_from_d1 = set()

        while not self.stop_event.is_set():
            total_uploaded = 0
            total_failed = 0

            for root_dir in roots:
                if self.stop_event.is_set():
                    break
                try:
                    db_path = db_path_for_root(root_dir)
                    conn = auto_backup.init_db(db_path)

                    # Only fetch from D1 once if local SQLite DB is completely empty
                    if root_dir not in seeded_from_d1:
                        seeded_from_d1.add(root_dir)
                        local_count = conn.execute(
                            "SELECT COUNT(*) FROM backed_up_files"
                        ).fetchone()[0]
                        if local_count == 0:
                            d1_enabled, d1_folders, d1_files = auto_backup.fetch_d1_state(
                                WORKER_URL, cfg["chat"], cfg["device"], root_dir, cfg["key"]
                            )
                            if d1_enabled and d1_files:
                                for rel_path, info in d1_files.items():
                                    auto_backup.save_local_file(
                                        conn,
                                        rel_path,
                                        info["size"],
                                        str(info["mtime_ns"]),
                                        info.get("message_id"),
                                    )

                    uploaded, failed = auto_backup.run_sync_cycle(
                        conn,
                        root_dir,
                        WORKER_URL,
                        cfg["chat"],
                        cfg["thread"],
                        owner_id,
                        cfg["auto_topic"],
                        cfg["device"],
                        cfg["key"],
                        False,
                        cfg["log_chat"],
                    )

                    # Every 1 hour: compare local DB hash vs D1 checkpoint hash (0 writes if unchanged)
                    now_ts = time.time()
                    if now_ts - last_hourly_sync.get(root_dir, 0) >= 3600:
                        last_hourly_sync[root_dir] = now_ts
                        synced = auto_backup.sync_encrypted_db_if_changed(
                            conn,
                            db_path,
                            root_dir,
                            WORKER_URL,
                            cfg["chat"],
                            cfg["thread"],
                            owner_id,
                            cfg["device"],
                            cfg["key"],
                        )
                        if synced:
                            self.log(f"[SYNC] Encrypted DB snapshot updated for {root_dir}")

                    conn.close()
                    total_uploaded += uploaded
                    total_failed += failed
                    if uploaded or failed:
                        self.log(f"[{root_dir}] {uploaded} uploaded, {failed} failed.")
                except Exception as exc:
                    self.log(f"[ERROR] {root_dir}: {exc}")

            if total_uploaded == 0 and total_failed == 0:
                self.log("No changes detected across device (Merkle hashes match).")

            self.stop_event.wait(interval_sec)

        self.root.after(0, self._set_idle_buttons)

    def _set_idle_buttons(self):
        self.btn_backup.configure(state="normal")
        self.btn_stop.configure(state="disabled")

    def start_backup(self):
        if self.worker_thread and self.worker_thread.is_alive():
            return
        self.stop_event.clear()
        self.btn_backup.configure(state="disabled")
        self.btn_stop.configure(state="normal")
        self.worker_thread = threading.Thread(
            target=self._run_sync_worker, daemon=True
        )
        self.worker_thread.start()

    def stop_backup(self):
        self.stop_event.set()
        self.log("Stopping background backup...")
        self._set_idle_buttons()

    def upload_single_files(self):
        cfg = self._save_config()
        if not cfg["chat"]:
            self.log("[ERROR] Enter your Telegram Chat ID first.")
            return
        paths = filedialog.askopenfilenames(title="Select Files to Back Up")
        if not paths:
            return
        owner_id = cfg["owner"] or (cfg["chat"] if not cfg["chat"].startswith("-") else "")

        def worker():
            for p in paths:
                try:
                    st = os.stat(p)
                    item = {
                        "name": os.path.basename(p),
                        "rel_path": os.path.basename(p),
                        "full_path": p,
                        "size": st.st_size,
                        "mtime_ns": str(st.st_mtime_ns),
                    }
                    self.log(f"[UPLOAD] {item['name']} ({item['size']} bytes)...")
                    res = auto_backup.upload_file_or_chunks(
                        WORKER_URL,
                        cfg["chat"],
                        cfg["thread"],
                        owner_id,
                        "Desktop Quick Upload",
                        cfg["auto_topic"],
                        cfg["device"],
                        item,
                        cfg["key"],
                    )
                    self.log(f"[OK] {item['name']} -> Telegram msg #{res.get('message_id')}")
                except Exception as exc:
                    self.log(f"[FAIL] {p}: {exc}")

        threading.Thread(target=worker, daemon=True).start()


def main():
    if try_wake_existing_instance():
        sys.exit(0)
    root = tk.Tk()
    BackupApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
