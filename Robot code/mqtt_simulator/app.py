"""SmartFleet MQTT simulator desktop interface."""
from datetime import datetime, timezone
import json
import queue
import socket
import time
import tkinter as tk
from tkinter import messagebox, simpledialog, ttk
from urllib.error import HTTPError
import webbrowser

import paho.mqtt.client as mqtt

from demo_stack import API, MQTT_PORT, ROOT, api
from engine import HEADINGS, IDENTITIES, SUBSCRIPTIONS, Robot


def admin_session(username, password):
    session = api("auth/login", {"usernameOrEmail": username, "password": password})
    if "Administrator" not in session["user"]["roles"]:
        raise PermissionError("Chỉ tài khoản Administrator của stack demo được bật hoặc tắt simulator.")
    return session


def authorize_dialog(parent, session):
    if session:
        expiry = datetime.fromisoformat(session["expiresAtUtc"].replace("Z", "+00:00"))
        if expiry > datetime.now(timezone.utc):
            return session
    username = simpledialog.askstring("SmartFleet demo", "Tài khoản Administrator",
                                      initialvalue="admin", parent=parent)
    if not username:
        return None
    password = simpledialog.askstring("SmartFleet demo", "Mật khẩu Admin của stack demo",
                                      show="•", parent=parent)
    if not password:
        return None
    try:
        return admin_session(username, password)
    except (HTTPError, OSError, PermissionError) as exc:
        messagebox.showerror("Không đăng nhập được", str(exc), parent=parent)
        return None


class Transport:
    def __init__(self, codes=IDENTITIES, port=MQTT_PORT, client_id="smartfleet-mqtt-script-demo"):
        self.codes, self.port = tuple(codes), port
        self.inbox = queue.SimpleQueue()
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id)
        self.client.on_connect = self.on_connect
        self.client.on_disconnect = lambda *_: self.inbox.put(("connection", False))
        self.client.on_message = lambda _, __, message: self.inbox.put(("message", message))

    def on_connect(self, client, userdata, flags, reason, properties):
        if not reason.is_failure:
            client.subscribe([(f"smartfleet/robot/{code}/{topic}", 1)
                              for code in self.codes for topic in SUBSCRIPTIONS])
        self.inbox.put(("connection", not reason.is_failure))

    def start(self):
        self.client.connect("127.0.0.1", self.port, keepalive=10)
        self.client.loop_start()

    def stop(self):
        self.client.disconnect()
        self.client.loop_stop()

    def publish(self, code, topic, data):
        self.client.publish(f"smartfleet/robot/{code}/{topic}", json.dumps(data),
                            qos=0 if topic in ("telemetry", "pose") else 1, retain=False)

    def updates(self, robots):
        while not self.inbox.empty():
            kind, value = self.inbox.get_nowait()
            if kind == "connection":
                for robot in robots.values():
                    robot.set_connection(value)
            else:
                _, _, code, topic = value.topic.split("/")
                if code in robots and not value.retain:
                    try:
                        robots[code].receive(time.monotonic(), topic, json.loads(value.payload))
                    except (KeyError, TypeError, ValueError, IndexError) as exc:
                        robots[code].fail("Invalid backend message: " + str(exc))


class Window:
    def __init__(self, root):
        self.root = root
        self.robots, self.session, self.transport = {}, None, None
        self.offline_until = None
        self.selected = tk.StringVar(value=IDENTITIES[0])
        self.summary = tk.StringVar(value="Simulator đang tắt")
        root.title("SmartFleet · MQTT Simulator — Map 1")
        root.geometry("1020x690")
        root.minsize(805, 580)
        root.protocol("WM_DELETE_WINDOW", self.close)
        toolbar = ttk.Frame(root, padding=10)
        toolbar.pack(fill="x")
        ttk.Button(toolbar, text="Bật simulator", command=self.start).pack(side="left")
        ttk.Button(toolbar, text="Tắt simulator", command=self.stop).pack(side="left", padx=6)
        ttk.Button(toolbar, text="Mở SmartFleet demo", command=lambda: webbrowser.open(API)).pack(side="left")
        ttk.Button(toolbar, text="Fast Simulation · 100 robot", command=self.open_fast).pack(side="left", padx=6)
        ttk.Label(toolbar, textvariable=self.summary).pack(side="right")

        setup = ttk.LabelFrame(root, text="Vị trí ban đầu · Map 1", padding=8)
        setup.pack(fill="x", padx=10)
        self.config = {}
        for row, code in enumerate(IDENTITIES):
            enabled = tk.BooleanVar(value=row == 0)
            qr = tk.IntVar(value=(0, 4)[row])
            heading = tk.StringVar(value=("N", "E")[row])
            battery = tk.IntVar(value=85)
            self.config[code] = enabled, qr, heading, battery
            ttk.Checkbutton(setup, text=code, variable=enabled).grid(row=row, column=0, sticky="w")
            ttk.Label(setup, text="Checkpoint").grid(row=row, column=1, padx=8)
            ttk.Spinbox(setup, from_=0, to=8, textvariable=qr, width=6).grid(row=row, column=2)
            ttk.Label(setup, text="Hướng").grid(row=row, column=3, padx=8)
            ttk.Combobox(setup, values=tuple(HEADINGS), textvariable=heading, state="readonly", width=5).grid(row=row, column=4)
            ttk.Label(setup, text="Pin %").grid(row=row, column=5, padx=8)
            ttk.Spinbox(setup, from_=0, to=100, textvariable=battery, width=6).grid(row=row, column=6)
        ttk.Label(setup, text="Checkpoint được ẩn khi simulator bật").grid(row=0, column=7, padx=16)

        row = ttk.Frame(root, padding=10)
        row.pack(fill="x")
        ttk.Combobox(row, values=IDENTITIES, textvariable=self.selected, state="readonly", width=5).pack(side="left")
        for label, action in (
            ("Bỏ lỡ mã kế tiếp", "miss"), ("Mất định vị", "lost"), ("Vật cản", "block"),
            ("Mất scan", "scan"), ("Khôi phục LiDAR", "clear"), ("Pin yếu", "battery"),
            ("Mất MQTT 8 s", "offline"), ("Định vị lại", "recover"),
        ):
            ttk.Button(row, text=label, command=lambda action=action: self.inject(action)).pack(side="left", padx=2)
        optional = ttk.Frame(root, padding=(10, 0, 10, 8))
        optional.pack(fill="x")
        extra_cases = {"Mất một ACK": "drop_ack", "Gửi lại event trùng": "duplicate",
                       "Restart controller": "restart"}
        selected_case = tk.StringVar(value=next(iter(extra_cases)))
        ttk.Combobox(optional, values=tuple(extra_cases), textvariable=selected_case,
                     state="readonly", width=22).pack(side="left")
        ttk.Button(optional, text="Gây lỗi giao thức", command=lambda: self.inject(extra_cases[selected_case.get()])).pack(side="left", padx=6)

        panes = ttk.Panedwindow(root, orient="horizontal")
        panes.pack(fill="both", expand=True, padx=10, pady=(0, 10))
        self.canvas = tk.Canvas(panes, background="#edf5f8", width=470, highlightthickness=0)
        panes.add(self.canvas, weight=3)
        log_frame = ttk.Frame(panes)
        self.timeline = tk.Text(log_frame, width=43, state="disabled", wrap="word")
        bar = ttk.Scrollbar(log_frame, orient="vertical", command=self.timeline.yview)
        self.timeline.configure(yscrollcommand=bar.set)
        bar.pack(side="right", fill="y")
        self.timeline.pack(side="left", expand=True, fill="both")
        panes.add(log_frame, weight=2)
        manifest = json.loads((ROOT / "simulation/config/scene-manifest.json").read_text(encoding="utf-8"))
        self.markers = {anchor["arucoId"]: (anchor["col"], anchor["row"]) for anchor in manifest["anchors"]}
        self.root.after(125, self.poll)

    def open_fast(self):
        if self.authorized():
            from fast_window import open_window
            open_window(self.root, self.authorized)

    def log(self, code, message):
        self.timeline.configure(state="normal")
        self.timeline.insert("end", f"{time.strftime('%H:%M:%S')} {code} {message}\n")
        if int(self.timeline.index("end").split(".")[0]) > 650:
            self.timeline.delete("1.0", "101.0")
        self.timeline.see("end")
        self.timeline.configure(state="disabled")

    def authorized(self):
        self.session = authorize_dialog(self.root, self.session)
        return bool(self.session)

    def start(self):
        if self.transport or not self.authorized():
            return
        try:
            transport = Transport()
            robots = {}
            for code, (enabled, qr, heading, battery) in self.config.items():
                if enabled.get():
                    if qr.get() not in self.markers:
                        raise ValueError("Chọn checkpoint hợp lệ trên Map 1.")
                    robot = Robot(code, qr.get(), heading.get(), battery.get(), transport.publish, self.log)
                    robots[code] = robot
            if not robots or len({r.position for r in robots.values()}) != len(robots):
                raise ValueError("Chọn ít nhất một robot và đặt các robot ở checkpoint khác nhau.")
            transport.start()
            self.transport, self.robots = transport, robots
            self.log("ADMIN", "Đã bật simulator: " + ", ".join(robots))
        except (ValueError, OSError, tk.TclError) as exc:
            messagebox.showerror("Chưa bật simulator", str(exc))

    def stop(self):
        if not self.transport:
            return True
        if not self.authorized():
            return False
        try:
            if self.active_assignment():
                messagebox.showinfo("Task còn chạy", "Hãy hoàn tất hoặc recovery task mô phỏng trên SmartFleet trước khi tắt.")
                return False
        except (OSError, HTTPError) as exc:
            messagebox.showerror("Chưa kiểm tra được nhiệm vụ", str(exc))
            return False
        self.transport.stop()
        self.transport = self.offline_until = None
        self.robots = {}
        self.log("ADMIN", "Đã tắt simulator")
        return True

    def active_assignment(self, code=None):
        tasks = api("task-interventions", token=self.session["accessToken"])
        return any(t["assignmentStatus"] == "ACTIVE" and (code is None or t["robotCode"] == code)
                   for t in tasks)

    def close(self):
        fast = getattr(self.root, "_fast_runtime", None)
        if fast and fast.worker and fast.worker.is_alive():
            fast.window.lift()
            fast.close()
            return
        if self.stop():
            self.root.destroy()

    def inject(self, action):
        robot = self.robots.get(self.selected.get())
        if not robot or not self.authorized():
            return
        try:
            if action == "miss":
                robot.progress_fault = "MISSED_CHECKPOINT"
            elif action == "lost":
                robot.lose_localization()
            elif action in ("block", "scan", "clear"):
                robot.lidar = {"block": "CRITICAL", "scan": "NO_SCAN_DATA", "clear": "CLEAR"}[action]
            elif action == "battery":
                robot.battery.percent = 9
            elif action in ("drop_ack", "duplicate"):
                robot.ack_fault = "DROP" if action == "drop_ack" else "DUPLICATE"
            elif action == "restart":
                robot.restart()
            elif action == "offline" and self.offline_until is None:
                self.transport.stop()
                for active in self.robots.values():
                    active.set_connection(False)
                self.offline_until = time.monotonic() + 8
            elif action == "recover":
                if self.active_assignment(robot.code):
                    raise ValueError("Maintenance cần xử lý assignment đang mở trên SmartFleet trước.")
                crossings = api("navigation/intersections", token=self.session["accessToken"])
                if any(c.get("heldRobotCode") == robot.code or c.get("activeRobotCode") == robot.code
                       or (c.get("recovery") or {}).get("robotCode") == robot.code for c in crossings):
                    raise ValueError("Maintenance cần hoàn tất recovery tại giao lộ trước.")
                qr = simpledialog.askinteger("Recovery", "Checkpoint Maintenance đã ghi khi đặt xe trở lại",
                                             initialvalue=robot.position)
                if qr is None:
                    return
                if qr not in self.markers:
                    raise ValueError("Checkpoint không thuộc Map 1.")
                robot.relocalize(qr, self.config[robot.code][2].get())
            self.log(robot.code, "Kịch bản: " + action)
        except (ValueError, OSError, HTTPError) as exc:
            messagebox.showerror("Kịch bản chưa thực hiện", str(exc))

    def poll(self):
        now = time.monotonic()
        if self.transport:
            if self.offline_until is not None and now >= self.offline_until:
                try:
                    self.transport.start()
                    self.offline_until = None
                except OSError:
                    self.offline_until = now + 5
            self.transport.updates(self.robots)
            for robot in self.robots.values():
                robot.tick(now)
        self.summary.set("  ·  ".join(
            f"{r.code} {r.state}" + (" · READY" if r.ready else "") for r in self.robots.values()
        ) or "Simulator đang tắt")
        self.draw()
        self.root.after(125, self.poll)

    def draw(self):
        c = self.canvas
        c.delete("all")
        width, height = max(c.winfo_width(), 280), max(c.winfo_height(), 230)
        cols, rows = zip(*self.markers.values())
        def project(col, row):
            return (50 + (width - 100) * (col - min(cols)) / max(1, max(cols) - min(cols)),
                    50 + (height - 100) * (row - min(rows)) / max(1, max(rows) - min(rows)))
        positions = {qr: project(col, row) for qr, (col, row) in self.markers.items()}
        for qr, (col, row) in self.markers.items():
            for other, (oc, orow) in self.markers.items():
                if other > qr and ((col == oc and abs(row - orow) == 2) or (row == orow and abs(col - oc) == 2)):
                    c.create_line(*positions[qr], *positions[other], fill="#99b7c7", width=4)
        if not self.robots:
            for qr, (x, y) in positions.items():
                c.create_oval(x-6, y-6, x+6, y+6, fill="#ffffff", outline="#426b80")
                c.create_text(x, y-17, text=f"QR{qr}")
        for robot in self.robots.values():
            x, y = positions[robot.position]
            c.create_oval(x-11, y-11, x+11, y+11, fill="#047857" if robot.connected else "#64748b")
            c.create_text(x, y+23, text=robot.code)


def main():
    # A local singleton prevents two GUI instances from using the same robot identities.
    with socket.socket() as lock:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            lock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            lock.bind(("127.0.0.1", 18887))
        except OSError:
            raise SystemExit("The simulator UI is already open or its local lock port is occupied.")
        root = tk.Tk()
        Window(root)
        root.mainloop()


if __name__ == "__main__":
    main()
