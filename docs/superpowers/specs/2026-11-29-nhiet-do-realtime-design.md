# Nhiệt độ cập nhật liên tục, mất tín hiệu thì về giá trị ổn định

Chủ dự án duyệt ngày 2026-11-29: temp_sim vẫn tự gửi lên StockOps; nhiệt độ trên StockOps cập nhật mỗi 1 giây.

## Vì sao
- temp_sim chạy 1 nhịp/giây: ở x60 mỗi nhịp nhảy 1 phút mô phỏng, số nhảy từng nấc. Trang sim vẽ lại toàn bộ 4 thẻ mỗi giây, nút bị tạo lại, đồ thị giật. Tốc độ chỉ có 4 nấc (x1 → x60 nhảy 60 lần).
- temp_sim tắt thì StockOps giữ mãi số cuối (vd 27°C lúc hỏng máy nén), cảnh báo đỏ treo mãi.
- StockOps chưa có chỗ xem nhiệt độ sống; Sơ đồ kho phải tải lại trang.

## Thiết kế
**StockOps**
- `core.SEEN` {khu: lúc nhận số đo gần nhất}; `core.LOST = 10` giây. Chỉ những khu đã nhận số trong lần chạy này mới có thể "mất tín hiệu": bản chạy thật chưa có cảm biến và các test dùng số trong database không đổi hành vi.
- `core.settle(con)`: khu quá 10 giây không nhận được gì thì ghi `zones.temp` = giữa ngưỡng `(tmin + tmax) / 2`, bỏ dự báo (`TREND`), chuyển khu vào `core.GONE`. Gọi ở đầu `GET /api/climate`, `/api/alerts`, `/api/dashboard` trong transaction riêng (`with con:` + `lock(con)`), không gọi trong `zone_status()` (hàm đó chạy cả trong transaction ghi, mở transaction thứ 2 sẽ kẹt khóa).
- `get_alerts()` thêm 1 cảnh báo mức vừa `signal:SENSOR` khi có khu trong `GONE`: không nổi, nằm ở thanh bên, nói rõ đang dùng giá trị ổn định. Có số đo lại thì khu ra khỏi `GONE`.
- `GET /api/climate` (quyền `dash.view`, mọi role): `{zones: [{code, name, temp, hum, tmin, tmax, state: live|lost|none, rate}]}`.
- Ô "Nhiệt độ kho" ở thanh bên (mọi role), `static/js/climate.js` hỏi 1 giây/lần khi tab đang mở; màu: trong ngưỡng / sắp vượt (vàng) / ngoài ngưỡng (đỏ) / mất tín hiệu (xám). Phát sự kiện `climate` để trang Sơ đồ kho cập nhật số tại chỗ.
- Hồi quy giới hạn: hồ sơ ADR-024, cập nhật dòng Realtime trong `architecture.md` và `CLAUDE.md`.

**temp_sim**
- 4 nhịp/giây (`tick_sec = 0.25`), gửi lên StockOps mỗi nhịp bằng luồng nền (chỉ gửi bản mới nhất), gửi tới `127.0.0.1` thay cho `localhost` (đo được: `localhost` mất ~2 giây/lần trên Windows, `127.0.0.1` ~15 ms).
- Tốc độ: x1, x10, x30, x60, x120, x600, x3600.
- Lịch sử 2400 điểm (đủ 10 phút mô phỏng ở x1 cho cửa sổ tính tốc độ); trang chỉ nhận 120 điểm cuối.
- Trang sim hỏi trạng thái 4 lần/giây, cập nhật số, nhãn, nút, đường đồ thị tại chỗ (không thay cả khối HTML).

## Không làm
- StockOps không tự gửi request tới temp_sim (giữ chiều cảm biến gửi lên như ESP32, ADR-002, ADR-020).
- Không thêm bảng, không migration (010–012 đang có chủ ở `tich-hop-pr`).
- Không SSE.

## Giới hạn đã biết
- Khởi động lại StockOps khi temp_sim đang tắt: chưa có số nào trong lần chạy mới nên không biết khu đó từng có cảm biến, database giữ số cuối cho tới khi temp_sim gửi lại.
- Độ ẩm khi mất tín hiệu giữ số cuối (StockOps không có ngưỡng độ ẩm để lấy giá trị giữa).
