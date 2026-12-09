# Live Tracking 2D bằng odometry cho JetRacer

## Luồng dữ liệu

`/odom_raw` → ROS bridge hiện có → tracker chỉ đọc trong `runtime.py` → phần mở rộng `odometryTracking` trên MQTT telemetry 1 Hz → `RobotTelemetryUpdated` → Dashboard và Live Tracking.

- Tracker đếm delta XY hợp lệ trong chặng đang chạy. Camera xác nhận QR và backend ACK waypoint mới là điều kiện để gắn bộ đếm với chặng kế tiếp. Quét lại QR hiện tại và Pause/Resume giữ số đã đếm. `encoderDistanceM` vẫn là tổng khoảng cách theo phiên như trước.
- Telemetry gắn với mã xe qua MQTT topic, phiên controller, thứ tự bản tin, thời điểm lấy mẫu, mission, map revision, waypoint index và cặp QR. Backend loại dữ liệu quá hạn, trùng hoặc cũ và chỉ chuyển phần mở rộng từ thiết bị PHYSICAL. Hai bản đồ đối chiếu lại chặng với mission hiện hành. Sau khi refresh, bản đồ dùng bản tin mới kế tiếp và có thể hiển thị checkpoint trong lúc chờ.
- Hai bản đồ hiển thị cùng một ước tính theo `clamp(distanceM / lengthM, 0, 1)`. Chuyển động trên SVG chỉ nối từ mẫu đã nhận đến mẫu mới, với thời lượng 850 ms. Khi chạm trần, nhãn **Awaiting checkpoint confirmation** vẫn giữ QR trước đó là **Last confirmed**. Khi mất luồng, ước tính hiện tại chuyển màu stale hoặc bản đồ về QR cuối khi chặng mất hiệu lực. Pause dừng animation và giữ khoảng cách.
- Bước nhảy XY, timestamp quay lùi, frame odometry đổi hoặc mất mẫu trong lúc chạy làm bỏ ước tính của chặng đến lần xác nhận checkpoint kế tiếp. Pose Webots và pose vật lý metric đã có dùng cơ chế cũ. Tracking không tham gia xác nhận QR, điều phối, reservation, chọn robot hay ra lệnh motor. Không có migration Database.

## Chiều dài vật lý

Mặc định `0.85 m` là khoảng cách tâm–tâm của hai marker liền kề. Xe có thể dừng xác nhận trước hoặc sau tâm tùy góc đặt camera. Có thể đo quãng đường từ lần dừng xác nhận đầu chặng đến lần dừng xác nhận cuối chặng, rồi nhập giá trị riêng cho từng chiều và từng xe. Cấu hình dưới đây minh họa cú pháp, với `0.82` là số ví dụ. Các giá trị hợp lệ nằm trong khoảng `0.10–20.00 m`. Đặt chiều dài riêng cho đoạn nối dài hoặc có sai lệch có hệ thống.

```json
"odometryTracking": {
  "enabled": true,
  "segmentLengthM": 0.85,
  "segmentLengthsM": {"0->1": 0.82}
}
```

Thêm thuộc tính vào object `physical-profile.json` hiện có. Cấu hình này chỉ đổi cách hiển thị tiến độ của JetRacer. Tọa độ QR và scale Webots dùng dữ liệu map hiện hành.

## Triển khai và rollback

1. Cập nhật backend và frontend từ branch `feat/aiven-warehouses-task-resume` theo quy trình hiện tại. Phiên bản controller cũ vẫn hiển thị QR như trước khi chưa có telemetry theo chặng.
2. Upload `SmartFleet-JetRacer-Odometry-Tracking-R03-R06.zip` vào `~/Public` của từng xe. Khi xe idle và trống task, dừng controller rồi đóng notebook và shutdown kernel. Chạy lệnh dưới đây trên Jetson, giữ các terminal ROS đang sử dụng.

   ```bash
   cd ~/Public
   bundle="$PWD/SmartFleet-JetRacer-Odometry-Tracking-R03-R06.zip"
   target="$PWD/SmartFleet_Physical_Demo"
   backup="$PWD/SmartFleet_Physical_Demo.before-odometry-tracking-$(date +%Y%m%d-%H%M%S)"
   stage="$(mktemp -d)"
   test -f "$target/physical-profile.json" &&
     python3 -m zipfile -t "$bundle" &&
     python3 -m zipfile -e "$bundle" "$stage" &&
     cp -a "$target" "$backup" &&
     cp "$stage"/*.py "$stage/SmartFleet_Physical_Demo.ipynb" "$stage/source-manifest.json" "$target/" &&
     printf 'Installed. Backup at %s\n' "$backup"
   ```

3. Mở lại notebook trong kernel mới và chỉ chạy cell khởi động. Kiểm tra một chặng thẳng, pause giữa chặng và reload trình duyệt. Chọn robot trên bản đồ để xem cặp QR và tiến độ. Chạy R03/R06 với hai nhiệm vụ bình thường để kiểm tra mỗi xe nhận đúng số đo của mình.
4. Để tắt phần tracking mới, đặt `odometryTracking.enabled` thành `false` rồi restart controller khi xe idle. Để rollback cả controller, đóng notebook và shutdown kernel, đổi tên thư mục đang cài rồi đưa thư mục backup về tên `SmartFleet_Physical_Demo`. Khởi động notebook cũ bằng kernel mới. Backend và frontend có thể rollback độc lập.

## Phạm vi source

| Tầng | File |
| --- | --- |
| Jetson | `odometry_tracking.py`, `runtime.py`, `SmartFleet_Physical_Demo.ipynb`, ví dụ profile line demo. ZIP giữ các module AutoHeading Stability cũ. |
| Backend | `PhysicalOdometryTracking.cs`, `RobotTelemetryEvent.cs`, `MqttRobotTelemetryWorker.cs`, `FleetRealtimePublisher.cs`. |
| Frontend | `physicalOdometry.ts`, `useRobotPoses.ts`, `LiveFleetMap.tsx`, `DashboardMap.tsx`, `WarehouseGrid.tsx`, `dashboard.css` và kiểu marker `RobotPos`. |
| Kiểm thử | `test_odometry_tracking.py`, `PhysicalOdometryTrackingTests.cs` và bài Playwright trong `operations-workspace.spec.ts`. |

## Kiểm thử và chi phí

- Baseline có 183 bài Python đạt, 9 bỏ qua và 304 bài .NET đạt. Sau cập nhật có 187 bài Python đạt, 9 bỏ qua và 306 bài .NET đạt.
- TypeScript và Vite build đạt với lockfile. Bộ Playwright toàn bộ có 142 bài đạt, 1 bỏ qua và 1 lỗi cũ ở bài chuyển màn hình 3D/handover. Bài đó tái hiện trên baseline do selector `Package code` khớp hai input. Bài Live Tracking đạt cả khi reload trang lẫn khi mock Socket đóng và SignalR kết nối lại.
- Test bao phủ các chặng R03/R06 độc lập qua hai robot giả lập, trùng và đảo thứ tự, reset hoặc nhảy odometry, nhiễu khi dừng, pause/resume, QR xác nhận trước hoặc sau chiều dài dự kiến và fallback sau tombstone.

Microbenchmark Windows dùng 40.000 lượt cập nhật cho hai robot giả lập, 20 mẫu odometry trên mỗi lần serialize telemetry. Phép đo gồm tracker và serialize JSON, không gồm MQTT, ROS, camera, GPU hoặc latency đường truyền.

| Chỉ số | Baseline | Có tracking |
| --- | ---: | ---: |
| CPU tiến trình cho cả lượt (ms) | 31,25 | 156,25 |
| Peak RSS của tiến trình (MiB) | 43,84 | 43,30 |
| Độ trễ cập nhật p50 / p95 (µs) | 0,20 / 2,90 | 1,80 / 8,20 |

**Chưa kiểm chứng vật lý trên Jetson.** Cần đối chiếu CPU/RAM, tỷ lệ rớt telemetry và chiều dài chặng trên R03/R06 trước khi dùng số đo bản đồ cho trình diễn.
