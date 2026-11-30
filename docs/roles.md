# Vai trò và quyền

Nguồn gốc: `wms/roles.py`. Sửa quyền ở đó rồi chạy `python -m wms.roles` để lấy lại bảng dưới.
Việc chặn nằm ở `guard()` trong `wms/features/auth.py`: chưa đăng nhập trả 401, sai quyền trả 403.
API cho máy gửi dữ liệu (`KEYED`, vd `POST /api/ingest/sensor`) không dùng tài khoản: kiểm header `X-Ingest-Key` bằng `INGEST_KEY` trong `.env`; chưa đặt khóa thì API bị tắt (403).

## Tài khoản mẫu

Tên người là giả. Tài khoản mẫu không có mật khẩu sẵn; đặt bằng `python users.py passwd <tài khoản>`.

| Role | Mã role | Tài khoản |
|---|---|---|
| Quản trị | `admin` | `admin` |
| Nhập kho | `inbound` | `nhap01`, `nhap02` |
| Lưu kho | `storage` | `luu01`, `luu02` |
| Soạn hàng | `picking` | `soan01`, `soan02` |
| Xuất kho | `shipping` | `xuat01`, `xuat02` |

## Chức năng đã có trong phần mềm

| Chức năng | Quản trị | Nhập kho | Lưu kho | Soạn hàng | Xuất kho |
|---|:---:|:---:|:---:|:---:|:---:|
| Xem Tổng quan toàn kho: chỉ số, cảnh báo (chỉ Quản lý kho) | ✓ |  |  |  |  |
| Xem nhiệt độ sống ở thanh bên (1 giây/lần, ADR-024) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Nhận cảnh báo nổi, xem cảnh báo ở thanh bên | ✓ |  | ✓ |  |  |
| Hỏi trợ lý Kvis | ✓ | ✓ | ✓ | ✓ | ✓ |
| Chat nội bộ và xem nhật ký thao tác liên phòng ban | ✓ | ✓ | ✓ | ✓ | ✓ |
| Xem danh mục SKU | ✓ | ✓ | ✓ | ✓ | ✓ |
| Thêm, xóa SKU | ✓ |  |  |  |  |
| Xem đơn mua (PO), kế hoạch nhập, hồ sơ đối chiếu lệch và biên bản từ chối tại Dock | ✓ | ✓ | ✓ |  |  |
| Tiếp nhận lịch đơn mua (PO) từ Bộ phận Mua hàng & tải file Excel/CSV PO | ✓ | ✓ |  |  |  |
| Lập kế hoạch ASN/Dock, cấp thẻ cổng, đối chiếu chuẩn PO, nhận hàng tại Dock và từ chối tại Dock | ✓ | ✓ |  |  |  |
| Tiếp nhận, bỏ qua và xác minh đề xuất Kvis Inbound | ✓ | ✓ |  |  |  |
| Xem sơ đồ kho 2D, 3D | ✓ | ✓ | ✓ | ✓ |  |
| Xem tồn kho, phân tích Slotting/ROP/SLOB, gợi ý vị trí và phiếu yêu cầu đặt hàng | ✓ | ✓ | ✓ | ✓ |  |
| Bố trí kệ, lập phiếu yêu cầu đặt hàng, điều chỉnh định mức/tồn, kiểm kê RCA, QC, xử lý SLOB và chốt lệch PO | ✓ |  | ✓ |  |  |
| Duyệt điều chỉnh tồn sau kiểm kê và duyệt Phiếu hủy hàng Mẫu 03-HH (Quản lý kho phê duyệt) | ✓ |  |  |  |  |
| Phê duyệt phiếu yêu cầu đặt hàng chuyển Bộ phận Mua hàng (Quản lý kho duyệt) | ✓ |  |  |  |  |
| Xuất file CSV tồn kho | ✓ |  | ✓ |  |  |
| Xem đơn bán, bảng soạn hàng/đóng gói, đội xe và điều phối xuất | ✓ |  |  | ✓ | ✓ |
| Tạo đơn bán (SO) và bóc tách file đơn hàng | ✓ |  |  |  | ✓ |
| Soạn hàng theo FEFO, Pick List (Single/Batch/Zone), quét tại kệ & báo sự cố | ✓ |  |  | ✓ |  |
| Bàn đóng gói Scan-to-Verify, trừ vật tư & in nhãn A6 | ✓ |  |  | ✓ |  |
| Hủy đơn bán chưa xuất kho | ✓ |  |  | ✓ |  |
| Đối chiếu 3 chiều, ghép chuyến LIFO, xếp Dock, quét QR và xuất kho | ✓ |  |  |  | ✓ |
| Xác nhận đã giao (e-POD) và xử lý cảnh báo giao vận | ✓ |  |  |  | ✓ |
| Lập và xem Phiếu trả hàng Mẫu 04-TH (Khách trả về kho / Kho xuất trả NCC) | ✓ | ✓ | ✓ |  | ✓ |
| Xem trang Phân tích | ✓ |  |  |  |  |
| Quét ảnh nhận diện SKU (CV) | ✓ | ✓ | ✓ | ✓ | ✓ |

## Có trong sơ đồ nhưng phần mềm chưa làm

| Role | Việc còn thiếu |
|---|---|
| Quản trị | Trang quản lý tài khoản (hiện đặt mật khẩu bằng `users.py`, khóa hoặc đổi role phải sửa database) |
