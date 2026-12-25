# Cập nhật bản Dynamic Rerouting và kiểm thử JetRacer

Nhánh `feat/dynamic-rerouting-100-robot-qa` tách riêng từ `feat/aiven-warehouses-task-resume`. JetRacer R03/R06 tiếp tục dùng **Map 1** trên cổng **8080**. Dynamic Rerouting và bản đồ 100 robot chạy trên Fast Simulation cổng **8097**. Các bài thử cho xe thật trong bản này tập trung vào giao nhận, quyền qua giao lộ và recovery.

## Cập nhật laptop điều phối

Mở Docker Desktop và PowerShell trong thư mục repo hiện có. Xác nhận các xe đã dừng an toàn và xử lý xong nhiệm vụ đang chạy hoặc đang giữ để phục hồi trước khi cập nhật container. Nếu `git status --short` liệt kê chỉnh sửa cục bộ, lưu các chỉnh sửa đó trước khi đổi nhánh.

```powershell
git status --short
git fetch origin
git switch --track origin/feat/dynamic-rerouting-100-robot-qa
git log -1 --oneline
docker compose config --services
docker compose up -d --build --wait database mqtt backend web
docker compose port mqtt 1883
Invoke-RestMethod http://localhost:8080/healthz
```

Nếu laptop đã có nhánh cục bộ, dùng `git switch feat/dynamic-rerouting-100-robot-qa` và `git pull --ff-only` thay cho lệnh `git switch --track`.

Các lệnh Docker ở trên dùng cấu hình PostgreSQL local mà laptop đã import. Giữ file `.env`, volume PostgreSQL và volume trạng thái Map 1 của laptop. Laptop chưa có database local dùng [hướng dẫn import SQL](local-database.md). Nếu vừa import hoặc broker chưa mở ra hotspot, làm mục **Kết nối lại R03 sau khi import trên Windows** để bật MQTT workers và kiểm tra IP/cổng broker. Giữ overlay `compose.physical-line.yaml` đang dùng cho hai xe thật.

## Cập nhật giao diện 2D khi stack 8080 đã chạy

Nếu laptop đã chạy phiên bản Dynamic Rerouting trên nhánh này và backend đang hoạt động, tải commit mới và build riêng web.

```powershell
git switch feat/dynamic-rerouting-100-robot-qa
git pull --ff-only origin feat/dynamic-rerouting-100-robot-qa
docker compose up -d --build --no-deps --wait web
Invoke-RestMethod http://localhost:8080/healthz
```

Mở [Live tracking & handover](http://localhost:8080/simulation). Bản đồ 2D mở trực tiếp, hiển thị tuyến do backend tính, đoạn đường đang giữ quyền và xe đang chờ qua giao lộ. Chọn robot để xem checkpoint kế tiếp, số lần đổi tuyến và tiến độ giao nhận. Nếu máy chưa chạy stack hoặc chưa cập nhật bản Dynamic Rerouting, dùng quy trình cập nhật đầy đủ ở trên.

## Kiểm thử trên Map 1

1. Mở [SmartFleet 8080](http://localhost:8080) và kiểm tra Map 1 đang hoạt động. Bật hotspot nếu cấu hình xe dùng hotspot. Mỗi JetRacer dùng `robotCode` và MQTT client ID riêng. `brokerHost` trỏ tới IP hotspot của laptop điều phối. Dùng controller ROS Melodic và cấu hình camera đã xác minh cho từng xe.
2. Để xe đứng yên trước marker và chờ backend xác nhận READY. Kiểm tra xe xuất hiện đúng QR trên Fleet Status, sau đó dùng task MANUAL có mã kiện hàng. Operator tại trạm phụ trách xác nhận Pickup và Delivery bằng mã kiện.
3. Với hai xe, đối chiếu quyền qua QR1 trong **Intersection Traffic**. Kiểm tra luồng [thu hồi robot đang giữ giao lộ](crossing-recovery-demo.md#kịch-bản-thử) sau khi chắc chắn xe lỗi đã dừng, được đưa ra khỏi tuyến và giao lộ cùng lối ra đã trống. Ghi mã nhiệm vụ của xe đang chờ để xác nhận nó tiếp tục cùng mission sau khi được cấp quyền.
4. Để kiểm chứng trạng thái recovery qua restart, chọn **Place robot back on the route** trong hồ sơ Maintenance và ghi checkpoint thực tế. Giữ xe đứng yên và controller chưa gửi READY. Sau khi tất cả robot an toàn và fleet hết nhiệm vụ đang chạy, restart riêng backend bằng `docker compose restart backend`. Mở lại hồ sơ và kiểm tra hệ thống vẫn chờ QR đã ghi. Cho controller gửi READY khi camera đọc đúng QR rồi kiểm tra điều kiện **Return to service**.

Kết quả mô phỏng và lệnh benchmark ở [báo cáo kho 100 robot](fleet-routing-benchmark.md).
