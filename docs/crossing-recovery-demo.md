# Cập nhật và demo thu hồi robot tại giao lộ

Kịch bản dùng hai JetRacer **R03 và R06** trên **Map 1**. Khi R06 gặp lỗi trong lúc giữ QR1, Operator gửi yêu cầu dừng và thu hồi. Maintenance kiểm tra tại chỗ rồi mở lại giao lộ. R03 tiếp tục nhiệm vụ đang chờ khi nhận được lượt mới.

## Cập nhật trên laptop điều phối

Chạy các lệnh từ thư mục gốc của repo trên laptop kết nối hai JetRacer. Trước khi cập nhật container, xử lý xong các nhiệm vụ đang chạy hoặc đang phục hồi và xác nhận xe đã dừng an toàn. Giữ cấu hình riêng và volume trạng thái đang dùng của laptop này.

```powershell
git fetch origin
git switch feat/aiven-warehouses-task-resume
git pull --ff-only origin feat/aiven-warehouses-task-resume
git log -1 --oneline
docker compose build backend web
docker compose up -d --no-deps backend web
docker compose ps
```

- Kiểm tra Aiven đang chọn **Map 1** và cấu hình riêng của laptop có `AIVEN_MAP_KEY='map1'`, `AIVEN_WAREHOUSE_ID='2'`. Giữ Map 1 và broker MQTT hiện có. Nếu broker chưa chạy, khởi động bằng `docker compose up -d mqtt` trước khi recreate backend.
- Chạy `python tools/select_aiven_map.py --status` để xem map đang chọn trên Aiven và `docker compose config --services` để kiểm tra cấu hình trên laptop. Với hai xe thật, dùng `compose.physical-line.yaml` trước `compose.aiven.yaml` để lấy đúng danh sách R03/R06 và volume backend của map. Giữ `compose.mqtt-hotspot.yaml` nếu JetRacer kết nối qua hotspot. Xem [thiết lập Aiven](aiven-shared-maps.md) khi đổi máy điều phối.
- Aiven lưu map đang chọn cho cả nhóm. Worker đổi map cập nhật cấu hình Docker và volume trên máy điều phối. Khi bàn giao, dùng cấu hình cùng profile và đúng volume trạng thái của map. Các máy operator có thể mở web của máy đang điều phối khi cùng mạng.
- Mở lại [SmartFleet cổng 8080](http://localhost:8080) và tải lại trang để dùng giao diện mới. Xác nhận R03 và R06 hiển thị đúng thiết bị ở Map 1, mỗi xe có checkpoint mới từ camera, và LiDAR của cả hai hoạt động cho luồng giao lộ.
- Bản thu hồi giao lộ dùng backend và web mới. Cùng phiên bản notebook JetRacer và schema Aiven hiện có hỗ trợ kịch bản này. Hệ thống lưu yêu cầu thu hồi trong volume điều phối của map.

## Kịch bản thử

1. Tạo hai task **MANUAL** trên Map 1 có bốn trạm riêng và hai tuyến có giao điểm QR1. Ví dụ, nếu các trạm và tuyến đều trống, dùng **R03 từ QR0 tới QR2** và **R06 từ QR4 tới QR7**. Kiểm tra **Route details** của cả hai task trước khi chạy.
2. Ghi lại mã task và mission của R03. Xác nhận Pickup tại từng trạm. Theo dõi **Intersection Traffic → Crossing QR1**. Để tái hiện đúng trường hợp, QR1 cần đang cấp lượt cho R06, còn R03 hiển thị **Waiting for permission**. Thứ tự cấp lượt phụ thuộc vào báo cáo tiếp cận và lượt luân phiên của giao lộ.
3. Khi R06 gặp lỗi trong lúc giữ QR1, đăng nhập **Warehouse Operator**, mở **Intersection Traffic → Crossing QR1 → Stop & request recovery**. Ghi lý do rồi bấm **Send stop & recovery request**. QR1 hiển thị **Awaiting Maintenance · R06**. R03 giữ task, Pickup và vị trí chờ.
4. Trước khi vào tuyến, xác nhận xe đã dừng và cô lập động cơ của R06. Đưa R06 hoàn toàn ra khỏi tuyến. Kiểm tra QR1 và các lối ra đã trống, và mọi người đã rời vùng chạy. Khi cần thao tác tại chỗ, dùng phương tiện dừng của thiết bị để bảo đảm an toàn.
5. Đăng nhập **Maintenance Technician**, mở **Intersection Traffic → Crossing QR1 → Complete recovery**. Nhập ghi chú và tích xác nhận xe lỗi đã cô lập ngoài tuyến, giao lộ và lối ra đã trống. Nếu R06 còn task, xác nhận hàng đã được trả về trạm Pickup ban đầu hoặc xác nhận xe đã rỗng. Bấm **Confirm recovery & reopen**.
6. Quan sát QR1 cấp lượt cho R03 khi báo cáo tiếp cận, LiDAR và điều kiện điều hướng còn hợp lệ. R03 tiếp tục tới QR2 trên **cùng task và mission**, sử dụng xác nhận Pickup trước đó. Kết thúc bằng xác nhận Delivery tại QR2.

## Đối chiếu kết quả

| Cần kiểm tra | Kết quả mong đợi |
| --- | --- |
| Trước khi thu hồi | QR1 giữ lượt cho R06. R03 đứng chờ. |
| Sau yêu cầu của Operator | QR1 giữ trạng thái chờ Maintenance và Maintenance nhận cảnh báo. |
| Sau xác nhận của Maintenance | Lượt cũ và hành lang đang giữ của R06 được giải phóng. R06 vào Maintenance. Nếu R06 còn assignment, lần chạy cũ được đóng và task của R06 được đưa về hàng đợi theo quy trình phục hồi. |
| R03 xin lượt lại | Yêu cầu còn hợp lệ có thể nhận lượt ngay. Khi báo cáo hết hạn, xe cần báo cáo mới. Nếu R03 đã được Pause thủ công, dùng **Resume task** sau khi xác nhận tuyến, xe và tải đều an toàn. |
| Sau khi R03 giao hàng | Task và mission trùng với mã đã ghi ở bước 2. Lịch sử hiển thị một lần Pickup và một lần Delivery thành công. |

Kiểm thử tự động đã xác nhận R03 nhận `GO` khi Maintenance mở lại giao lộ với báo cáo hợp lệ. Các bước trên dùng để xác minh lại với hai JetRacer thật.
