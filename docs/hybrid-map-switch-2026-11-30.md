# Chuyển map và chọn chế độ fleet — 30/11/2026

## Phạm vi hoạt động

| Map | Robot mô phỏng | Robot vật lý |
| --- | --- | --- |
| Map 1 | R01/R02, bật 0–2 xe theo cấu hình | Đăng ký riêng tại warehouse Map 1; QR lấy từ camera thật |
| Map 2 | R01/R02/R04/R05, bốn bay sạc CHG1–CHG4 | Không cho đăng ký hoặc nhận tuyến/task tại Map 2 |

Admin dùng ba nút Simulation only / Physical only / Hybrid trên Map 1. Nút chọn chế độ thay đổi bản nháp; Apply simulation setup lưu yêu cầu, backup, dừng riêng Webots, áp dụng body ảo và đợi camera/pose xác nhận. Chỉ sau SUCCEEDED chế độ mới điều khiển danh sách đủ điều kiện, MANUAL và AUTO dispatch. Operator/Maintenance chỉ xem cấu hình.

Add physical robot mở form đăng ký chọn sẵn warehouse Map 1. Robot mới có pin chưa biết/OFFLINE cho đến khi agent thật kết nối. Không tự chạy ROS/notebook. Add simulated robot bật slot còn trống trong hai body Map 1 đã được commission; không tạo robot database không có body Webots.

## Chuyển Map 1 ↔ Map 2

- R01/R02 chuyển theo world. R04/R05 giữ warehouse Map 2, inactive khi Map 1 chạy.
- Xe thật giữ nguyên warehouse, trạng thái đăng ký, tọa độ, pin và checkpoint/corridor đã quan sát. Dữ liệu pin/telemetry thực mới tiếp tục được chấp nhận; cấu hình Map 2 và grant điều hướng không được gửi cho xe thật thuộc Map 1.
- Mỗi map dùng volume backend riêng. Lần rời Map 1 đầu tiên giữ lại chính volume đang chứa trạng thái JetRacer; trở lại dùng lại volume này, chỉ xóa occupancy/QR cache của định danh mô phỏng sau khi Webots đã dừng.
- Checkpoint cũ chỉ để hiển thị và giữ vùng chiếm chỗ; không trở thành localization mới hoặc điều kiện đủ để dispatch. Khi quay lại, xe thật cần camera/telemetry mới trước khi nhận task.
- Các điểm xuất phát ảo tránh cả đầu và cuối corridor vật lý đang được giữ, QR giao lộ và bay sạc. Giữ nguyên claim của xe thật; không xóa để ép chuyển map.
- Giữ journal pin của R01/R02 theo hai xe chuyển map, lưu riêng journal R04/R05 khi Map 2 không hoạt động. Không nạp đầy bằng cách thay simulator volume.
- Sau một lần đổi world hoàn chỉnh, các body ảo của map đích được bật; muốn Physical only hoặc bố trí khác ở Map 1 thì chọn lại preset rồi Apply.

## Các chốt an toàn

Chặn nếu còn assignment ACTIVE, mission chưa kết thúc, task Pause/Recovery, lệnh dừng chưa ACK, giao lộ bị giữ/chưa xác nhận giải phóng, trạng thái xe thật BUSY/ERROR/CHARGING, hoặc giữ chỗ sạc ngoài fleet Webots đã commission. Bay sạc của robot ảo READY/PAUSED chỉ được kết thúc sau ACK dừng thực từ controller. Journal safety hoặc corridor ảo chưa phục hồi chặn thao tác; journal hỏng được xử lý như lỗi.

Gate dùng chung với dispatch và được kiểm tra lại trong transaction khi backend/Webots đã dừng. Nếu lỗi sau khi dừng world, giữ FAILED_HOLD và khóa giao task. Không tự xóa gate, journal, berth vật lý hoặc trạng thái phục hồi. Backup đầy đủ được kiểm tra bằng pg_restore trước thay đổi.

## Nâng cấp máy chủ hiện có

Chỉ một laptop điều phối Aiven; các máy operator mở web chung. Hoàn tất/phục hồi task, dừng an toàn xe thật trước khi cập nhật.

1. Cập nhật source và build matching images:

```powershell
docker compose build backend web webots
```

2. Chạy `python tools/upgrade_hybrid_map_switch.py`. Công cụ backup `.env` riêng, đọc mount thực của backend và trỏ Aiven đến đúng volume đang dùng. Overlay Aiven được đặt sau overlay physical để volume mỗi map không bị ghi đè. Không đổi robot/database hoặc khởi động controller.

3. Backup Aiven bằng công cụ `tools/aiven_support.py` trước khi áp dụng patch bổ sung `Database/20261130_map2_four_robots.sql` qua cùng kết nối PostgreSQL riêng. Patch thêm R04/R05 tại warehouse Map 2, chưa giả pin/ONLINE; chạy lại không reset tài khoản, robot hoặc lịch sử. Nếu định danh đã thuộc thiết bị khác, patch từ chối toàn transaction.

4. Khi fleet an toàn, recreate backend/web và khởi động lại host map manager để nạp code mới. Giữ các volume hiện tại. Chỉ cập nhật Webots khi không có nhiệm vụ đang thực thi.

```powershell
docker compose up -d --no-deps backend web
.\tools\start_map_manager.ps1
```

Nếu worker cũ đang chạy, dừng đúng PID trong `%LOCALAPPDATA%\SmartFleet\aiven-migration\map-switch-worker.pid` sau khi xác nhận gate không có yêu cầu đang xử lý rồi chạy lại script. Không dừng phiên PostgreSQL để nhả khóa coordinator.

## Kiểm tra

Đã bổ sung kiểm thử PostgreSQL tạm cho SQL chuyển hai chiều, bảo toàn toàn bộ row xe thật/robot ngoài world, registry mới lặp lại, giữ task/Pause/stop/gate, bốn ACK sạc và từ chối thay định danh vật lý. Kiểm thử backend và Playwright kiểm tra số slot theo manifest, chọn mode, quyền role, đăng ký xe thật đúng warehouse và checkpoint cũ không được dùng để chứng minh localization mới.

Để chạy phần PostgreSQL, đặt `SMARTFLEET_MAP_TEST_CONTAINER` thành tên container test bắt đầu bằng `smartfleet-map-test-`; test từ chối tên khác. Test không dùng Aiven nghiệp vụ. Xem `tests/test_hybrid_map_switch.py`.

Kết quả thực tế trên máy ngày 30/11: đã chuyển Map 1 → Map 2 → Map 1 qua đúng API Admin/host worker, nhận camera và pose thật từ bốn Webots trên Map 2 rồi hai Webots trên Map 1. Đã áp dụng lần lượt Physical only (0 body), Simulation only (1 body) và Hybrid (2 body). Toàn bộ row R03, checkpoint QR6 và corridor QR6–QR7 được so sánh trước/sau và giữ nguyên. Để lại Map 1 / Hybrid. JetRacer không kết nối; không khởi động notebook hoặc kiểm thử chuyển động xe thật. Chưa tạo nhiệm vụ vận chuyển mới cho R04/R05 trong lượt này.

Chi tiết số kiểm thử và giới hạn bằng chứng: [hybrid-map-validation-2026-11-30.json](hybrid-map-validation-2026-11-30.json).
