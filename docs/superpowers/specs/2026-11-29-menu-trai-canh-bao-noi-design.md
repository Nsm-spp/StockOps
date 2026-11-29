# Menu dọc bên trái và cảnh báo nổi

Mẫu tham khảo: trang cổng thông tin sinh viên chủ dự án gửi (chỉ lấy bố cục: cột menu xanh đậm bên trái, tiêu đề nhóm vàng cam, thông báo nổi ở trên). Mockup đã duyệt ngày 2026-11-29.

## Vì sao
Admin và người lưu kho phải biết ngay khi có sự cố (nhất là nhiệt độ kho mát/đông vượt ngưỡng), dù đang mở trang nào. Hiện cảnh báo chỉ nằm ở trang Tổng quan. Sự cố đã xử lý xong thì cảnh báo phải tự biến mất.

## Mục tiêu
- Menu chuyển từ dải ngang sang cột dọc bên trái, chia nhóm có tiêu đề.
- Cảnh báo mức cao **nổi lên 8 giây** (có thanh đếm lùi, bấm × để đóng sớm), sau đó nằm trong mục "Cảnh báo đang mở" của thanh bên trái.
- Lỗi hết (vd nhiệt độ về lại ngưỡng) thì cảnh báo tự biến mất khỏi thanh bên ở lần kiểm tra kế tiếp.
- Chỉ **admin** và **lưu kho** thấy chuông, mục cảnh báo và thông báo nổi. Chặn ở máy chủ, không chỉ ẩn trên giao diện.

## Không làm
- Không lưu cảnh báo vào database, không có trạng thái "đã xem" phía máy chủ. Cảnh báo vẫn tính trực tiếp bằng `core.get_alerts()`.
- Không đổi trang Tổng quan (vẫn hiện cảnh báo cho mọi role như cũ).
- Không làm âm thanh, email, thông báo của hệ điều hành.

## Các cách đã cân nhắc
1. **JS thuần trong `static/`, trình duyệt hỏi `/api/alerts` mỗi 5 giây (đã chọn).** Đúng quy tắc dự án (polling 3–5 giây, không viết lại trang sang `web/`), không thêm thư viện.
2. Server-Sent Events. Nhanh hơn vài giây nhưng kiến trúc chỉ cho thêm khi cần < 2 giây hoặc > 10 tab; chưa tới.
3. Bảng `alerts` trong database có cột đã xem. Cần migration và luật đóng/mở cảnh báo; chưa có nhu cầu.

## Thiết kế
**Backend**
- `core.get_alerts()` thêm trường `key` cố định cho mỗi cảnh báo: `temp:<khu>`, `cap:<khu>`, `expiry:<số lô>`, `stock:<sku>`. Số trong câu chữ thay đổi (9.1°C → 9.3°C) nhưng `key` giữ nguyên, để giao diện không nổi lại cùng 1 sự cố.
- `wms/features/alerts.py`: `GET /api/alerts` trả `{alerts: [...]}`.
- `wms/roles.py`: quyền mới `alert.view` cho `admin`, `storage`.

**Giao diện**
- `index.html`: `<aside id="side">` (logo, nút tài khoản, mục cảnh báo, menu) + `<header class="top">` (nút ☰ trên điện thoại, tên trang đang mở, chuông có số đếm) + `<main>`.
- Nhóm menu khai trong `app.js`: Tổng quan (Tổng quan, Phân tích), Nhập và lưu kho (Danh mục SKU, Nhập hàng, Sơ đồ kho, Tồn kho), Xuất kho (Soạn hàng, Xuất kho). "Trang chính" đứng đầu, ngoài nhóm. Trang mới chưa gán nhóm thì vào nhóm "Khác".
- `static/js/alerts.js` (giống `chat.js`: phần khung, không phải trang): hỏi `/api/alerts` mỗi 5 giây khi tab đang mở; vẽ tối đa 4 cảnh báo nặng nhất trong thanh bên, nút "Xem tất cả N cảnh báo" mở ngăn chi tiết bên phải; cập nhật số trên chuông (bấm chuông cũng mở ngăn đó).
- Thông báo nổi: chỉ cảnh báo `level = high`. Mỗi `key` nổi 1 lần trong phiên (nhớ trong `sessionStorage`); `key` biến mất rồi quay lại thì nổi lại. Tối đa 3 thông báo nổi cùng lúc, xếp ở giữa phía trên. Hết 8 giây hoặc bấm × thì thông báo trượt đi và dòng tương ứng trong thanh bên sáng lên 1,5 giây.
- Màu: thêm biến `--side*` vào `theme.css` (nền xanh đậm `#123a7a`, chữ sáng, tiêu đề nhóm và mục đang mở màu vàng cam `#f5b94a`). Không tạo bảng màu thứ hai.
- Màn hình ≤ 900px: thanh bên ẩn, nút ☰ mở/đóng; bấm 1 mục menu thì tự đóng.
- Chưa đăng nhập: không có thanh bên, trang đăng nhập ở giữa như cũ.

## Để người làm tự quyết
- Cỡ chữ, khoảng cách, hiệu ứng trượt; icon chuông và ☰ vẽ thêm theo kiểu icon có sẵn trong `static/icons/`.

## Kiểm thử
- `tests/test_alerts.py`: admin, lưu kho gọi được; 3 role còn lại bị 403; chưa đăng nhập 401; `key` đúng dạng; khu kho mát vượt ngưỡng thì có `temp:CHL`, sửa nhiệt độ về ngưỡng thì mất.
- `tests/test_roles.py`, `tests/test_rules.py` và toàn bộ test cũ vẫn xanh.
- Xem tận mắt trên trình duyệt: admin, lưu kho, soạn hàng; màn hình rộng và điện thoại; trang Sơ đồ kho 3D vẫn vừa khung.
