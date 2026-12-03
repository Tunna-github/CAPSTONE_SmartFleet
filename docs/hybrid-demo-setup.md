# Chọn robot mô phỏng và vị trí bắt đầu khi demo

Đăng nhập **Admin**, mở **Live tracking & handover**. Ngay dưới phần chọn Map có bảng **Simulation robots & starting QR**. Hướng dẫn hiện tại được cập nhật ngày 30/11/2026.

Map 1 có ba nút **Simulation only**, **Physical only**, **Hybrid**. Chọn nút để soạn cấu hình, nhập lý do/xác nhận rồi bấm **Apply simulation setup** để áp dụng. Physical only tắt các body ảo; Simulation only chặn giao task cho xe thật; Hybrid cho phép cả hai loại theo các điều kiện dispatch thông thường. Chế độ chỉ có hiệu lực khi host đã hoàn tất và xác minh cấu hình. Không thay loại robot, vị trí hoặc quyền sở hữu hàng của xe thật.

**Add simulated robot** bật một slot R01/R02 đang tắt và chọn QR còn trống. Map 1 giữ tối đa hai robot ảo. **Add physical robot** trong Physical only/Hybrid mở Robot Registry với warehouse Map 1 đã chọn sẵn. Đăng ký không khởi động driver, không đặt vị trí và không làm xe online; cần profile/agent MQTT của xe thật dùng đúng định danh riêng. R01/R02/R04/R05 là định danh mô phỏng; dùng mã riêng cho xe thật, ví dụ R03 hoặc R06.

Map 2 chỉ mô phỏng, có bốn slot **R01, R02, R04, R05** và bốn bay CHG1–CHG4, mỗi bay một xe. Bốn xe dùng cùng controller, giao task, xác nhận hàng, điều phối đường/giao lộ, telemetry/pin và cơ chế giữ chỗ sạc. R04/R05 chỉ hoạt động trên Map 2; khi chọn Map 1, hai xe này offline/inactive và vẫn thuộc warehouse Map 2.

- Mỗi R01/R02 có checkbox **Enable simulated**, QR khởi đầu và hướng nhìn trên bản đồ 2D.
- Chạy một Webots và một JetRacer: bật R01, chọn ví dụ QR4, hướng East để đi vào giao lộ giữa bản đồ Map 1; tắt R02.
- Chạy hai JetRacer: tắt cả R01 và R02. Sau khi áp dụng, dùng **Fleet map 2D** để theo dõi vị trí thật.
- Chạy hai Webots: bật cả hai và chọn hai QR khác nhau, không bị robot khác giữ.
- Điền lý do, đánh dấu xác nhận không có nhiệm vụ đang chạy, bấm **Apply simulation setup**.

Không đặt robot ngay tại QR giao lộ hoặc bãi sạc. Các QR đang có robot khác chiếm/giữ sẽ không cho chọn. Hướng North/East/South/West là hướng trên Fleet map 2D, không phải hướng camera quan sát 3D.

## Robot vật lý

Bảng này **không có nút đặt vị trí JetRacer**. Đặt xe tại QR thực tế, chạy notebook điều khiển hiện có và chờ camera đọc ArUco. Backend nhận checkpoint từ camera và mọi operator cùng nhìn thấy vị trí đó. Không cần đặt cố định robot vật lý ở QR0.

R01/R02 là hai định danh SIMULATION. Mỗi xe thật cần một định danh PHYSICAL riêng, được đăng ký và cho phép trong cấu hình physical demo; không chạy notebook thật dùng trùng R01/R02 hoặc cùng một mã trên hai xe. Việc chọn 0 robot mô phỏng không tự đăng ký thêm xe thật.

## Khi áp dụng

Backend khóa giao nhiệm vụ bằng cùng gate dùng khi đổi map. Host map manager sao lưu đầy đủ database, kiểm tra archive và các safety journal còn giữ; dừng **chỉ Webots**; cập nhật số robot ảo và vị trí body trong world; rồi chờ camera Webots đọc đúng QR/hướng và pose quan sát đúng vị trí. Không dùng pose từ Supervisor để thay thế bằng chứng QR camera.

Khi tắt robot mô phỏng, body của nó bị loại khỏi world và không tham gia điều phối. Chỉ sau khi xác minh Webots đã dừng, occupancy/cache của R01/R02 mới được bỏ; dữ liệu robot vật lý, lịch sử, trạng thái hàng, khóa giao lộ và khóa phục hồi được giữ nguyên. Restart observer không xóa pose vật lý.

Không cho bố trí lại khi đang có nhiệm vụ đang chạy/chưa phục hồi, Pause, chờ stop ACK, sạc hoặc khóa giao lộ của robot mô phỏng. Hoàn tất hoặc phục hồi theo luồng hiện có trước. Tính năng này không phải cách bỏ qua lỗi an toàn.

Nếu lỗi sau khi Webots đã dừng, bảng hiển thị **FAILED HOLD** và tiếp tục khóa dispatch. Sửa lỗi host rồi nhập lý do, xác nhận và bấm **Recheck and retry retained setup**. Không xóa journal hoặc tự sửa gate trong database để ép chạy.

## Khởi động host

Chạy stack theo cấu hình hybrid đã chọn trong `.env`, và chạy `tools/start_map_manager.ps1` trên máy Docker host. Có thể dùng `-InstallStartup` để khởi động manager khi đăng nhập Windows. Manager phải online thì Admin mới áp dụng được cấu hình.

Cài mới môi trường Aiven: `python tools/map_switch_worker.py --configure` cài schema bổ sung sau backup. Build lại `backend`, `web`, `webots` sau khi cập nhật code. Không đổi volume runtime hiện tại. Cấu hình đặt robot được lưu trong database và `demo-layout.json` trong volume simulator hiện có. Bản sao database và cấu hình trước lần đổi nằm trong `%LOCALAPPDATA%/SmartFleet/aiven-migration`.

Map 1 và Map 2 vẫn là hai warehouse khác nhau. Chuyển Map di chuyển warehouse của R01/R02 theo world, giữ R04/R05 tại Map 2 và giữ toàn bộ xe thật tại Map 1. Luồng host lưu trạng thái backend riêng cho từng map, giữ checkpoint/corridor vật lý và lịch sử. Không cấp tuyến hay grant Map 2 cho xe thật của Map 1. Xem [chi tiết nâng cấp và kiểm tra an toàn](hybrid-map-switch-2026-11-30.md).

Khi thực hiện một lần chuyển warehouse/world đầy đủ, simulator volume mới khởi tạo cả hai robot mô phỏng mặc định. Sau khi chuyển xong, chọn lại cấu hình demo mong muốn tại bảng này; lịch sử cấu hình cũ vẫn được lưu.

## Demo nhiệm vụ

Đợi trạng thái **SUCCEEDED**, rồi tạo/assign task MANUAL qua web như bình thường. Operator đúng trạm xác nhận pickup/delivery. Với demo giao lộ, các xe dùng cùng cơ chế cấp quyền giao lộ; không dùng nút bố trí để di chuyển xe khi task đang chạy.

Việc bố trí không gửi lệnh chạy động cơ cho JetRacer. Muốn kiểm thử giao lộ hỗn hợp thực tế cần xe thật online, camera đọc QR, notebook điều khiển và MQTT trên hotspot hoạt động. LiDAR/line-following theo profile vật lý đang dùng.

## Kết quả kiểm tra trên máy ngày 29/11/2026

Đã áp dụng thực tế trên Map 1 qua host manager: một R01 tại QR4 hướng East (camera/IMU xác nhận), tắt cả hai robot (pose mô phỏng trống), bật hai robot tại QR4/QR0 (cả hai camera xác nhận), rồi để lại R01 tại QR4 và tắt R02. Mỗi lần đổi đều có backup archive được xác minh. Occupancy đang giữ của R03 tại QR6/QR7 không bị sửa.

Đã kiểm tra giao diện qua địa chỉ LAN với hai phiên Admin/operator: cùng thấy cấu hình; operator không chỉnh được, API ghi trả 403. Kiểm thử backend gồm chặn nhiệm vụ đang hoạt động, trùng/không tồn tại QR, định danh vật lý, QR đang có xe thật giữ, bảo toàn pose/occupancy vật lý và giữ gate khi camera chưa xác nhận. Tám kiểm thử tính năng chạy thêm trên PostgreSQL tạm, không dùng database nghiệp vụ.

R03 đang offline trong lượt kiểm tra này, nên chưa kiểm thử chuyển động/giao lộ với JetRacer thật.
