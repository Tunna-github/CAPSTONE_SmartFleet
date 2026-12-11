# Local PostgreSQL and database snapshots

Each Docker host runs its own PostgreSQL database. Open the same host's web address when several operators need to see the same live tasks and robot locations. Snapshots transfer data at a point in time between hosts. Data entered separately on two hosts must be reconciled before publishing a new shared snapshot.

## Set up another computer

Start Docker Desktop and copy the full SmartFleet `.sql` file to Downloads. Open PowerShell in the repository and use Python 3 to import the SQL file directly without a key.

```powershell
git pull --ff-only
python tools/local_database.py import "$env:USERPROFILE\Downloads\smartfleet-local-2026-12-10-full.sql" --start
```

Replace the filename if your export has a different name. The command starts PostgreSQL, the backend and the web app and checks [http://localhost:8080](http://localhost:8080). Sign in with an account from the SQL file.

Import verifies the restored tables in a new volume and retains the previous database. It can restart an idle local backend with MQTT workers and AUTO dispatch already disabled. If Webots or a backend with robot control is running, finish or recover the work and stop those services safely before importing. MQTT workers and AUTO dispatch start disabled after import.

The imported copy keeps the selected map. Navigation reservations and robot journals are stored per host or device. For local map management, run `python tools/map_switch_worker.py` on the Docker host. If a host command needs to log in, set its `DEMO_*_PASSWORD` in the private `.env` to the corresponding account password from the imported database.

## Kết nối lại R03 sau khi import trên Windows

1. Import snapshot **Map 1** theo lệnh ở trên. Công cụ import đặt `LOCAL_MQTT_WORKERS=false` và bỏ cấu hình mở cổng broker ra hotspot. Vì vậy, website có thể mở ở `8080` dù R03 chưa trao đổi được với Backend.
2. Bật **Mobile hotspot** trên máy chạy Docker và nối Jetson vào hotspot. Kiểm tra IPv4 của adapter hotspot bằng `ipconfig`. Khi không có nhiệm vụ đang chạy, mở lại broker. Thay địa chỉ ví dụ bên dưới nếu adapter của máy dùng IP khác.

   ```powershell
   docker compose stop backend
   python tools/mqtt_hotspot.py --enable --address 192.168.137.1 --port 1883
   ```

3. Mở file **`.env` ngay thư mục gốc của repo**, sửa hai dòng đang có thành các giá trị dưới đây. File `compose.local.yaml` đọc `LOCAL_MQTT_WORKERS` để kích hoạt MQTT trong Backend. Giữ `LOCAL_AUTO_DISPATCH=false` nếu giao task bằng tay từ website.

   ```dotenv
   LOCAL_MQTT_WORKERS=true
   LOCAL_AUTO_DISPATCH=false
   ```

   ```powershell
   docker compose up -d --no-deps backend
   docker compose port mqtt 1883
   Invoke-RestMethod http://localhost:8080/healthz
   ```

4. Trong `physical-profile.json` trên Jetson, giữ `robotCode` là `R03` và đặt `brokerHost` thành IP hotspot của máy chạy Docker, `brokerPort` thành cổng đã mở. Backend trong Docker vẫn dùng `mqtt:1883`. Để xe đứng yên trước marker trên Map 1, chạy controller chính theo quy trình của xe và xác nhận Manual Heading nếu notebook yêu cầu. Chờ **Backend READY acknowledged: yes**, sau đó mở **Assign Robot** trên `8080` và kiểm tra R03 đủ điều kiện nhận task.

Chỉ một máy điều phối cùng một R03 tại một thời điểm. Khi chuyển máy chạy demo, kết thúc lượt chạy cũ và kết nối Jetson sang broker của máy mới. Nếu dùng tuyến có cua, giữ cấu hình quyền cua riêng của máy và Jetson đã được xác minh trước đó. Snapshot SQL chỉ mang dữ liệu PostgreSQL.

## Phạm vi dọn dữ liệu cho lượt demo

Sao lưu trước. Trên `8080`, dùng **Admin Dashboard → Reset dữ liệu demo** nếu bản build có tính năng này. Nút bắt đầu lượt mới với danh sách task và mission trống, mã hiển thị task bắt đầu từ `T001`. ID nội bộ và lịch sử mission được giữ để tra cứu. Muốn ID thật bắt đầu từ `1`, chuẩn bị một database demo riêng đã nạp cấu hình và chưa có task hoặc mission, rồi thử khôi phục trước khi dùng.

| Dữ liệu | Cách xử lý |
| --- | --- |
| Task, phân công và mission demo cũ | Dọn khỏi màn hình lượt mới. Nếu chuẩn bị database demo riêng, có thể bỏ dữ liệu demo đã kết thúc và các waypoint, lịch sử trạng thái, xác nhận pickup/delivery đi kèm. |
| Thông báo cũ, incident đã xử lý, telemetry và lịch sử giao lộ cũ | Dọn thông báo và incident đã xử lý theo chức năng có sẵn. Có thể lược telemetry và lịch sử giao lộ khỏi bản demo riêng. Giữ incident đang mở. |
| Lệnh robot, checkpoint và khóa an toàn | Xử lý hết lệnh chờ qua quy trình vận hành hoặc Maintenance. Giữ reservation, occupancy, checkpoint, journal và khóa recovery còn hiệu lực. |
| Tài khoản, cấu hình kho và robot | Giữ users, roles, quyền trạm, `RobotID`, `RobotCode`, danh tính MQTT, tải trọng, giới hạn tốc độ, map, QR/ArUco, chiều làn, giao lộ, trạm và cấu hình sạc. |
| Cấu hình hệ thống và hồ sơ | Giữ energy model, trọng số dispatch, lịch sử bảo trì, audit quản trị, schema và migrations. Báo cáo của lượt mới lấy dữ liệu phát sinh trong lượt đó nếu màn hình hỗ trợ lọc theo lượt. |

## Export a SQL file for another computer

Finish or recover active work before exporting, then run:

```powershell
python tools/local_database.py export
```

Copy the file from the path printed by the command. Send it privately because it contains live account and warehouse data.

## Optional encrypted snapshots in Git

Choose one host as the source for each release. Use a private repository for real fleet snapshots and share the snapshot key separately. The public repository can host this guide. Keep SQL, `.env`, robot profiles with credentials and key files in private storage.

```powershell
# Write a private, restorable SQL file and update the encrypted Git file.
python tools/local_database.py export --git

# After committing any intended code changes, publish the snapshot and push the current branch.
python tools/local_database.py export --publish
```

The publish command commits only the snapshot file, then pushes the current branch to its configured upstream. A plain `git push` sends existing commits. On another computer, pull the new commit and run the import sequence to select its updated snapshot.
