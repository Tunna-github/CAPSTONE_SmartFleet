# Nhiều Operator theo trạm — Map 1 và Map 2

Cập nhật 29/11/2026. Dùng một backend điều phối, một MQTT broker và Aiven hiện tại.
Các thiết bị Operator chỉ mở cùng web, không chạy Docker/backend riêng.

## Tài khoản đã tạo trên máy hiện tại

| Warehouse | Map | Tài khoản | Số trạm |
| --- | --- | --- | ---: |
| ID 2 — Warehouse 1 | Map 1 | `operatorQR0map1`, `operatorQR2map1` … `operatorQR8map1` | 8 |
| ID 1 — Current Warehouse | Map 2 | `operatorQR0map2` … `operatorQR8map2` | 9 |

Tên tài khoản dùng **số Map hiển thị**, không phải ID warehouse. Map 1 QR1 là giao lộ,
không phải trạm giao nhận nên không tạo Operator xác nhận hàng. Map 2 QR1 là
trạm Instant Noodles. Các bãi sạc QR67–70 không có bước pickup/delivery.

Theo yêu cầu demo, mật khẩu cả 17 tài khoản Operator là **`12345678`**. UserId,
phân công trạm và lịch sử được giữ khi đổi tên. Danh sách trên laptop nằm
ngoài Git tại:

```text
%LOCALAPPDATA%\SmartFleet\operator-stations\operator-accounts-2026-11-29.md
```

Đăng nhập lại nếu đang dùng phiên tên cũ. Đây là file riêng chứa thông tin đăng nhập.
Tài khoản
admin/operator/maintenance cũ, password hash cũ, task, map và lịch sử được giữ.
Tài khoản Operator chưa được phân trạm **không được xác nhận hàng**.

## Dùng thử nhiều màn hình

1. Mở `http://localhost:8080` trên laptop. Thiết bị cùng mạng mở địa chỉ IP LAN của
   laptop và port 8080; máy chủ phải bật, `BIND_ADDRESS=0.0.0.0` và firewall phải
   cho phép truy cập web trên mạng tin cậy. Không mở cổng database hoặc MQTT công khai.
2. Mỗi người dùng tài khoản riêng. Nếu dùng cùng laptop, chọn browser profile độc
   lập, Edge và Chrome, hoặc hai phiên riêng biệt. Hai tab cùng profile chia sẻ
   localStorage nên không dùng để giả lập hai người đăng nhập khác nhau.
3. Chọn **My stations · Trạm của tôi**: xem trạm/kho phụ trách, robot đang đến và
   form giao nhận. **Open shared live map** mở bản đồ dùng chung.
4. Ví dụ Map 1 QR6 → QR7: `operatorQR6map1` xác nhận pickup; `operatorQR7map1` xác nhận delivery.
   Người ở QR6 xem được trạng thái delivery nhưng không có form xác nhận QR7.
5. Với Map 2, dùng các tài khoản `operatorQR…map2` tương ứng; cùng số QR ở Map 1 không
   được quyền thay tài khoản Map 2.

Ngày 29/11, IP Wi-Fi của laptop là `192.168.1.237`; các máy cùng mạng mở
`http://192.168.1.237:8080`. Không nhập `localhost` trên điện thoại vì đó là chính
điện thoại. Giữ máy chủ bật Docker, không sleep, có Internet cho Aiven; điện thoại
không dùng 4G/5G hoặc Wi-Fi Guest tách mạng. IP có thể đổi khi đổi Wi-Fi/DHCP;
kiểm tra lại bằng `ipconfig`. Nếu không truy cập được từ thiết bị khác, kiểm tra
client isolation và quyền Windows Firewall cho Docker/cổng web 8080 trên mạng
tin cậy. Link LAN không dùng được từ Internet khi ở mạng khác.

Frontend có UUID v4 bằng `crypto.getRandomValues` khi trình duyệt HTTP LAN không
cung cấp `crypto.randomUUID`; request ID và kiểm tra idempotency backend vẫn giữ.
Đã test đăng nhập qua IP LAN với hai browser context độc lập (một viewport điện
thoại), realtime CONNECTED. Đây không thay cho kiểm tra trên thiết bị điện thoại
thật hoặc một lượt di chuyển robot.

Chỉ một world được chọn tại một thời điểm. Backend từ chối dispatch ở warehouse
chưa active; nhiều màn hình không tạo hai world chạy đồng thời. Không đổi world
khi có task/charging/safety hold đang giữ tài nguyên. Đổi map vẫn dùng quy trình
Admin kiểm tra an toàn và backup hiện có; robot vật lý có thể chặn thao tác này.

Map 1 có thể chạy hỗn hợp **R01/R02 trong Webots + R03 JetRacer vật lý**. Nạp
`compose.hybrid.yaml` sau `compose.physical-line.yaml` để Webots cũng được bật
bởi lệnh `docker compose up`, thay vì phải gọi riêng service thuộc profile tùy
chọn. RobotCode/loại robot, dữ liệu và quyền giao nhận giữ nguyên. Robot ảo không
phải vật cản mà LiDAR xe thật nhìn thấy; các robot dùng chung điều phối theo QR.
R03 chỉ online khi hotspot, broker được publish đúng IP và notebook robot chạy.
Việc bật mô phỏng không tự khởi động driver hay notebook trên JetRacer.

Máy hiện tại đã lưu overlay hybrid trong `.env`. Khi hotspot bật và muốn chạy cả
hai loại robot, dùng `docker compose up -d backend mqtt web webots`. R01/R02 có
thể online ngay khi Webots khởi tạo xong; R03 cần nguồn, mạng và notebook thật.
Dịch vụ quản lý map trên Windows chạy riêng với
`.\tools\start_map_manager.ps1 -InstallStartup` (đã khôi phục trên máy này).
Thông báo kết quả map cũ là lịch sử; không chứng minh các robot hiện đang online.
Từ 30/11/2026, chuyển world chỉ di chuyển R01/R02; R04/R05 hoạt động riêng tại Map 2,
xe thật giữ warehouse/checkpoint Map 1. Map 1 có các nút Simulation only / Physical only / Hybrid.
Nhiệm vụ hoặc safety hold chưa xử lý vẫn chặn chuyển map. Xem [hướng dẫn nâng cấp](hybrid-map-switch-2026-11-30.md).

## Admin phân công hoặc đổi ca

Vào **Station Operators** trong sidebar Admin (`/admin/station-operators`).
Chọn warehouse, xem từng trạm và tài khoản chịu trách nhiệm. Chọn một Warehouse
Operator đang active, quyền pickup/delivery phù hợp loại trạm, lý do và **Save
responsibility**. Mỗi trạm có một người phụ trách hiện hành. Một người có thể được
Admin giao thêm trạm để trực thay; việc tạo tự động vẫn tạo tài khoản độc lập cho
từng trạm. Lịch sử thay đổi có UserId của Admin, người trước/sau, revision và lý do.

**Create missing station accounts** chỉ tạo tài khoản cho trạm giao nhận active,
có checkpoint, chưa có bản phân công. Chọn Map 1/Map 2 riêng rồi bấm khi cần thêm
trạm. Không tự nhận lại một username đã có, không đặt lại mật khẩu hoặc ghi đè
phân công hiện hữu, kể cả phân công đã tắt. Muốn kích hoạt lại, sửa phân công rõ
ràng. Tài khoản tạo mới theo mẫu `operatorQR{ID}map{number}`, mật khẩu demo
`12345678`. Mapping `OperatorStations:MapNumbers` trong Compose Aiven gắn warehouse
2 → Map 1 và warehouse 1 → Map 2, tránh đảo tên. Response vẫn có thể lưu bằng
**Download new credentials**; bấm tạo lại không tự reset mật khẩu tài khoản đã có.

Hai Admin cùng sửa một trạm được kiểm tra revision; thay đổi cũ nhận 409 và cần
refresh. Tắt tài khoản, bỏ vai trò Operator, tắt phân công hoặc trạm/kho sẽ mất
quyền xác nhận tại API; token cũ không cấp lại quyền đó. Gửi thủ công bằng method
MANUAL vẫn phải có quyền trạm và lý do; không phải cách vượt phân quyền.

## Đồng bộ và kiểm tra an toàn

- MQTT từ robot chỉ qua backend chung. SignalR đẩy pose, trạng thái robot và
  mission đã commit tới các trình duyệt; không có một robot/controller riêng
  được tạo cho mỗi người đăng nhập.
- Màn hình mission/trạm nhận sự kiện rồi tải snapshot có quyền của chính người
  đăng nhập. Khi reconnect tải lại trạng thái; có polling dự phòng khi mất realtime.
  Giao diện vị trí tiếp tục dùng sequence/run/map revision và kiểm tra độ mới.
- Một transfer cần đúng người, đúng StationId/warehouse của waypoint đã lưu, đúng
  stage, robot dừng với camera/presence mới, không safety hold và mã trạm/hàng đúng.
  Không suy quyền từ QR nhập trên trình duyệt hoặc từ tên map.
- Hai màn hình xác nhận cùng bước vẫn chỉ tạo một verification thành công. Request
  ID, transaction serializable, unique mission/stage và ACK robot hiện có được giữ.
- Giữ Pause/Resume và Recovery hiện có. Operator xác nhận hàng không trực tiếp giải
  phóng robot hay khóa giao lộ. Controller hoàn tất ACK mới cập nhật bước kết thúc.
- Với physical marker/line demo, bản đồ dùng checkpoint ArUco đã xác nhận; không
  tự tạo tọa độ liên tục hay giả camera vì có nhiều người đang xem.

Hiện realtime dùng hub chung cho các vai trò được xác thực như trước. Các màn
hình trạm lọc công việc theo kho/trạm, còn bản đồ live hiển thị world đang active.
Đây không phải cơ chế cách ly dữ liệu giữa các tổ chức độc lập; phân quyền mới
giới hạn **thao tác xác nhận** theo trạm, giữ quyền xem fleet hiện có.

## Database và triển khai

Migration thêm bảng `OperatorStationAssignments`, không đổi các dòng task/map cũ:

```text
Database/20261129_operator_stations.sql
```

Máy hiện tại đã backup Aiven trước khi áp dụng, rồi tạo tài khoản bằng Admin API.
Đường dẫn dump nằm trong file riêng
`%LOCALAPPDATA%\SmartFleet\operator-stations\backup-path.txt`.
Các lần khởi tạo database local mới dùng `deploy/init-db.sh`; cấu hình Aiven bằng
`tools/configure_aiven.py --join-existing` bổ sung schema nếu thiếu sau khi backup.
Không chạy lại initial import, không restore chồng dữ liệu chỉ để tạo tài khoản.

API:

```text
GET  /api/v1/operator-stations/me       # Trạm có hiệu lực của người đăng nhập
GET  /api/v1/operator-stations          # Admin xem phân công
PUT  /api/v1/operator-stations/{id}     # Admin, expectedRevision + reason
POST /api/v1/operator-stations/provision # Admin, warehouseId; mật khẩu mới chỉ trả một lần
GET  /api/v1/missions                  # Có warehouseId, StationId và canVerifyPickup/Delivery theo người gọi
POST /api/v1/missions/{id}/verifications # Sai quyền trạm trả 403; không tạo attempt sai QR
```

Không public đường dẫn chứa mật khẩu, CA/JWT hoặc kết nối DB. Các response quyền
mission/phân trạm không được cache dùng chung giữa người dùng.

## Lượt test trên laptop khi hotspot tắt

Lượt kiểm thử Operator hiện tại giữ `.env` hotspot nguyên vẹn nhưng dùng overlay
riêng ngoài Git để broker chỉ publish `127.0.0.1:1883`:

```powershell
Set-Location C:\CAPSTONE\CAPSTONE_SmartFleet
docker compose -f compose.yaml -f compose.charging.yaml -f compose.aiven.yaml -f compose.mqtt-hotspot.yaml -f compose.physical-line.yaml -f compose.hybrid.yaml -f "$env:LOCALAPPDATA\SmartFleet\operator-stations\compose.local-test.yaml" up -d backend mqtt web webots
```

Đây là test web/API nhiều tài khoản, **không phải lượt chạy JetRacer**. Khi muốn
robot kết nối lại: hoàn tất/recover mọi task, bật hotspot `192.168.137.1`, rồi dùng
`docker compose up -d backend mqtt web` với cấu hình `.env` đã lưu để broker publish
đúng IP hotspot. Recreate broker có thể làm controller đang chạy mất MQTT và giữ
Recovery; chỉ thực hiện khi controller/task đã kết thúc an toàn.

## Kiểm thử có thể chạy lại

```powershell
dotnet test tests/SmartFleetBE.Tests/SmartFleetBE.Tests.csproj --no-restore
# Tùy chọn PostgreSQL test local riêng, KHÔNG trỏ SMARTFLEET_TEST_PG vào Aiven operational:
# $env:SMARTFLEET_TEST_PG='Host=127.0.0.1;Port=15439;Database=postgres;Username=postgres;Pooling=false'

Set-Location 'FrontEnd for SmartFleet'
npx tsc --noEmit
npx playwright test tests/station-operators.spec.ts tests/verification.spec.ts tests/operations-workspace.spec.ts

# Smoke test trên bản Docker localhost, cần file tài khoản riêng; không xác nhận hàng/dispatch:
$env:SMARTFLEET_LIVE_OPERATOR_TEST='1'
$env:SMARTFLEET_OPERATOR_ACCOUNT_DIR="$env:LOCALAPPDATA\SmartFleet\operator-stations"
npx playwright test tests/station-operators-live.spec.ts
```

Test backend có Kestrel HTTP/WebSocket thật trên loopback và DB test riêng để kiểm
tra hai Operator nhận cùng pose/mission, 403 sai trạm, replay không trùng và reconnect.
Test trình duyệt kiểm tra ba phiên độc lập gồm cùng QR ở map khác. Smoke localhost
đăng nhập đủ 17 tài khoản, kiểm quyền và mở bốn phiên Operator QR6/QR7 của hai map.
Các test này không gửi lệnh động cơ hoặc hoàn thành mission vật lý.

Kết quả ngày 29/11 nằm trong
[station-operators-validation-2026-11-29.json](station-operators-validation-2026-11-29.json).
Lượt tải 17 tài khoản/8 request đồng thời không sai quyền; snapshot chậm nhất
khoảng 7 giây trong lần đo này với Aiven. Đây là số đo tham khảo, không phải cam
kết độ trễ. Việc robot thật di chuyển và giao hàng vẫn cần một lượt test vật lý.
