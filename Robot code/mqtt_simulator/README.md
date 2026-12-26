# SmartFleet MQTT Simulator

| Web | Chế độ | Dữ liệu |
| --- | --- | --- |
| `localhost:8080` | SmartFleet chính | Theo cấu hình của dự án chính |
| `127.0.0.1:8096` | `app.py` · Map 1 với R01/R02, giao nhận thủ công và thử tình huống lỗi | PostgreSQL riêng · MQTT `18886` |
| `127.0.0.1:8097` | `fast_window.py` · 1–100 robot và 1–500 task, giao nhận tự động | PostgreSQL riêng · MQTT `18888` |

Hai demo dùng project Docker Compose, broker và volume riêng. Cổng 8097 cũng có image backend/web riêng. Có thể chạy song song với cổng 8080. Hai demo tự khởi tạo dữ liệu từ cấu hình của chúng và chạy với Python và Docker Desktop.

## Chuẩn bị trên máy mới

Checkout nhánh `feat/dynamic-rerouting-100-robot-qa` để chạy Warehouse Layout V2. Mở PowerShell ở thư mục gốc repo, bật Docker Desktop và dùng Python có Tkinter. Tạo image từ source của nhánh như sau.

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
4. Hoàn tất recovery của assignment và giao lộ trên SmartFleet. Khi xe đã được thu hồi khỏi đường, Maintenance ghi nhận checkpoint đặt xe trở lại trên web. Sau khi nhận ACK dừng, dùng **Định vị lại** với đúng checkpoint đó để gửi READY mới. Nếu robot vẫn ở Maintenance, kiểm tra incident và xác nhận đưa robot về Available. **Tắt simulator** yêu cầu tài khoản Admin còn hiệu lực và fleet đã hết assignment đang chạy.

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

- **Warehouse Layout V2** là bản đồ 18×28 với 12 khu lưu trữ A–L, khu nhận hàng, đóng gói/phân loại, xuất hàng, chờ, sạc và dịch vụ. Bản đồ có 100 cặp ô nhận/giao ngoài trục chính và ba điểm sạc trong giới hạn 250 mã ArUco. Trục chính dùng làn một chiều và 16 giao lộ có điều phối. Các nhánh cụt có thể đi vào và đi ra, mỗi nhánh chỉ cho một robot của nhóm thực hiện task tại một thời điểm. Bộ chạy demo có tối đa sáu task đang hoạt động để giữ chỗ trống trên các vòng đường.

- Ở cửa sổ Fast Simulation, chọn **Theo dõi xe** để thấy tuyến và hướng di chuyển. Cổng **8097** nhận vị trí giữa các checkpoint qua kênh pose MQTT/SignalR có sẵn. Robot vẫn gửi sự kiện tới checkpoint riêng và phải nhận quyền di chuyển từ backend.
- Mở [web demo 8097](http://127.0.0.1:8097) để xem nhiệm vụ và pin. Script tạo task qua API và tự gửi xác nhận lấy/giao bằng tài khoản `operator` của 8097 khi robot đã tới đúng trạm và hệ thống xác nhận vị trí còn mới. Pin giảm khi robot đi theo tuyến. Sau khi hoàn tất nhiệm vụ, robot đỗ tại trạm giao cuối và sạc tại chỗ. Cửa sổ giữ kết nối cho đội xe đã đỗ. Dùng nút **Dừng** nếu cần kết thúc lượt đang chạy.
- Web 8097 dùng ba tài khoản demo giống cổng 8096, mặc định cùng mật khẩu `12345678`. **Reset database demo** tạo volume database và backend-state trống cho riêng cổng 8097. Volume cũ được giữ, nên có thể lưu lịch sử một lượt demo. Khi hoàn tất reset, bấm **Fast Simulation** để tạo lại map và nhiệm vụ.
- Sau khi hoàn tất task, bấm **Dừng** để kết thúc kết nối của lượt đó, rồi bấm **Fast Simulation** để chạy lượt mới trên cùng database. Lịch sử các lượt hoàn tất vẫn có trên web.
- Sau khi cập nhật source, đóng và mở lại cửa sổ Fast Simulation để nạp phiên bản bản đồ mới. Nếu database 8097 vẫn lưu một bản đồ kho thuộc phiên bản trước, dùng **Reset database demo** một lần để lưu phiên cũ và nạp bản đồ mới. Stack 8080, map Webots và dữ liệu 8096 dùng cấu hình riêng.
- **Định tuyến lại** bật theo mặc định. Bỏ chọn trước khi bấm Fast Simulation để chạy đối chứng trên cùng bản đồ. Backend dùng phiên bản tuyến riêng và trả tuyến đã lưu qua MQTT khi xe dừng tại checkpoint. Giao lộ và hành lang vẫn cấp quyền qua cơ chế hiện có.

Build riêng cho cổng 8097 trước khi chạy phiên bản mới.

```powershell
$env:PYTHONPATH = 'Robot code/mqtt_simulator'
python -c "from fast_run import Stack; stack=Stack(); stack.compose('build','backend','web'); stack.start()"
python "Robot code/mqtt_simulator/fast_window.py"
```

Chạy mô hình kiểm thử 10, 25, 50 và 100 robot ở các kịch bản ùn tắc và đóng đường. [Phương pháp và kết quả đo](../../docs/fleet-routing-benchmark.md)

```powershell
python "Robot code/mqtt_simulator/benchmark_routes.py"
```
