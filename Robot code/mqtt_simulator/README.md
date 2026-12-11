# SmartFleet MQTT Simulator

| Web | Chế độ | Dữ liệu |
| --- | --- | --- |
| `localhost:8080` | SmartFleet chính | Theo cấu hình của dự án chính |
| `127.0.0.1:8096` | `app.py` · Map 1 với R01/R02, giao nhận thủ công và thử tình huống lỗi | PostgreSQL riêng · MQTT `18886` |
| `127.0.0.1:8097` | `fast_window.py` · 1–100 robot và 1–500 task, giao nhận tự động | PostgreSQL riêng · MQTT `18888` |

Hai demo dùng chung image backend/web nhưng có project Docker Compose, broker và volume riêng. Có thể chạy cùng cổng 8080. Hai demo tự khởi tạo dữ liệu, chạy với Python và Docker Desktop, không cần file SQL của nhóm, Aiven, Webots hay JetRacer.

## Chuẩn bị trên máy mới

Checkout nhánh `feat/aiven-warehouses-task-resume` mới nhất. Mở PowerShell ở thư mục gốc repo, bật Docker Desktop và dùng Python có Tkinter. Tạo image từ source của nhánh như sau.

```powershell
python -m pip install paho-mqtt==2.1.0
docker build -f deploy/backend.Dockerfile -t smartfleet-backend .
docker build -f deploy/frontend.Dockerfile -t smartfleet-web .
python "Robot code/mqtt_simulator/demo_stack.py" up
```

Chạy lại hai lệnh `docker build` khi cần cập nhật image theo source mới. `demo_stack.py up` dùng image có sẵn để khởi động 8096 và chuẩn bị quyền trạm. Chạy `python "Robot code/mqtt_simulator/demo_stack.py" status` để xem container. `db-init` là bước khởi tạo một lần và sẽ thoát sau khi hoàn tất.

## Demo hai robot trên cổng 8096

```powershell
python "Robot code/mqtt_simulator/app.py"
```

Mật khẩu mặc định của các tài khoản demo `admin`, `operator` và `maintenance` là `12345678`. Dùng `admin` tại nút **Bật simulator**, `operator` để tạo/giao task và xác minh giao nhận, và `maintenance` cho recovery. Stack tự cấp quyền cho `operator` ở các trạm giao nhận demo và giữ các trạm đã gán cho người khác. Chạy `python "Robot code/mqtt_simulator/demo_stack.py" stations` để bổ sung quyền trạm cho stack đang chạy.

1. Chọn R01 ở QR0 hướng Bắc. Nếu bật cả hai xe, đặt R02 ở QR4 hướng Đông. Bấm **Bật simulator** và chờ từng xe báo **READY**.
2. Mở [web demo 8096](http://127.0.0.1:8096) bằng tài khoản `operator`. Tạo task **MANUAL** lấy ở **QR0 · Dairy Area**, giao ở **QR2 · Snacks & Sweets**, rồi giao cho R01. Ở từng trạm, xác minh bằng mã kiện của task và xác nhận lấy/giao khi robot đang chờ. Kiểm tra mission kết thúc ở trạng thái **COMPLETED**.
3. Để kiểm tra sự cố, chọn robot và nhấn một kịch bản như **Bỏ lỡ mã kế tiếp** khi có task. **Mất MQTT 8 s** áp dụng cho toàn bộ robot trong app vì chúng dùng chung một kết nối. Giao diện ghi các lệnh, báo cáo và ACK để đối chiếu với SmartFleet.
4. Khi backend còn assignment hoặc khóa giao lộ, hoàn tất recovery bên SmartFleet trước. Sau đó dùng **Định vị lại** để gửi READY mới. Nếu robot vẫn ở Maintenance, kiểm tra các incident và xác nhận đưa robot về Available bằng thao tác Maintenance thông thường. **Tắt simulator** chỉ thực hiện khi tài khoản Admin còn hiệu lực và không có assignment đang chạy.

## Phạm vi demo

- READY, giao task, checkpoint theo thứ tự, chờ grant giao lộ, xác minh lấy/giao và hoàn tất.
- Pause/Resume với phiên controller còn giữ, cancel/force-cancel nhận ACK dừng, và recovery qua backend.
- Mất marker, LiDAR có vật cản hoặc mất scan, pin thấp, ACK bị bỏ qua hoặc báo cáo trùng, mất MQTT, restart và nạp pin mô phỏng thủ công.
- Không tự phê duyệt recovery, không tự xác minh hàng, không cấp quyền chạy khi thiếu chỉ thị điều phối mới.
- Stack dự phòng chạy Map 1 và Manual Charging. Các luồng di chuyển đến trạm sạc, Webots 3D, ArUco thật và động học JetRacer nằm ngoài phạm vi của simulator này.

## Kiểm tra

Chạy unit test offline từ thư mục gốc repo.

```powershell
python -m unittest discover -s "Robot code/mqtt_simulator" -p "test_*.py"
```

Chạy `python "Robot code/mqtt_simulator/check_demo.py"` trên stack riêng khi GUI chưa kết nối broker và không có assignment đang chạy. Bài kiểm tra tạo dữ liệu demo, chuẩn bị quyền Operator tại hai trạm nếu trạm chưa được gán và sử dụng quy trình Maintenance để phục hồi ca lỗi.

## Fast Simulation

Giữ stack 8096 chạy để đăng nhập Admin. Trong `app.py`, bấm **Fast Simulation · 100 robot**, hoặc mở cửa sổ riêng bằng `python "Robot code/mqtt_simulator/fast_window.py"`. Dùng tài khoản `admin` của 8096. Chọn số xe và số task, ví dụ **10 xe / 20 task** cho lượt đầu, rồi bấm **Fast Simulation** để khởi động 8097. Script chuẩn bị bản đồ, registry và quyền trạm khi cần.

- Bản đồ có 10 lối kệ, khu đóng gói, trục gom xe và hai hành lang chuyển hàng với bốn checkpoint vùng đệm. Hai nhánh xuất phục vụ hai cụm lối kệ. Mỗi nhiệm vụ đi từ lối kệ qua trục gom và vùng đệm đến trạm giao. Mô phỏng bố trí theo luồng kho từ khu lấy hàng tới đóng gói và xuất hàng. [Mecalux – Warehouse layouts](https://www.interlakemecalux.com/warehouse-manual/warehouse-design/warehouse-layout)

- Ở cửa sổ Fast Simulation, chọn **Theo dõi xe** để thấy tuyến và hướng di chuyển. Ô vàng biểu thị vùng đệm. Cổng **8097** nhận vị trí giữa các checkpoint qua kênh pose MQTT/SignalR có sẵn. Robot vẫn gửi sự kiện tới checkpoint riêng và phải nhận quyền di chuyển từ backend.
- Mở [web demo 8097](http://127.0.0.1:8097) để xem nhiệm vụ. Script tạo task qua API và tự gửi xác nhận lấy/giao bằng tài khoản `operator` của 8097 khi robot đã tới đúng trạm và hệ thống xác nhận vị trí còn mới. Robot hoàn tất nhiệm vụ thì đỗ ở trạm giao cuối. Cửa sổ vẫn giữ kết nối cho đội xe đã đỗ. Dùng nút **Dừng** nếu cần kết thúc lượt đang chạy.
- Web 8097 dùng ba tài khoản demo giống cổng 8096, mặc định cùng mật khẩu `12345678`. **Reset database demo** tạo volume database và backend-state trống cho riêng cổng 8097. Volume cũ được giữ, nên có thể lưu lịch sử một lượt demo. Khi hoàn tất reset, bấm **Fast Simulation** để tạo lại map và nhiệm vụ.
