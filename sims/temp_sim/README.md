# StockOps AIoT — Warehouse Temperature Simulator (`temp_sim`)

Bộ mô phỏng cảm biến nhiệt độ & độ ẩm (`SHT30`) cho 4 khu kho (`DRY`, `CHL`, `FRZ`, `COS`), chạy như một tiến trình độc lập ở cổng `5101`, hoàn toàn tách biệt với `wms/` và `wms.db`.

## 1. Chạy simulator

Từ thư mục gốc `StockOps`:

```bash
# Windows PowerShell
.\.venv\Scripts\python.exe -m sims.temp_sim.app
```

Mở trình duyệt tại: **http://localhost:5101**

## 2. Biến môi trường tùy chọn (`.env`)

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `TEMP_SIM_PORT` | `5101` | Cổng chạy web simulator |
| `TEMP_SIM_HOST` | `127.0.0.1` | Chỉ máy này mở được. Đừng đổi thành `0.0.0.0`: trang simulator không có đăng nhập, người cùng Wi-Fi đổi được địa chỉ đích và lấy `INGEST_KEY` |
| `STOCKOPS_URL` | `http://localhost:5000` | Địa chỉ StockOps nhận dữ liệu |
| `INGEST_KEY` | trống | Giá trị gửi trong header `X-Ingest-Key` |
| `TEMP_SIM_PUSH` | `0` | `1` = tự động đẩy dữ liệu lên StockOps ngay khi khởi động |
| `TZ_OFFSET` | `7` | Múi giờ kho (UTC+7) |

## 2b. Nhịp chạy

- Máy mô phỏng chạy 4 nhịp/giây và gửi lên StockOps mỗi nhịp; trang tại cổng 5101 cập nhật 4 lần/giây.
- Tốc độ: x1, x10, x30, x60, x120, x600, x3600.
- Tắt temp_sim quá 10 giây thì StockOps coi là mất tín hiệu: nhiệt độ các khu về giữa ngưỡng, có cảnh báo "Mất tín hiệu cảm biến" (ADR-024).

## 3. Hợp đồng API đẩy sang StockOps (dùng khi tích hợp)

Khi bật đẩy tự động hoặc bấm **Gửi ngay 1 nhịp**, simulator gửi:

- **Method & Path:** `POST {STOCKOPS_URL}/api/ingest/sensor`
- **Headers:** `Content-Type: application/json`, `X-Ingest-Key: <INGEST_KEY>`
- **StockOps trả lời:** `200` đã ghi nhiệt độ, độ ẩm mới nhất của từng khu vào `zones` (cảnh báo nhiệt độ tự bật/tắt theo số mới);
  `401` sai hoặc thiếu khóa; `403` máy chủ chưa đặt `INGEST_KEY` (cổng đang tắt); `400` dữ liệu sai (khu lạ, thiếu `temp`/`hum`,
  không phải số, ngoài khoảng đo, quá 500 bản ghi) hoặc là dữ liệu lịch sử (`source` kết thúc bằng `backfill`: bản hiện tại chưa lưu lịch sử).
  Một lô có 1 bản ghi sai thì cả lô bị từ chối. Cũng nhận 1 bản ghi lẻ `{zone, temp, hum}` (cho ESP32).
- **Dự báo sớm:** StockOps dùng `rate_c_per_min` (°C/phút, simulator hồi quy trên 10 phút mô phỏng gần nhất) để tính số phút tới ngưỡng của khu; còn ≤ 15 phút thì báo "Sắp vượt ngưỡng".
  Không gửi trường này thì không có dự báo. `eta_breach_min`, `status`, `events` hiện chưa dùng.
- **Body:**

```json
{
  "source": "temp_sim",
  "readings": [
    {
      "sensor_id": "SHT30-CHL-01",
      "zone": "CHL",
      "temp": 4.62,
      "hum": 74.1,
      "ts": "2026-11-27T21:20:00+07:00",
      "status": "ok",
      "rate_c_per_min": 0.002,
      "eta_breach_min": null,
      "events": []
    }
  ]
}
```
