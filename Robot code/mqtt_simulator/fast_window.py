"""Tk desktop view for the separately backed Fast Simulation mode."""
import queue
import math
import threading
import tkinter as tk
from tkinter import messagebox, ttk
import webbrowser

from fast_run import MAX_ROBOTS, MAX_TASKS, WEB, WAREHOUSE, FastRun, Stack, fast_stack_lock, warehouse_layout


def open_window(parent, authorize):
    current = getattr(parent, "_fast_window", None)
    if current and current.winfo_exists():
        current.lift()
        return
    view = tk.Toplevel(parent)
    parent._fast_window = view
    parent._fast_runtime = FastWindow(view, authorize)


class FastWindow:
    COLORS = {"TRAVELLING": "#22d3ee", "WAIT_PERMISSION": "#fbbf24", "REVIEW_ROUTE": "#fbbf24",
              "WAIT_VERIFICATION": "#c084fc", "RECOVERY_HOLD": "#fb7185", "OFFLINE": "#64748b"}

    def __init__(self, window, authorize):
        self.window = window
        self.authorize = authorize
        self.messages = queue.SimpleQueue()
        self.stop_event = self.worker = None
        self.pending_reset = False
        self.robots = []
        scene, self.layout = warehouse_layout()
        self.checkpoints = {anchor["arucoId"]: anchor for anchor in scene["anchors"]}
        self.corridors = scene["corridors"]
        self.intersections = set(scene["intersections"])
        self.robot_count, self.task_count = tk.IntVar(value=100), tk.IntVar(value=100)
        self.rerouting = tk.BooleanVar(value=True)
        self.metrics = tk.StringVar(value="Chưa chạy")
        self.phase = tk.StringVar(value="Chọn số robot và task để bắt đầu.")
        self.follow = tk.StringVar(value="Tự chọn")
        window.title("SmartFleet · Fast Simulation")
        window.geometry("1240x740")
        window.minsize(900, 595)
        window.protocol("WM_DELETE_WINDOW", self.close)

        header = ttk.Frame(window, padding=(16, 12))
        header.pack(fill="x")
        ttk.Label(header, text="Fast Simulation", font=("Segoe UI", 18, "bold")).pack(side="left")
        ttk.Button(header, text="Mở SmartFleet tải lớn", command=lambda: webbrowser.open(WEB)).pack(side="right")
        controls = ttk.Frame(window, padding=(16, 0, 16, 10))
        controls.pack(fill="x")
        ttk.Label(controls, text="Bản đồ").pack(side="left")
        ttk.Combobox(controls, state="readonly", width=38, values=(WAREHOUSE,),
                     textvariable=tk.StringVar(value=WAREHOUSE)).pack(side="left", padx=(6, 15))
        ttk.Label(controls, text="Robot").pack(side="left")
        ttk.Spinbox(controls, from_=1, to=MAX_ROBOTS, textvariable=self.robot_count, width=6).pack(side="left", padx=6)
        ttk.Label(controls, text="Task").pack(side="left")
        ttk.Spinbox(controls, from_=1, to=MAX_TASKS, textvariable=self.task_count, width=7).pack(side="left", padx=6)
        self.start_button = ttk.Button(controls, text="Fast Simulation", command=self.start)
        self.start_button.pack(side="left", padx=(8, 4))
        self.stop_button = ttk.Button(controls, text="Dừng", command=self.stop, state="disabled")
        self.stop_button.pack(side="left", padx=4)
        self.reset_button = ttk.Button(controls, text="Reset database demo", command=self.reset)
        self.reset_button.pack(side="right")

        status = ttk.Frame(window, padding=(16, 4, 16, 4))
        status.pack(fill="x")
        ttk.Label(status, textvariable=self.metrics, font=("Segoe UI", 13, "bold")).pack(side="left")
        self.reroute_button = ttk.Checkbutton(status, text="Định tuyến lại", variable=self.rerouting)
        self.reroute_button.pack(side="left", padx=12)
        follow = ttk.Combobox(status, state="readonly", textvariable=self.follow, width=12,
                              values=("Tự chọn", "Tất cả", *(f"FAST{i + 1:03}" for i in range(MAX_ROBOTS))))
        follow.pack(side="right")
        follow.bind("<<ComboboxSelected>>", lambda _: self.draw())
        ttk.Label(status, text="Theo dõi xe").pack(side="right", padx=6)
        ttk.Label(window, textvariable=self.phase, padding=(16, 0, 16, 8)).pack(anchor="w")
        self.canvas = tk.Canvas(window, background="#0d182b", highlightthickness=0)
        self.canvas.pack(fill="both", expand=True, padx=16)
        self.canvas.bind("<Configure>", lambda _: self.draw())
        self.log = tk.Text(window, height=6, wrap="word", state="disabled", background="#f0f4f8",
                           font=("Consolas", 10), highlightthickness=0)
        self.log.pack(fill="x", padx=16, pady=(8, 14))
        window.after(100, self.poll)

    def launch(self, action, can_stop):
        if self.worker and self.worker.is_alive():
            return
        self.start_button.configure(state="disabled")
        self.reroute_button.configure(state="disabled")
        self.reset_button.configure(state="disabled")
        self.stop_button.configure(state="normal" if can_stop else "disabled")
        self.stop_event = threading.Event()

        def target():
            try:
                with fast_stack_lock():
                    action()
            except Exception as exc:
                self.messages.put(("error", str(exc)))
            finally:
                self.messages.put(("done", None))

        self.worker = threading.Thread(target=target, name="smartfleet-fast-demo", daemon=False)
        self.worker.start()

    def start(self):
        if not self.authorize():
            return
        try:
            count, tasks = self.robot_count.get(), self.task_count.get()
            if not 1 <= count <= MAX_ROBOTS or not 1 <= tasks <= MAX_TASKS:
                raise ValueError(f"Chọn 1–{MAX_ROBOTS} robot và 1–{MAX_TASKS} task.")
        except (ValueError, tk.TclError) as exc:
            messagebox.showerror("Cấu hình chưa hợp lệ", str(exc), parent=self.window)
            return
        self.robots = []
        self.metrics.set(f"{count} robot được chọn  ·  {tasks} task dự kiến")
        self.phase.set("Đang chuẩn bị phiên mô phỏng.")
        rerouting = self.rerouting.get()
        self.launch(lambda: FastRun(Stack(rerouting=rerouting), count, tasks, lambda k, v: self.messages.put((k, v)),
                                    self.stop_event, keep_alive=True).run(), can_stop=True)

    def stop(self):
        if self.stop_event and self.authorize():
            self.stop_event.set()
            self.stop_button.configure(state="disabled")
            self.phase.set("Đang dừng. Task đang chạy có thể cần reset phiên demo.")

    def reset(self):
        if not self.authorize():
            return
        if not messagebox.askyesno("Reset Fast Simulation",
                                   "Tạo một database trống cho cổng 8097? Database của phiên cũ được giữ làm bản lưu.",
                                   parent=self.window):
            return
        if self.worker and self.worker.is_alive():
            self.pending_reset = True
            self.stop_event.set()
            self.reset_button.configure(state="disabled")
            return
        self.do_reset()

    def do_reset(self):
        def action():
            archived = Stack().reset()
            self.messages.put(("reset", archived))

        self.phase.set("Đang tạo phiên database mới.")
        self.launch(action, can_stop=False)

    def close(self):
        if self.worker and self.worker.is_alive():
            messagebox.showinfo("Fast Simulation", "Đợi tác vụ kết thúc hoặc bấm Dừng trước khi đóng.",
                                parent=self.window)
            return
        self.window.destroy()

    def poll(self):
        newest = None
        while not self.messages.empty():
            kind, value = self.messages.get_nowait()
            if kind == "snapshot":
                newest = value
                continue
            if kind == "parked":
                self.reset_button.configure(state="normal")
            if kind in ("log", "error", "reset"):
                if kind == "reset":
                    newest = ([], 0, 0, 0, 0, 0)
                    value = "Đã tạo database mới. Bản lưu: " + value
                self.phase.set(value)
                self.log.configure(state="normal")
                self.log.insert("end", value + "\n")
                self.log.see("end")
                self.log.configure(state="disabled")
            elif kind == "done":
                self.start_button.configure(state="normal")
                self.reroute_button.configure(state="normal")
                self.reset_button.configure(state="normal")
                self.stop_button.configure(state="disabled")
                if self.pending_reset:
                    self.pending_reset = False
                    self.window.after(150, self.do_reset)
        if newest:
            self.robots, created, completed, failed, total, seconds = newest
            online = sum(r[1] != "OFFLINE" for r in self.robots)
            moving = sum(r[1] == "TRAVELLING" for r in self.robots)
            self.metrics.set(f"{online} robot · {moving} đang chạy  ·  {created}/{total} task  ·  {completed} hoàn tất  ·  "
                             f"{failed} lỗi  ·  {seconds:.1f} s")
            self.draw()
        self.window.after(100, self.poll)

    def draw(self):
        c = self.canvas
        c.delete("all")
        width, height = max(c.winfo_width(), 500), max(c.winfo_height(), 260)
        sx = (width - 100) / (self.layout["columns"] - 1)
        sy = (height - 87) / (self.layout["rows"] - 1)

        def point(col, row):
            return 50 + sx * col, 42 + sy * row

        for left, right, title, color in (
            (0.45, 10.65, "KỆ HÀNG & LỐI LẤY", "#11243c"),
            (11.35, 15.65, "TRỤC GIAO THÔNG", "#192737"),
            (16.35, 26.65, "ĐÓNG GÓI & CHỜ XUẤT", "#102d36"),
        ):
            x1, y1 = point(left, 1.45)
            x2, y2 = point(right, 11.6)
            c.create_rectangle(x1, y1, x2, y2, fill=color, outline="#31485e")
            c.create_text((x1 + x2) / 2, 17, text=title, fill="#e2e8f0", font=("Segoe UI", 10, "bold"))
        for first, last in self.corridors:
            start, end = self.checkpoints[first], self.checkpoints[last]
            c.create_line(*point(start["col"], start["row"]), *point(end["col"], end["row"]),
                          fill="#7294aa", width=2)
        for qr, anchor in self.checkpoints.items():
            role = anchor["operationalRole"]
            x, y = point(anchor["col"], anchor["row"])
            if role == "CHARGING":
                c.create_rectangle(x-6, y-6, x+6, y+6, fill="#34d399", outline="")
                c.create_text(x + 11, y, anchor="w", text=f"QR{qr}", fill="#a7f3d0")
            elif role == "WAITING" or qr in self.intersections:
                color = "#fbbf24" if role == "WAITING" else "#fb923c"
                c.create_rectangle(x-4, y-4, x+4, y+4, fill=color, outline="")
        for row in range(2, 12):
            _, y = point(1, row)
            c.create_text(25, y, text=f"{row - 1:02}", fill="#b6c6dd", font=("Segoe UI", 9))
            for col in range(1, 11):
                x, _ = point(col, row)
                c.create_rectangle(x - sx*.38, y - sy*.37, x + sx*.38, y - sy*.19,
                                   fill="#416589", outline="")
            for col in range(17, 27):
                x, _ = point(col, row)
                c.create_rectangle(x - sx*.36, y + sy*.2, x + sx*.36, y + sy*.35,
                                   fill="#27646d", outline="")

        selected = self.follow.get()
        if selected == "Tự chọn":
            active = next((r for r in self.robots if r[1] == "TRAVELLING"),
                          next((r for r in self.robots if r[5]), None))
            selected = active[0] if active else ""
        focus = next((r for r in self.robots if r[0] == selected), None)
        if focus and len(focus[5]) > 1:
            c.create_line(*(i for pair in focus[5] for i in point(*pair)),
                          fill="#67e8f9", width=3, dash=(7, 4), arrow="last")
        radius = max(4, min(9, sx * .27, sy * .28))
        for code, state, col, row, yaw, _ in self.robots:
            x, y = point(col, row)
            if code == selected:
                c.create_oval(x-radius-5, y-radius-5, x+radius+5, y+radius+5, outline="#eff6ff", width=2)
            c.create_oval(x-radius, y-radius, x+radius, y+radius, fill=self.COLORS.get(state, "#4ade80"), outline="")
            angle = math.radians(yaw)
            c.create_line(x, y, x - math.sin(angle) * radius * .75, y - math.cos(angle) * radius * .75,
                          fill="#0d182b", width=2, arrow="last", arrowshape=(3, 4, 2))
            if code == selected:
                c.create_text(x, y - radius - 10, text=code, fill="#eff6ff", font=("Segoe UI", 8, "bold"))
        c.create_text(16, height - 17, anchor="w", fill="#adc4e0",
                      text="Ô vàng: vùng đệm   ·   Ô cam: giao lộ   ·   Ô xanh: sạc   ·   Xe lam: di chuyển   ·   Xe tím: giao nhận   ·   Xe vàng: chờ quyền")


if __name__ == "__main__":
    from app import authorize_dialog

    root = tk.Tk()
    session = None

    def authorized():
        global session
        session = authorize_dialog(root, session)
        return bool(session)

    FastWindow(root, authorized)
    root.mainloop()
