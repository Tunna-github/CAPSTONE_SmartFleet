# Điều phối giao thông trên kho 100 robot

Fast Simulation chạy trên cổng **8097** với PostgreSQL, broker MQTT và image riêng. Warehouse Layout V2 có 288 checkpoint trên lưới 18×28, 16 giao lộ, 100 cặp ô ngoài luồng chính và ba ô sạc. Các bến trên và dưới nối thẳng vào trục ngang cùng cột. Các nhánh bên trong Storage phục vụ những vị trí còn lại. Demo nhận tối đa sáu task đồng thời và mỗi nhóm chỉ xử lý một task để tránh lấp kín vòng ngắn nhất.

## Định tuyến lại trên backend

Controller MQTT gửi yêu cầu đánh giá khi xe dừng ở checkpoint đã xác nhận. Backend so sánh tuyến hiện tại và tuyến A* cho chặng còn lại, dùng chi phí quãng đường, góc rẽ, hàng chờ giao lộ và vị trí đang bị giữ. Mức chênh tối thiểu là 2 đơn vị chi phí và 15%. Xe chờ ít nhất 2 giây nếu checkpoint tiếp theo bận. Sau khi đổi tuyến, backend giữ khoảng cách tối thiểu 8 giây giữa hai lần đổi.

Backend lưu phiên bản mới trong cùng giao dịch với phần waypoint còn lại. Cursor, task, assignment, mission và các xác nhận giao nhận vẫn thuộc cùng nhiệm vụ. Khi MQTT mất ACK, controller hỏi lại tại cùng checkpoint và nhận lại phiên bản đã lưu. Controller xin quyền cho cặp checkpoint của đoạn mới. Robot đã có quyền hành lang hoặc đang trong giao lộ tiếp tục theo giao thức đang giữ quyền.

Dashboard hiển thị dự báo của mission đang chọn trong danh sách nhiệm vụ hoạt động. Mission History giữ dự báo gốc và đối chiếu mức giảm pin khi có mẫu telemetry theo thời gian của mission. Chi tiết nhiệm vụ AUTO cho xem điểm và lý do backend đã ghi lúc xếp hạng.

## Benchmark có thể lặp lại

```powershell
python "Robot code/mqtt_simulator/benchmark_routes.py" --json routing-results.json
```

Mô hình thời gian rời rạc dùng đồ thị V2 có hướng, cùng một task mỗi robot và cùng giới hạn nhận task trong hai chế độ. Kịch bản đóng đường khóa hai liên kết dọc qua giao lộ trung tâm QR1 từ giây 2 đến trước giây 140. Các xe còn đường vòng qua trục khác. Lượt mô hình 10, 25, 50 và 100 robot hoàn thành toàn bộ task với 0 chu trình chờ. Bộ kịch bản này chưa cho thấy sự khác biệt giữa bật và tắt định tuyến lại trên V2.

### Kết quả lịch sử trên bản đồ V1

Các số bên dưới là của bản đồ V1 theo thứ tự **tuyến cố định → định tuyến lại**. Thời gian chờ và hoàn thành tính trung bình. Throughput là số task hoàn thành mỗi phút mô phỏng.

| Kịch bản | Robot | Chờ (s) | Hoàn thành (s) | Quãng đường (m) | Task/phút | Deadlock | Đổi tuyến |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Ùn tắc | 10 | 1,60 → 1,60 | 21,80 → 21,80 | 86 → 86 | 24,00 → 24,00 | 0 → 0 | 2 |
| Ùn tắc | 25 | 5,92 → 5,56 | 26,12 → 25,76 | 215 → 215 | 39,47 → 41,67 | 0 → 0 | 2 |
| Ùn tắc | 50 | 12,28 → 11,88 | 32,48 → 32,08 | 430 → 430 | 60,00 → 62,50 | 0 → 0 | 2 |
| Ùn tắc | 100 | 25,34 → 24,94 | 45,54 → 45,14 | 860 → 860 | 75,00 → 76,92 | 0 → 0 | 2 |
| Đóng đường | 10 | 27,10 → 22,50 | 47,30 → 42,90 | 86 → 87 | 7,89 → 8,11 | 0 → 0 | 3 |
| Đóng đường | 25 | 36,52 → 32,64 | 56,72 → 53,08 | 215 → 218 | 16,85 → 17,24 | 0 → 0 | 5 |
| Đóng đường | 50 | 37,78 → 35,90 | 57,98 → 56,30 | 430 → 435 | 29,70 → 30,30 | 0 → 0 | 5 |
| Đóng đường | 100 | 50,84 → 50,47 | 71,04 → 70,67 | 860 → 860 | 45,80 → 46,51 | 0 → 0 | 2 |

Ở tải 100 robot, lợi ích trong kịch bản đóng đường là 0,37 giây chờ trung bình và khoảng 1,6% throughput. Nhiều robot vẫn chờ để rời nhánh lấy hàng chung. Số deadlock bằng 0 ở cả hai chế độ trong bộ kịch bản này.

## So sánh qua backend và MQTT

```powershell
python "Robot code/mqtt_simulator/benchmark_routes.py" --live --robots 10 25 50 100 --json mqtt-results.json
```

Mỗi lượt lưu volume của phiên 8097 trước khi tạo database demo mới. Chạy phép đo khi cửa sổ Fast Simulation đang dừng. Các điểm lấy/giao, số robot và thứ tự theo từng lối giống nhau trong hai chế độ. Thời gian live gồm API, MQTT, dừng xin quyền và xác minh hàng mô phỏng. Cột deadlock đếm chu trình chờ giữa các xe đứng yên kéo dài từ hai giây. Bảng dưới đây ghi kết quả trên V1.

| Robot | Hoàn tất | Chờ (s) | Hoàn thành (s) | Quãng đường (m) | Task/phút | Deadlock | Đổi tuyến |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 10 → 10 | 7,80 → 6,52 | 22,32 → 21,66 | 86 → 86 | 20,04 → 21,76 | 0 → 0 | 0 |
| 25 | 25 → 25 | 7,07 → 6,39 | 23,59 → 22,87 | 220 → 217 | 17,58 → 17,32 | 0 → 0 | 4 |
| 50 | 50 → 50 | 6,91 → 6,42 | 23,33 → 23,10 | 443 → 436 | 21,58 → 22,71 | 0 → 0 | 11 |
| 100 | 100 → 100 | 7,52 → 6,33 | 24,35 → 22,78 | 888 → 869 | 22,92 → 24,48 | 0 → 0 | 32 |

Thời gian MQTT là số đo trên máy chạy demo. Dao động lúc chạy API và lập lịch controller cũng tác động đến kết quả. Ở lượt 25 robot, xe chờ ít hơn dù throughput toàn phiên giảm nhẹ. Ở lượt 100 robot, thời gian chờ giảm 15,8% và throughput tăng 6,8%. Bảng là một cặp lượt cho mỗi quy mô.

Lượt xác minh bản triển khai cuối có kiểm tra quyền di chuyển đúng đoạn sau khi đổi tuyến. 25/25 task hoàn tất qua MQTT, ghi nhận 4 lần đổi tuyến và 0 deadlock. So sánh đóng đường ở trên được chạy bằng mô hình thời gian rời rạc. Lượt MQTT trong bảng dùng kịch bản ùn tắc.
