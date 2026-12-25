# Pin và thời gian dự kiến của task

Tính năng phát triển ngày 29/11/2026. Bản kiểm thử dùng Docker/PostgreSQL/MQTT riêng, không bật lại backend giữ khóa Aiven trên laptop này và không gửi lệnh đến JetRacer thật.

## Cách sử dụng

- **Transport tasks → Assign:** mỗi robot có chi tiết pin/thời gian. Hệ thống tính cả chặng từ vị trí hiện tại đến pickup và từ pickup đến delivery. Có số riêng cho khoảng cách pickup → delivery; không bỏ qua chặng đi lấy hàng.
- **Live tracking & handover:** dự kiến phần việc còn lại tính từ QR cuối đã xác nhận. Khi Pause/safety hold hoặc đang chờ operator xác nhận, không đặt một giờ hoàn thành cố định.
- **Fleet Status → Battery & energy planning:** xem nguồn và tuổi mẫu pin; Admin/Maintenance cấu hình mô hình hoặc yêu cầu sạc thủ công mô phỏng. Operator chỉ xem, không chỉnh thông số/sạc giả lập.
- **Notifications:** Maintenance nhận cảnh báo khi pin không đủ cho task. Task chưa được giao giữ ở QUEUED, không tạo mission/lệnh chạy cho robot bị từ chối. Với mission đang chạy, cảnh báo rủi ro pin không bỏ khóa hay tự hủy hàng; dùng Pause/Recovery an toàn hiện có trước khi xử lý sạc.

## Robot mô phỏng

Webots đo quãng đường bằng encoder. MQTT Simulator (8096) và Fast Simulation (8097) dùng chiều dài đoạn trên bản đồ và tiến độ di chuyển của robot. Cả hai gửi mức pin thực của mô hình qua MQTT. Webots lưu pin tại `/state/.smartfleet-battery-R01.json` (tương tự cho R02). Phiên Fast Simulation mới bắt đầu với 85%. Trên 8096 có thể chọn pin khởi tạo.

Mô hình mặc định: 0,35 điểm phần trăm/mét và 0,03 điểm phần trăm/phút idle. Đây là thông số demo, không phải đặc tính pin JetRacer. Khi đổi mô hình, backend chờ controller xác nhận revision mới trước khi giao task. Hết pin mô phỏng thì controller dừng; không giả hoàn thành nhiệm vụ.

Robot mô phỏng sạc tại chỗ với tốc độ 12 điểm phần trăm/phút đến tối đa 100%. Robot phải đứng yên, đã xác nhận vị trí và đang rảnh tại mốc có vai trò `WAITING` hoặc `CHARGING`, hoặc tại trạm giao cuối sau khi backend xác nhận nhiệm vụ hoàn tất. Webots tính bằng thời gian mô phỏng. Khi chờ xác nhận hàng, chờ giao lộ, Pause, hoặc Recovery, robot chưa đủ điều kiện sạc tại chỗ.

Maintenance bấm **Simulate manual recharge**, nhập mức pin mong muốn, lý do và xác nhận xe ảo dừng. Backend không ghi ngay một giá trị pin giả vào Robots: yêu cầu được lưu, gửi qua MQTT và chỉ hoàn tất khi controller đứng yên/không có mission hoặc safety hold xác nhận. Không cho sạc khi còn assignment ACTIVE hoặc chu kỳ sạc chưa xong. Gửi lại cùng request ID và nội dung không nạp đầy lần nữa.

Các journal pin là runtime riêng, bị loại khỏi Git và Docker build context. Không xóa file để vượt qua safety hold hay làm robot tự đầy pin.

## Robot vật lý

Pin lấy từ telemetry thực tế của robot. Endpoint sửa pin thủ công bị chặn khi bật energy planning; thao tác simulated recharge từ chối robot PHYSICAL. Không cài thêm thư viện hoặc thay code ROS/camera đang chạy trên JetRacer trong thay đổi này.

Mẫu pin có thời điểm riêng: heartbeat hoặc telemetry chỉ có vị trí/vận tốc không làm một mẫu pin cũ trở thành mới. Mặc định cần mẫu trong 45 giây. Dữ liệu thiếu/cũ/sai nguồn không được dùng để khẳng định đủ pin.

Theo thông tin khoảng cách QR khoảng 60–100 cm, mặc định vật lý tạm đặt 0,3–0,5 m/grid unit trên Map 1 (QR liền kề cách hai grid units), và tốc độ giả định 0,05–0,12 m/s. Đây là **khoảng dự kiến chưa đo**, không phải calibration. Chưa có mức hao pin/mét nên quyết định đủ pin là UNKNOWN, không lấy hệ số mô phỏng gán cho xe thật.

`EnergyPlanning:RequirePhysicalCalibration=false` mặc định giữ khả năng demo vật lý theo điều kiện pin thực mới và ngưỡng tối thiểu hiện có: ít nhất 20%, kèm các chốt online/route/payload/maintenance hiện có. Giao diện ghi rõ **energy unverified**, không chứng nhận đủ pin cho toàn tuyến. Đặt `ENERGY_REQUIRE_PHYSICAL_CALIBRATION=true` khi muốn chặn luôn xe thật chưa có mô hình đã hiệu chuẩn.

Khi có số đo, Maintenance nhập khoảng cách/grid unit, khoảng vận tốc, % pin hao trên mét, idle và thời gian chờ trong **Configure energy model**; xác nhận dữ liệu đo và lý do. Calibration gắn với robot type, warehouse và map revision. Đổi type sang PHYSICAL, đổi warehouse hoặc sửa map không được tái sử dụng âm thầm hệ số Webots.

## Cách ước lượng

Planner dùng cùng các liên kết có hướng, tránh điểm đang bị giữ và thuật toán đường đi như dispatch. Trước khi commit giao task, tính lại trên tuyến đã đóng băng thực sự; lưu snapshot vào `MissionEnergyEstimates`. Áp dụng cho cả MANUAL và AUTO.

```text
quãng đường = tổng chiều dài các cạnh robot → pickup → delivery
thời gian chạy = quãng đường / vận tốc + thời gian quay
thời gian task = thời gian chạy + ngân sách pickup/delivery + ngân sách chờ giao lộ
pin dự kiến tiêu thụ = (quãng đường × %/m + thời gian task × idle %/phút) × hệ số dự phòng
pin cần lúc giao task = pin dự kiến tiêu thụ + mức pin dự trữ
```

Dự trữ mặc định 20%; hệ số dự phòng 1,25 cho Webots, 1,5 ở mẫu cấu hình vật lý. Dùng phía dài/chậm của khoảng ước lượng để xét pin. Đây là mô hình đơn giản: chưa có hệ số tải hàng, nhiệt độ, sức khỏe pin hoặc độ dốc. Các mô hình vật lý cần đo trong điều kiện tải đại diện; không coi tên “calibrated” là chứng nhận của BMS.

Thời gian Webots ghi rõ **simulation time**. Khi có realtime factor đo từ controller, giao diện thêm ước lượng thời gian thực theo tốc độ render hiện tại. Các ngân sách chờ là giả định; operator có thể lâu hơn và giao lộ có thể chờ không giới hạn. ETA không thay thế điều kiện xác nhận hàng hay cấp quyền giao lộ, không dùng timer để giả đến nơi/hoàn thành.

## Sạc thủ công và các trạng thái an toàn

Overlay mới bật `ManualChargingOnly=true`: sau giao hàng đã xác nhận, không tạo chu kỳ tự quay về sạc mới. Robot thiếu pin không được tự chạy đi sạc. Maintenance kiểm tra xe/hàng, dùng quy trình Pause/Recovery nếu cần rồi sạc hoặc thay pin thủ công; xe thật tiếp tục báo số đo của chính nó.

Các assignment, cargo, berth và khóa giao lộ chưa giải quyết được giữ nguyên. Simulated recharge không xóa Pause, lỗi, journal mission hay khóa tài nguyên. Hủy task có thể giữ robot để Maintenance phục hồi thủ công; không dùng nút sạc để ép bỏ hold. Hoàn tất các chu kỳ sạc/cancellation/recovery đang có trước khi đổi chính sách vận hành.

## Cập nhật và bật trên laptop bên kia (Windows/PowerShell)

Thực hiện **trên laptop đang giữ quyền điều phối Aiven**, trong thư mục repo của laptop đó (ví dụ `D:\Download\GITHUB\Capstone\CAPSTONE_SmartFleet`). Laptop hiện tại đã nhả quyền; không bật backend dùng Aiven ở cả hai máy. Mọi operator tiếp tục dùng chung web của máy chủ, không khởi động backend riêng.

Docker Desktop phải đang chạy Linux containers; máy có Git, Python và `.env`/CA Aiven đã hoạt động. Không sao chép `.env` từ laptop khác, không chạy lại `setup_demo.py` hoặc `configure_aiven.py` để cập nhật tính năng này. Giữ nguyên `COMPOSE_PROJECT_NAME`, CA, các biến `AIVEN_*`, tài khoản và các volume runtime. Không đổi Map/bố trí robot trong lúc cập nhật.

### 1. Lấy code đúng nhánh

Mở PowerShell tại thư mục repo trên laptop bên kia:

```powershell
git status --short
git branch --show-current
git fetch origin
git switch feat/aiven-warehouses-task-resume
git pull --ff-only origin feat/aiven-warehouses-task-resume
```

Nếu có sửa đổi chưa lưu hoặc Git báo diverged/conflict, giữ lại công việc đó và xử lý trước; không dùng `reset --hard`, `clean` hoặc force pull. `git pull` không đưa các file `.env`/CA/volume riêng của máy này lên Git.

### 2. Dừng backend khi fleet đã an toàn

Hoàn tất hoặc Recovery mọi nhiệm vụ chưa giải quyết và chu kỳ sạc; xác nhận trực tiếp xe thật đứng yên, dừng notebook điều khiển khi cập nhật. Pause một mission vẫn là mission ACTIVE: chưa đủ điều kiện để migration. Không dùng SQL để ép hoàn thành hay xóa hold.

```powershell
docker compose stop --timeout 30 backend webots
python tools/configure_energy_planning.py
if ($LASTEXITCODE -ne 0) { throw 'Chưa kiểm tra được database; dừng cập nhật.' }
```

Lệnh Python trên **chỉ đọc** trạng thái và không in thông tin đăng nhập. Khi schema chưa có, cần `coordinatorRunning=false`, `activeAssignments=0`, `unfinishedMissions=0`, `unfinishedCharging=0`, `sceneTransition=null`. Nếu khóa vẫn còn, kiểm tra backend ngoài Docker hoặc máy khác; không `pg_terminate_backend`.

### 3. Sao lưu và thêm schema

```powershell
python tools/configure_energy_planning.py --apply
if ($LASTEXITCODE -ne 0) { throw 'Migration chưa thành công; chưa bật tính năng.' }
python tools/configure_energy_planning.py
```

`--apply` kiểm tra fleet/khóa, tạo full backup và kiểm tra archive, rồi cài `Database/20261129_energy_planning.sql` trong transaction có khóa điều phối. Backup nằm riêng tại `%LOCALAPPDATA%\SmartFleet\aiven-migration`. Kết quả sau cùng phải có `schemaReady=true`. Nếu schema đã đủ, chạy lại không nhập lại dữ liệu. Không sửa/xóa task, robot hay lịch sử hiện có. Không cần PostgreSQL cài riêng trên Windows: helper dùng CLI trong Docker và `.env`/CA hiện có.

### 4. Bật overlay, giữ nguyên cấu hình hiện tại

Chạy đoạn sau **tại repo, trong PowerShell**. Nó chỉ thêm `compose.energy.yaml` ở cuối danh sách Compose của `.env`, không thay cấu hình hotspot/hybrid/map hay in nội dung secrets:

```powershell
@'
import os, sys
sys.path.insert(0, "tools")
from aiven_support import read_env, update_env
cfg = read_env()
separator = cfg.get("COMPOSE_PATH_SEPARATOR", os.pathsep)
files = [f.strip() for f in cfg.get("COMPOSE_FILE", "").split(separator) if f.strip()]
if "compose.aiven.yaml" not in files:
    raise SystemExit("Expected the existing Aiven setup; no configuration changed.")
files = [f for f in files if f != "compose.energy.yaml"] + ["compose.energy.yaml"]
update_env({"COMPOSE_FILE": separator.join(files)})
print("Saved energy overlay; existing host/map/runtime settings retained.")
'@ | python -
if ($LASTEXITCODE -ne 0) { throw 'Chưa lưu overlay; dừng cập nhật.' }
```

Đoạn này giữ nguyên các biến khác. Nếu PowerShell đang đặt `$env:COMPOSE_FILE` riêng thì biến đó có thể ghi đè `.env`: bỏ override cũ hoặc cập nhật cùng danh sách, rồi tiếp tục trong cùng repo/project. Không chạy `docker compose config` để chép toàn bộ output gửi người khác vì output chứa secrets.

Overlay bật `EnergyPlanning__Enabled=true`, `EnergyPlanning__ManualChargingOnly=true`. `ENERGY_REQUIRE_PHYSICAL_CALIBRATION` mặc định `false`: xe thật chưa hiệu chuẩn được hiển thị **energy unverified**, vẫn áp dụng pin thực mới, ngưỡng tối thiểu và mọi chốt an toàn. Khi có calibration và muốn bắt buộc, đặt biến này thành `true` trong `.env` rồi recreate backend.

### 5. Build và chạy phiên bản mới

```powershell
docker compose build backend web webots
if ($LASTEXITCODE -ne 0) { throw 'Build chưa thành công; chưa khởi động lại fleet.' }
```

Chọn **một** lệnh theo chế độ đang dùng:

```powershell
# Hybrid hoặc demo có robot mô phỏng:
docker compose up -d --no-build backend mqtt web webots

# HOẶC chỉ JetRacer, không bật world Webots:
# docker compose up -d --no-build backend mqtt web
```

Frontend/backend/Webots cần cùng phiên bản. Build Webots trước cả khi hiện tại chỉ dùng xe thật giúp lần bật mô phỏng sau không dùng controller cũ. Không dùng `down -v`, đổi tên project/volume hoặc xóa journal để cập nhật. Restart trên cùng simulator volume giữ mức pin; một lần đổi map/world đầy đủ vốn tạo runtime volume mới theo cơ chế map manager hiện có, nên không coi đó là restart giữ cùng pin.

Nếu đang dùng chuyển map/bố trí robot, giữ host map manager online:

```powershell
.\tools\start_map_manager.ps1
```

Script này không tự phát task hay chạy động cơ; nếu manager đã chạy thì không tạo bản thứ hai.

### 6. Kiểm tra trước khi giao task thật

- Đăng nhập web trên laptop máy chủ, bấm Ctrl+F5. Các điện thoại/máy khác dùng cùng địa chỉ LAN của máy chủ, ví dụ `http://IP_MAY_CHU:8080`; `localhost` trên điện thoại không phải laptop.
- **Fleet Status → Battery & energy planning** xuất hiện. Admin/Maintenance có quyền cấu hình/sạc mô phỏng; operator chỉ xem. JetRacer hiển thị pin đo thực, không có nút đặt pin.
- Đợi robot online, camera xác nhận QR và mẫu pin **fresh**. Với Webots còn phải đợi telemetry xác nhận model mới; không giao khi mẫu thiếu/cũ hoặc recharge đang pending. Nếu không có robot mô phỏng đang bật thì không cần chờ ACK từ R01/R02 đã tắt.
- Mở **Transport tasks → Assign** của task mong muốn: xem cả robot → pickup → delivery, khoảng thời gian và pin dự trữ. Thiếu pin giữ QUEUED và báo Maintenance. Chưa cần tạo một nhiệm vụ chạy thử chỉ để xem thông số.
- Với Webots thiếu pin, Maintenance dùng **Simulate manual recharge** khi robot rảnh/đã xử lý mọi mission/hold; đợi controller ACK rồi giao lại. Với JetRacer, sạc/thay pin thật và chờ telemetry mới; không nhập một giá trị pin giả.
- **Live tracking & handover** của mission mới có dự kiến phần việc còn lại. Pause/safety hold/chờ operator không có giờ hoàn thành cố định. Pickup/delivery vẫn cần xác nhận của operator đúng trạm như trước.

Nếu gặp `Another SmartFleet backend already controls this shared database`, dừng lần khởi động trùng và kiểm tra máy đang giữ quyền; không ép ngắt PostgreSQL. Nếu mất panel, kiểm tra đã thêm overlay và recreate backend/web đúng phiên bản. Nếu chờ ACK Webots lâu, kiểm tra đã build/start đúng controller, cùng MQTT và đúng map trước; không xóa runtime state để bỏ chốt.

## Kiểm thử đã thực hiện

PostgreSQL tạm kiểm tra migration áp dụng hai lần, chặn giao tay/tự động khi thiếu pin, giữ nguyên hàng đợi/outbox, sample freshness, cấm sửa pin vật lý, recharge có ACK/idempotency, snapshot tuyến thực, trạng thái Pause/chờ xác nhận và invalidation calibration khi đổi identity.

Trong Docker/PostgreSQL/MQTT/Webots riêng: R01 ở khoảng 21%, task cần khoảng 21,881% gồm reserve nên API trả 409, task vẫn QUEUED và Maintenance nhận một cảnh báo. Sau ACK sạc lên khoảng 80%, robot đủ điều kiện; giao task, quan sát xe ảo di chuyển khoảng 4 cm rồi Pause có ACK. Cùng task được giữ, dự báo không đặt giờ hoàn thành khi Pause. Không chờ robot hoàn thành cả tuyến và không chạy động cơ JetRacer thật.

Chi tiết kết quả: [energy-validation-2026-11-29.json](energy-validation-2026-11-29.json). Dữ liệu Aiven và backend điều phối thực tế không bị dùng cho các test này.

## Xếp hạng robot cho Auto Dispatch

Auto Dispatch trước đây lấy robot có phần trăm pin hiện tại cao nhất trong số
các robot vượt qua kiểm tra. Nếu pin bằng nhau, RobotId nhỏ hơn được chọn.
Bộ lập lịch vẫn chọn task theo CRITICAL, PriorityLevel, ScheduledTime, CreatedAt,
TaskId. Sau khi đã chọn một task và lọc robot theo các điều kiện hiện hành,
bộ xếp hạng mới chọn một trong ba chế độ cho toàn bộ tập ứng viên.

| Chế độ | Dữ liệu dùng để xếp hạng | Trọng số mặc định |
| --- | --- | --- |
| FULL_WEIGHTED | Tuyến tới pickup, pin dự kiến khi hoàn thành, ETA cùng cơ sở thời gian | 0,40 / 0,35 / 0,25 |
| DISTANCE_BATTERY_FALLBACK | Tuyến tới pickup và mẫu pin hiện tại còn mới đúng nguồn | 0,60 / 0,40 |
| LEGACY_BATTERY_FIRST | Pin hiện tại, sau đó RobotId | Không tính điểm |

Khoảng cách dùng tổng chiều dài các đoạn trên tuyến khả thi từ QR mà camera
đã xác nhận đến pickup, nhân với thang ô dùng trong lệnh tuyến
(`DemoRoute:MetersPerGridCell`). Đây là khoảng cách trên bản đồ, có thể khác
quãng đường đo thực. Energy Planning cung cấp pin dự kiến và ETA cận trên
gồm di chuyển, rẽ, thời gian dự trù chờ giao lộ và hai bước bàn giao.
ETA của Webots và xe thật chỉ được so sánh nếu cùng cơ sở thời gian.
Xe thật chưa hiệu chuẩn chỉ có thể dùng fallback nếu chính sách cho phép
điều phối, và mẫu pin thực còn mới. Kiểm tra năng lượng vẫn chạy cả khi
tắt tính năng xếp hạng.

Với giá trị nhỏ là tốt, điểm thành phần `s = (max − x) / (max − min)`.
Với giá trị lớn là tốt, `s = (x − min) / (max − min)`.
Min và max lấy từ các ứng viên đủ điều kiện của task đó. Khi max = min,
cả nhóm nhận 0,5 cho thành phần đó. Điểm tổng
`Σ(w × s) / Σ(w)`. Điểm bằng nhau được phân hạng theo pin hiện tại trên
hồ sơ robot, rồi RobotId. Dữ liệu thiếu hoặc không thể so sánh khiến cả
nhóm dùng chế độ dự phòng. Trọng số không hữu hạn, âm hoặc tổng bằng 0
ghi cảnh báo và dùng cách xếp hạng cũ.

| Trường hợp kiểm thử | Dữ liệu hoặc điều kiện | Kết quả |
| --- | --- | --- |
| Gần pickup với pin thấp hơn nhẹ | R01 2 m, pin dự kiến 85%, ETA 160 s; R02 0,8 m, 82%, 100 s | Legacy chọn R01 nếu pin hiện tại 90% so với 85%. Weighted chọn R02, 0,65 so với 0,35 |
| Thiếu dự trữ | Pin 20%, dự trữ 20%, tuyến vẫn tiêu thụ năng lượng | Ứng viên bị loại trước khi xếp hạng và task giữ QUEUED nếu không có xe khác |
| Tuyến/ETA | Ứng viên xa hơn nhưng có ETA tốt hơn và pin dự kiến cao hơn | Điểm 0,60 so với 0,40 trong kiểm thử điểm; ETA thực lấy từ Energy Planning, bao gồm dự trù giao lộ |
| Xe thật thiếu calibration | Tuyến có thể so sánh và pin đo đủ mới | Fallback dùng pin hiện tại; cấu hình bắt buộc calibration vẫn loại xe |
| Các chỉ số bằng nhau | Khoảng cách 0, dự báo pin và ETA bằng nhau | Điểm 0,50; pin hiện tại cao hơn thắng, sau đó RobotId thấp hơn |

`TaskAssignments.DispatchScore`, `CandidateDistanceMeters` và
`AssignmentReason` lưu điểm, đoạn tới pickup và lý do thực tế của lần chọn.
Điểm chuẩn hóa có ý nghĩa trong cùng nhóm ứng viên. Khoảng cách và ETA
tương quan, đặc biệt trên các tuyến có tốc độ gần nhau. Các trọng số này
dùng cho đánh giá prototype, chưa có hiệu chuẩn thời gian thực nghiệm
hoặc bằng chứng rằng chúng tối ưu cho mọi kho.

Mặc định tắt. Trong môi trường thử nghiệm riêng, đặt
`AUTO_DISPATCH_WEIGHTED_SELECTION=true` trong `.env` của Compose; đặt
`false` để quay về chế độ cũ. Tùy chọn tinh chỉnh
`AUTO_DISPATCH_DISTANCE_WEIGHT`, `AUTO_DISPATCH_BATTERY_WEIGHT`,
`AUTO_DISPATCH_TIME_WEIGHT`, `AUTO_DISPATCH_FALLBACK_DISTANCE_WEIGHT`
và `AUTO_DISPATCH_FALLBACK_BATTERY_WEIGHT`. Áp dụng bằng cách tạo lại
service backend ở cửa sổ bảo trì. Chạy backend trực tiếp dùng cấu hình
`AutoDispatch:WeightedSelection` trong appsettings hoặc các biến
`AutoDispatch__WeightedSelection__...` tương ứng.

Mã liên quan nằm trong `AutoDispatchService.cs`, `RobotSelectionScoring.cs`,
`EnergyPlanningService.cs`, `appsettings.json` và `compose.yaml`. Bài kiểm thử
chấm điểm và điều phối nằm trong `RobotSelectionScoringTests.cs` và
`EnergyPlanningTests.cs`. Khi tuyến hoặc map đổi giữa chấm điểm và chuẩn bị
mission, lần gán bị hủy và worker đánh giá ở lượt tiếp theo. Các điểm, nhiệm
vụ và outbox chỉ được lưu cùng giao dịch gán thành công.
