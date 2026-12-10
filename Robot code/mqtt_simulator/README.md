# SmartFleet MQTT Simulator

Phương án dự phòng cho **Map 1** khi không có JetRacer hoặc Webots. Simulator dùng robot demo R01/R02, broker và PostgreSQL riêng. Web SmartFleet nhận cập nhật qua SignalR của backend hiện tại. Bản đồ của simulator hiển thị robot theo checkpoint đã được báo cáo, không cần Webots hoặc camera.

## Khởi động

Từ thư mục gốc của repo với Docker Desktop đang chạy:

```powershell
python -m pip install paho-mqtt==2.1.0
python "Robot code/mqtt_simulator/demo_stack.py" up
python "Robot code/mqtt_simulator/app.py"
```

Lệnh `up` dùng image `smartfleet-backend` và `smartfleet-web` đã có. Nếu máy chưa có, chạy `docker compose build backend web` trong repo rồi thử lại. Giao diện SmartFleet của stack này ở **http://127.0.0.1:8096**. Broker demo chỉ lắng nghe trên loopback, cổng **18886**.

Mật khẩu mặc định của các tài khoản demo `admin`, `operator` và `maintenance` là `12345678`. Dùng `admin` tại nút **Bật simulator**, `operator` để tạo/giao task và xác minh giao nhận, và `maintenance` cho recovery. Cấu hình riêng nằm trong `demo.env`; phiên đăng nhập được giữ trong bộ nhớ ứng dụng. Stack tự cấp quyền cho `operator` ở các trạm giao nhận demo và giữ các trạm đã gán cho người khác. Chạy `python "Robot code/mqtt_simulator/demo_stack.py" stations` để bổ sung quyền trạm cho stack đang chạy.

1. Chọn R01, R02 hoặc cả hai. Nhập checkpoint xuất phát khác nhau, hướng và pin. Dùng QR0 hướng Bắc hoặc QR4 hướng Đông cho lượt đầu.
2. Bấm **Bật simulator**, chờ từng robot báo **READY**, rồi mở web demo. Tạo task MANUAL, chọn robot ảo và xác nhận lấy/giao qua đúng Operator của trạm. Checkpoint được ẩn trên khung bản đồ riêng khi simulator bật và hiện lại khi tắt.
3. Để kiểm tra sự cố, chọn robot và nhấn một kịch bản. **Mất MQTT 8 s** áp dụng cho toàn bộ robot trong app vì chúng dùng chung một kết nối. Giao diện ghi các lệnh, báo cáo và ACK để đối chiếu với SmartFleet.
4. Khi backend còn assignment hoặc khóa giao lộ, hoàn tất recovery bên SmartFleet trước. Sau đó dùng **Định vị lại** để gửi READY mới. Nếu robot vẫn ở Maintenance, kiểm tra các incident và xác nhận đưa robot về Available bằng thao tác Maintenance thông thường. **Tắt simulator** chỉ thực hiện khi tài khoản Admin còn hiệu lực và không có assignment đang chạy.

## Phạm vi demo

- READY, giao task, checkpoint theo thứ tự, chờ grant giao lộ, xác minh lấy/giao và hoàn tất.
- Pause/Resume với phiên controller còn giữ, cancel/force-cancel nhận ACK dừng, và recovery qua backend.
- Mất marker, LiDAR có vật cản hoặc mất scan, pin thấp, ACK bị bỏ qua hoặc báo cáo trùng, mất MQTT, restart và nạp pin mô phỏng thủ công.
- Không tự phê duyệt recovery, không tự xác minh hàng, không cấp quyền chạy khi thiếu chỉ thị điều phối mới.
- Stack dự phòng chạy Map 1 và Manual Charging. Các luồng di chuyển đến trạm sạc, Webots 3D, ArUco thật và động học JetRacer nằm ngoài phạm vi của simulator này.

## Kiểm tra

Chạy `python "Robot code/mqtt_simulator/check_demo.py"` trên stack riêng khi GUI chưa kết nối broker và không có assignment đang chạy. Bài kiểm tra tạo dữ liệu demo, chuẩn bị quyền Operator tại hai trạm nếu trạm chưa được gán và sử dụng quy trình Maintenance để phục hồi ca lỗi.

## Fast Simulation

Trong ứng dụng, bấm **Fast Simulation · 100 robot**, hoặc mở cửa sổ riêng bằng `python "Robot code/mqtt_simulator/fast_window.py"`. Dùng tài khoản Admin của bản demo 8096 để vào chế độ này. Cửa sổ cho chọn **1–100 robot** và **1–500 task**. Bấm **Fast Simulation** để tạo kho và chạy. Lần đầu cần chuẩn bị registry và quyền giao nhận của các trạm; những lần sau dùng lại cấu hình của phiên.

- Bản đồ có 10 lối kệ, khu đóng gói, trục gom xe và hai hành lang chuyển hàng với bốn checkpoint vùng đệm. Hai nhánh xuất phục vụ hai cụm lối kệ. Mỗi nhiệm vụ đi từ lối kệ qua trục gom và vùng đệm đến trạm giao. Mô phỏng bố trí theo luồng kho từ khu lấy hàng tới đóng gói và xuất hàng. [Mecalux – Warehouse layouts](https://www.interlakemecalux.com/warehouse-manual/warehouse-design/warehouse-layout)

- Ở cửa sổ Fast Simulation, chọn **Theo dõi xe** để thấy tuyến và hướng di chuyển. Ô vàng biểu thị vùng đệm. Cổng **8097** nhận vị trí giữa các checkpoint qua kênh pose MQTT/SignalR có sẵn. Robot vẫn gửi sự kiện tới checkpoint riêng và phải nhận quyền di chuyển từ backend.
- SmartFleet cổng **8097** nhận task qua API và robot qua MQTT. Xác minh lấy/giao dùng tài khoản Operator của stack tải lớn. Robot hoàn tất nhiệm vụ thì đỗ ở trạm giao cuối theo cấu hình sạc thủ công. Cửa sổ vẫn giữ kết nối cho đội xe đã đỗ.
- Web 8097 dùng ba tài khoản demo giống cổng 8096, mặc định cùng mật khẩu `12345678`. **Reset database demo** tạo volume database và backend-state trống cho riêng cổng 8097. Volume cũ được giữ, nên có thể lưu lịch sử một lượt demo. Khi hoàn tất reset, bấm **Fast Simulation** để tạo lại map và nhiệm vụ.
