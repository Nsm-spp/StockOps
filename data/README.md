# Dữ liệu mẫu StockOps (CSV)

Thư mục này chứa **toàn bộ dữ liệu mẫu** của bản demo. Mỗi file `.csv` là 1 bảng, mở được bằng Excel.
App vẫn chạy trên database SQLite (`wms.db`). Các file CSV là nơi để bạn **xem và sửa** dữ liệu mà không cần biết SQL.

**Nguồn của bộ CSV hiện tại:** file `StockOps_Data_2025.xlsx` (vận hành cả năm 2025, 10 SKU). Các CSV được sinh bằng
`python scripts/nap_xlsx.py`. Sửa Excel rồi chạy lại lệnh đó là có bộ CSV mới (lệnh ghi đè các file `.csv` ở đây
và `ngay_goc.txt`; sổ giao dịch không khớp tồn lô thì dừng, không ghi gì).

## 3 lệnh cần nhớ

Chạy trong thư mục dự án:

| Muốn | Lệnh |
|---|---|
| Dựng lại database từ các file CSV này (TẮT server trước: Ctrl+C) | `python database.py reset` |
| Xem database đang chạy (sau khi đã thao tác trên web) | `python database.py export` → mở thư mục `exports/<ngày-giờ>/` |
| Lấy trạng thái hiện tại làm bộ mẫu mới | `python database.py export data` (ghi đè các file ở đây) |

`reset` luôn sao lưu `wms.db` cũ vào `backups/` trước khi xóa.

## Sửa dữ liệu bằng Excel

1. Mở file, ví dụ `products.csv`, bằng Excel.
2. Sửa ô, thêm dòng, xóa dòng. **Không đổi tên cột ở dòng 1.**
3. Lưu: File > Save As > chọn kiểu **CSV UTF-8 (Comma delimited) (\*.csv)**.
4. Tắt server, chạy `python database.py reset`.

Nếu file sai, `reset` báo đúng file, dòng và cột, rồi không nạp gì cả. Ví dụ: `batches.csv dòng 7: SKU 'SKU-099' chưa có trong products.csv`. Sửa xong chạy lại.

### Lỗi hay gặp với Excel

| Thấy | Lý do | Cách sửa |
|---|---|---|
| `mã vạch '8.93E+12' phải toàn chữ số` | Excel tự đổi số dài sang dạng số mũ | Bôi đen cột `barcode` > Format Cells > Text, gõ lại mã |
| `không đọc được tiếng Việt` | Lưu kiểu "CSV" thường thay vì "CSV UTF-8" | Save As lại, chọn đúng **CSV UTF-8** |

Không cần lo 3 chuyện sau, lệnh nạp tự hiểu:
- Excel máy tiếng Việt lưu dấu `;` thay cho dấu `,`.
- Số thập phân viết bằng dấu phẩy (`27,5`).
- Ngày dạng `27/11/2026` thay cho `2026-11-27`.

## Những quy ước cần biết

- **Dùng mã SKU, không dùng số id sản phẩm.** Trong `batches`, `pos`, `sos`, `txs`, cột `sku` cho biết hàng nào.
- **Cột `id` chỉ có ở `batches` và `sos`**, vì `picks` và `txs` trỏ vào chúng (`batch_id`, `so_id`). Thêm lô mới thì cho `id` một số chưa dùng. Các bảng khác tự đánh số theo thứ tự dòng.
- **Ô trống = giá trị mặc định** (ví dụ `reserved` trống = 0, `active` trống = 1).
- **Ngày tự dời cho mới.** File `ngay_goc.txt` ghi ngày tạo bộ dữ liệu. Khi nạp, ngày đó thành hôm nay và mọi ngày khác dời theo cùng số ngày. Nạp lại tuần sau thì lô "còn 5 ngày hết hạn" vẫn còn 5 ngày.
- **Sổ giao dịch tự cân.** Nếu bạn sửa `qty` của 1 lô trong `batches.csv` mà không sửa `txs.csv`, lệnh nạp ghi thêm 1 dòng điều chỉnh (`ADJ`, ghi chú "Cân sổ khi nạp từ file CSV") cho khớp tồn.
- **Mật khẩu không nằm trong file nào.** Sau `reset`, lệnh sẽ hỏi 1 mật khẩu demo dùng chung cho mọi tài khoản. Đặt riêng từng người: `python users.py passwd <tên>`.

## Các file và ý nghĩa từng cột

Thứ tự nạp: khu → sản phẩm → xe → tài khoản → khách hàng → lô → PO → đơn bán → picks → sổ giao dịch.

**zones.csv** (khu kho): `code` mã khu · `name` tên · `storage` loại kho · `cap` sức chứa (thùng) · `tmin`, `tmax` ngưỡng nhiệt độ · `temp`, `hum` nhiệt độ, độ ẩm hiện tại · `racks` × `bays` × `levels` = số dãy kệ × số ô mỗi dãy × số tầng = số ô của khu.
Sức chứa, số dãy/ô/tầng lấy từ sheet `02_Danh_Muc_Chuan`; `temp`, `hum` là số đo ngày 31/12/2025 (sheet `08_Cam_Bien_Nhiet_Do_Ngay`).

**products.csv** (10 SKU, lấy từ sheet `02_Danh_Muc_Chuan`): `sku` · `name` · `cat` ngành hàng · `unit` đơn vị · `storage` loại kho · `price` giá vốn (đ/thùng) · `safety` tồn an toàn (thùng) · `supplier` nhà cung cấp · `barcode` mã vạch EAN-13 · `pack` số đơn vị lẻ/thùng · `dims` kích thước thùng (cm) · `vol` thể tích thùng (m³) · `tmin`, `tmax` nhiệt độ bảo quản · `shelf` hạn sử dụng (ngày) · `fefo` ngưỡng cảnh báo FEFO (ngày) · `qc` 1 = phải kiểm QC khi nhập · `abc` hạng A/B/C.
Excel không có `barcode`, `pack`, `fefo`, `qc`, `abc`, `fragile` nên `scripts/nap_xlsx.py` tự suy ra: `barcode` là mã EAN-13 giả (đầu 893) · `pack` lấy từ tên ("thùng 30") · `fefo` = 1/3 hạn dùng · `qc` = 1 cho hàng mát/đông · `abc` theo doanh thu 2025 (A = 80% đầu, B = 15% kế, C còn lại) · `fragile` = 1 cho mì gói, kem, bánh. `dims` bỏ trống. Giá bán buôn có trong Excel nhưng app chưa có cột lưu.
Cột thêm từ migration 011: `weight_kg` kg/thùng · `fragile` 1 = dễ vỡ/bao bì mềm, xếp tầng trên khi lên xe · `lead_days` số ngày nhà cung cấp giao (Lead Time trong Excel).
`abc` là ABC theo **giá trị** (dùng cho kiểm kê, ABC-XYZ). Xếp ô kệ dùng ABC theo **tần suất lấy hàng**, hệ thống tự tính. `qc` = 1: mọi lô nhập của SKU này tự vào khu cách ly, Lưu kho đổi về "Đạt" sau khi QC xong.

**vehicles.csv** (đội xe): `plate` biển số · `driver` tài xế · `kind` `dry` = xe thường, `cold` = xe lạnh (hàng mát/đông phải đi xe lạnh) · `cap_qty` số thùng tối đa · `cap_kg` tải trọng (kg) · `cap_m3` thể tích thùng xe (m³) · `cost_trip` chi phí 1 chuyến (đ), dùng khi ghép chuyến.

**users.csv** (tài khoản): `username` · `name` · `role` · `active` 1 = dùng được, 0 = khóa · `created_at` ngày tạo. Quyền từng role xem `docs/roles.md`.

**customers.csv** (khách hàng, tên giả): `name` (phải trùng đúng tên trong `sos.csv`) · `channel` `sieuthi` | `daily` | `taphoa` · `min_shelf_pct` % hạn dùng còn lại tối thiểu khi giao (siêu thị 65, đại lý 50, tạp hóa 40) · `route_zone` tuyến giao (vd Q1, Q7) · `unload_min` phút dỡ hàng. Tạo đơn bán cho khách có trong file thì kênh và % HSD tự lấy từ đây.

**batches.csv** (lô hàng): `id` · `sku` · `batch_no` số lô · `exp` hạn dùng · `qty` thực có (thùng) · `reserved` đang giữ cho đơn đã soạn · `zone` khu · `bin` ô kệ (1 tới số ô của khu; mỗi ô chỉ 1 lô còn hàng).

**pos.csv** (đơn mua): `po_no` · `sku` · `qty` số đặt · `eta` ngày dự kiến về · `status` (`pending` | `received` | `rejected`) · `recv` số thùng đạt · `dmg` số thùng hỏng · `plan_status` bước kế hoạch nhập (`draft` → `validated` → `scheduled` → `ready_area` → `arrived` → `received`). Các cột ASN, Dock, thẻ cổng (`asn_no`, `asn_exp`, `dock`, `slot_time`, `gate_pass`...) bỏ trống được.

**sos.csv** (đơn bán): `id` · `so_no` · `customer` khách · `sku` · `qty` · `due` hạn giao · `status` · `plate` xe chở · `on_time` 1 = giao đúng hạn, 0 = trễ · `channel`, `min_shelf_pct`, `route_zone` lấy theo khách trong `customers.csv`. Chuyến xe (`trip_id`), đợt kiểm kê và nhật ký là dữ liệu vận hành, không nằm trong CSV.

**picks.csv** (hàng đã soạn cho đơn, lô nào bao nhiêu): `so_id` · `batch_id` · `qty` · `released` 1 = đã trả lại lô (hủy đơn hoặc soạn lại).

**txs.csv** (sổ giao dịch kho): `ts` thời điểm · `kind` · `sku` · `batch_no` · `qty` số dương = nhập, số âm = xuất · `note` · `batch_id` · `who` người làm (trống = hệ thống).

### Giá trị hợp lệ

| Cột | Giá trị |
|---|---|
| `storage` | `dry` kho khô · `chilled` kho mát · `frozen` kho đông · `cosmetics` hóa mỹ phẩm |
| `role` | `admin` · `inbound` nhập kho · `storage` lưu kho · `picking` soạn hàng · `shipping` xuất kho |
| `pos.status` | `pending` chờ nhận · `received` đã nhận · `rejected` từ chối cả chuyến tại Dock |
| `channel` | `sieuthi` siêu thị · `daily` đại lý / nhà hàng · `taphoa` tạp hóa |
| `batches.q_status` | `ok` đạt · `hold` tạm giữ · `quarantine` cách ly QC (2 loại sau không được soạn FEFO) |
| `sos.status` | `new` mới · `picked` đã soạn · `shipping` đang giao · `delivered` đã giao · `cancelled` đã hủy |
| `txs.kind` | `IN` nhập · `OUT` xuất · `ADJ` điều chỉnh |

`reserved` của 1 lô phải bằng tổng `picks.qty` (với `released` = 0) của các đơn đang `picked`. Sai chỗ này thì lệnh nạp báo lỗi.

## Bộ mẫu hiện tại có gì

Vận hành cả năm 2025 (01/01 → 31/12) của 10 SKU FMCG trong 4 khu (DRY, CHL, FRZ, COS), từ `StockOps_Data_2025.xlsx`.
`ngay_goc.txt` = 2025-12-31, nên khi nạp ngày 31/12/2025 thành hôm nay và cả năm dời về 365 ngày vừa qua.

- **Danh mục:** 10 SKU, 12 khách hàng (siêu thị / đại lý / tạp hóa), 6 xe (3 xe khô, 3 xe lạnh), 9 tài khoản.
- **Lô:** 453 lô (13 lô tồn đầu kỳ + 440 lô từ PO). Cuối kỳ còn 16 lô có hàng, tổng 3.935 thùng; mọi SKU đang trên tồn an toàn.
- **PO:** 446 PO đã xử lý: 406 nhận đủ, 34 nhận một phần (`dmg` = số thùng trả NCC), 6 từ chối cả chuyến tại Dock (`rejected`, có `reject_reason`).
- **Đơn bán:** 3.336 SO: 3.328 đã giao (140 trễ SLA, `on_time` = 0, lý do ở `audit_note`), 8 đã hủy vì không đủ tồn đạt chuẩn HSD kênh. Phân bổ lô FEFO của từng đơn nằm ở `picks.csv`.
- **Sổ giao dịch:** nhập đầu kỳ, nhập PO, xuất SO, 16 lần hủy hết hạn và các lần điều chỉnh kiểm kê định kỳ (`ADJ`), cộng ra đúng tồn từng lô.
- **Chưa nạp vào app:** chuyến xe (sheet 06), biên bản RTV / kiểm kê (sheet 07, chỉ lấy phần điều chỉnh tồn vào sổ), nhiệt độ hằng ngày (sheet 08, chỉ lấy ngày cuối). Các bảng đó là dữ liệu vận hành, chưa có file CSV.
- Không có đơn mới / PO đang chờ: muốn demo luồng soạn, xuất, nhận hàng thì tạo đơn hoặc PO mới trên web.
