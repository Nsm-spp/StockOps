# Báo cáo gộp 2 pull request (29/11/2026)

Nhánh tích hợp: `tich-hop-pr` (worktree `.worktrees/tich-hop-pr`), tách từ `main` 0d529b8, sau đó kéo thêm `main` f1afa97 (vision, dự báo sớm) vào.
Chưa gộp vào `main`, chưa push, chưa đóng/merge PR nào trên GitHub.

| PR | Nhánh | Tác giả | Kết quả |
|---|---|---|---|
| #2 Kvis A1: agent tự gọi tool đọc dữ liệu | `kvis-a1` (fb9020d) | nguyenkhoiai116 | Gộp gần như nguyên bản; chỉ giải xung đột tài liệu |
| #1 Quy trình Inbound / Storage / Outbound / Upload Excel / Chat nội bộ | `Nsm-spp:feat/ops-workflows` (ffd1b91) | Nsm-spp | Gộp có sửa nhiều: PR viết trên `main` cũ hơn 26 commit |

## 1. PR #2: kvis-a1

**Nội dung PR:** Kvis tự gọi 8 tool chỉ đọc (lọc theo quyền role), vòng lặp agent tối đa 5 bước, migration `010_ai.sql`, bộ chấm 20 câu.

**Đã sửa khi gộp:**
- Xung đột ở `.gitignore`, `README.md`, `docs/architecture.md`, spec Kvis: giữ cả 2 phía.
- **ADR-017 của Kvis đổi thành ADR-022.** Lý do: main đã dùng 017–020 (deploy, tunnel, bản chạy thật, ingest), nhánh `du-bao-som` đã giữ 021.
- Thêm test `test_so_migration_lien_mach` (`tests/test_migrate.py`), một việc PR còn để ngỏ: số migration phải liền mạch 001..N.
- Ghi chú cũ về khóa ngoại `chat_logs.user_id`: không có lỗi. Lý do: `database.py reset` xóa hẳn file `wms.db` trước khi nạp CSV.

**Còn để sau:** 15/20 câu chấm Kvis chưa chạy (`python scripts/eval_agent.py --resume`).

## 2. PR #1: quy trình vận hành (Nsm-spp)

**Nội dung PR:**
- Nhập hàng CV1–CV4: ASN, cờ ưu tiên, lịch Dock, mặt bằng, thẻ cổng, từ chối tại Dock.
- Lưu kho CV1–CV5: gợi ý vị trí kệ, ROP/EOQ, kiểm kê theo rủi ro, điều chuyển 2 đầu, SLOB.
- Xuất kho CV1–CV5: kênh khách và % hạn dùng, đối chiếu 3 chiều, ghép chuyến LIFO, lịch Dock, quét mã, ETA.
- Đọc file Excel PO/SO, chat nội bộ, nhật ký thao tác.

### Lỗi phát hiện và đã sửa

| # | Mức | Lỗi trong PR | Đã sửa |
|---|---|---|---|
| 1 | Nặng | Migration đánh số `004`, `005`, trùng với `004_unique_order_no`, `005_picks_released` đã có: database đang chạy sẽ **không bao giờ** chạy 2 file này | Đổi thành `011_ops_workflows.sql`, `012_dock_reject.sql` |
| 2 | Nặng | Ghi dữ liệu mẫu cứng trong `seed.py` và migration (UPDATE theo SKU-001..010, INSERT khách hàng). Bộ mẫu hiện tại là 35 SKU FMCG, nên SKU-001 giờ là sữa tươi, không còn là mì gói | Bỏ hết; dữ liệu mẫu chuyển ra `data/customers.csv` (mới) và cột mới trong `sos.csv`, `pos.csv`, `vehicles.csv` |
| 3 | Nặng | Thêm cột `shelf_days`, `vol_m3`, trùng với `shelf`, `vol` mà `009_fmcg` đã có | Không thêm 2 cột này; code đọc `COALESCE(shelf, 180) AS shelf_days`, `COALESCE(vol, 0.04) AS vol_m3` |
| 4 | Nặng | Viết lại tạo PO, tạo SO, nhận hàng, điều chỉnh tồn **bỏ `run()`/`lock()`**: 2 người bấm cùng lúc sinh trùng số PO/SO (lỗi main đã sửa ở ADR-015) | Giữ đường của main, mở rộng `core.create_po` (ASN, cờ), `core.create_so` (kênh, % HSD, chặn thiếu hàng), `core.do_receive` (nhiệt độ, cách ly QC, biên bản trả 1 phần) |
| 5 | Nặng | Hơn 10 khối `with con:` ghi không gọi `lock(con)` (vi phạm luật repo, `tests/test_rules.py` báo đỏ) | Mọi lệnh ghi mới chạy qua `core.run()` |
| 6 | Nặng | **Duyệt kiểm kê ghi đè tồn bằng số đếm.** Lô đã soạn trước khi khóa vẫn xuất được trong lúc đếm, nên tồn bị cộng ngược phần đã xuất | `core.approve_count` chỉ cộng/trừ phần lệch qua `do_adjust`. Có test: lô 50, xuất 10 trong lúc đếm, đếm lệch -3, kết quả đúng 37 (bản cũ ra 47) |
| 7 | Nặng | Trả đơn về Soạn hàng bằng cách **xóa dòng picks** và trừ `reserved` bằng `MAX(0, …)`, phá bất biến "reserved = tổng picks còn hiệu lực" | Dùng `core.release()` của main |
| 8 | Nặng | Đối chiếu 3 chiều đếm cả lần soạn đã trả (`released=1`): đơn bấm "Soạn lại" bị tính gấp đôi số lượng, không bao giờ duyệt được | Thêm `AND k.released=0` (cả ở lộ trình lấy hàng) |
| 9 | Nặng | **Lộ dữ liệu qua nhật ký:** mọi role đọc toàn bộ nhật ký thao tác (vd role Soạn hàng thấy chi tiết PO dù không có `po.view`), mọi role đọc mọi kênh chat kể cả kênh Quản lý | `roles.AUDIT_PERM` lọc nhật ký theo quyền (trang Phối hợp và Tổng quan); chat: role khác admin chỉ đọc kênh chung, kênh của mình, tin mình gửi |
| 10 | Nặng | Đọc file .xlsx không giới hạn dung lượng sau giải nén (zip bomb 3MB bung ra vài GB RAM); file XML hỏng làm máy chủ trả lỗi 500 | Giới hạn 20MB mỗi phần; mọi lỗi zip/XML báo 400. Có test zip bomb |
| 11 | Vừa | Đọc body bằng `request.get_json() or {}` và `int(...)`: body là mảng hoặc chữ thì lỗi 500 | Dùng `body()`, `as_int`, `text()` như main |
| 12 | Vừa | Dùng `date.today()`, `datetime.now()` (giờ máy chủ) thay cho giờ kho UTC+7 | Đổi sang `db.today()`, `db.now()` |
| 13 | Vừa | Điều chuyển sang khu khác không kiểm sức chứa khu đích; ghi sổ không kèm `batch_id` (sổ không đối soát được với tồn lô) | Thêm kiểm sức chứa; mọi dòng sổ có `bid` |
| 14 | Vừa | Ghép chuyến lỗi 500 khi không có xe đúng loại | Báo lỗi 400 dễ hiểu |
| 15 | Vừa | Kvis: PR quay về cách dán ảnh chụp số liệu vào prompt, xung đột với agent của PR #2 | Giữ agent + tool của PR #2; phần "trọng tâm theo role" của PR #1 chuyển vào lời dặn agent (`ROLE_FOCUS`) |
| 16 | Nhẹ | Bỏ mất các phần main đã có: nút Soạn lại/Hủy đơn, quyền `so.cancel`, cột "Người làm" ở lịch sử kho, `alert.view`, menu nhóm | Gộp lại đủ; trang Phối hợp vào nhóm menu mới "Phối hợp" |
| 17 | Nhẹ | OTIF ở trang Xuất kho tính khác công thức Tổng quan; danh sách xuất hiện cả đơn đã hủy | Dùng chung `get_kpis()`, bỏ đơn đã hủy |

### Cần anh/chị quyết định hoặc biết

- **Quyền rộng hơn trước (PR tự đổi):** Nhập kho và Lưu kho được tạo PO; Xuất kho được tạo đơn bán. Tôi giữ nguyên như PR; muốn thu lại thì sửa `wms/roles.py`.
- **Số liệu mô phỏng, chưa phải thật:**
  - Biểu đồ nhiệt độ thùng xe và nút "mô phỏng sự cố" sinh số giả.
  - "Mã QR" in trên chứng từ là hình vẽ từ mã đơn, máy quét QR thật không đọc được: bước "quét" thực chất là gõ mã đơn.
  - Chỉ số "Tỷ lệ xuất chuẩn xác" luôn là 100%.
- **Thiếu số liệu thật:** cân nặng, dễ vỡ, lead time của 35 SKU đang để mặc định (10 kg, 0, 2 ngày). Muốn xếp tải LIFO và ROP có nghĩa thì cần thêm 3 cột này vào `data/products.csv`.
- **Duyệt kiểm kê:** `approval_level` (Tổ trưởng / Quản lý / Giám đốc) chỉ là gợi ý. Ai có `inv.adjust` cũng duyệt được.

## 3. Kéo `main` mới vào nhánh (vision + dự báo sớm)

Trong lúc gộp PR, `main` có thêm 7 commit từ phiên khác: quét ảnh nhận diện SKU (vision) và dự báo sớm nhiệt độ (ADR-021). Tôi kéo `main` vào `tich-hop-pr` để nhánh gộp thẳng (fast-forward) được:
- `llm.chat()`: PR #2 cho hàm trả về dict có `tool_calls`, vision thì thêm tham số `model=` nhưng vẫn trả về tuple. Gộp thành 1 hàm `chat(msgs, tools=None, ..., model=None)` trả về dict; sửa `features/vision.py` và mock trong `tests/test_vision.py` theo.
- Model mặc định giữ `nemotron-3-nano-omni` (Kvis đã chấm). `VISION_MODEL` vẫn dùng cho ảnh.
- Trang Nhập hàng: PR #1 viết lại cả trang, vision thêm nút "Quét nhãn / Phiếu nhập (CV)" vào trang cũ. Đã ghép nút quét vào trang mới: nhận diện xong thì mở form nhận hàng (điền sẵn số lô, hạn dùng, số lượng) hoặc form tạo PO.
- Menu: trang Quét ảnh SKU nằm ở nhóm "Nhập và lưu kho", trang Phối hợp ở nhóm "Phối hợp". `docs/roles.md` tạo lại bảng quyền (21 quyền).

## 4. Kiểm tra

- Toàn bộ test: `PYTHONUTF8=1 python -m unittest discover tests`: **211/211 xanh** sau khi kéo `main` mới (197/197 trước khi kéo; nhánh `main` lúc bắt đầu có 186).
- Chạy thử giao diện ở cổng 5011 với database riêng của worktree, tài khoản admin: 9 trang và 12 tab con đều hiện, không có lỗi JS. Chưa bấm hết các nút của từng luồng.
- `tests/test_workflows.py` của PR (6 test, phụ thuộc dữ liệu mẫu cũ như PO-001, SO-011) được viết lại thành 10 test tự dựng dữ liệu, gồm test cho các lỗi 6, 7, 8, 9, 10, 11 ở trên.
- 3 test cũ của main sửa theo thay đổi của PR: `test_layout` (bảng xe có thêm cột), `test_tools` (câu mô tả quyền `po.view` đổi), `test_core` (Tổng quan chỉ hiện 1 gợi ý đặt hàng mỗi role, xếp SKU thiếu nặng nhất trước).
- Cú pháp mọi file JS (`node --check`) không lỗi.

## 6. Sửa trải nghiệm người dùng theo tài liệu nghiệp vụ (29/11, sau khi chủ dự án xem)

Đối chiếu với tài liệu `rule_doc/StockOps_QuyTrinh_QuyDinh_QA_5ViTri-v5.docx` và 3 tài liệu nhóm (Nhập hàng – Tài, Lưu kho – Minh, Xuất kho – Nam):

| # | Vấn đề | Đã làm |
|---|---|---|
| 1 | Xuất kho phải qua ghép chuyến, không có nút xuất nhanh | **Giữ nguyên** theo chủ dự án: xe tải/container không chạy cho 1 thùng, đúng tài liệu Xuất kho CV2+3 (ghép chuyến theo tuyến + nhiệt độ + tải trọng) |
| 2 | 2 công thức gợi ý đặt hàng cho 2 con số khác nhau | `core.reorder` dùng đúng công thức ROP/SS/Target của tài liệu Lưu kho CV2 (`storage_ai.demand_and_replenishment`); Tổng quan, Kvis, trang Tồn kho ra cùng 1 số. Nút "Đặt bổ sung" mở form xác nhận thay vì tạo PO ngay |
| 3 | Bỏ qua cột `abc`, `qc` của danh mục | QC: SKU có `qc = 1` thì PO tự bật "Cần QC", không tắt được, lô nhập **bắt buộc** vào khu cách ly (quy định Nhập hàng số 4; bỏ lựa chọn "Đạt QC — nhập kệ ngay"). ABC: xếp ô kệ dùng ABC theo tần suất lấy (tài liệu Lưu kho CV1), kiểm kê và ABC-XYZ dùng ABC giá trị của danh mục; ghi nhãn rõ trên giao diện |
| 4 | 3 nút tạo đơn bán | Còn 1 nút "+ Tạo đơn bán (nhập tay / Excel)" ở Xuất kho (tài liệu Xuất kho CV1A); trang Soạn hàng chỉ còn soạn / soạn lại / hủy |
| 5 | Gợi ý ô kệ không dùng khi nhận hàng | Form nhận hàng điền sẵn ô tốt nhất của Slotting kèm lý do, người nhận đổi được; backend kiểm ô đúng khu, còn trống, đủ sức chứa. Lấy cân nặng thật 35 SKU từ bản Smart Placement (phiên Antigravity, chưa commit) vào `products.csv`, đánh dấu hàng dễ vỡ |
| 6 | Tên tab khó hiểu (CV1…CV5, SLOB, COI…) | Đổi sang tiếng Việt: "1. Rà soát chứng từ", "Dự báo & đặt bổ sung", "Hàng chậm bán & sắp hết hạn", "2. Ghép chuyến & xếp xe"…; "Chat nội bộ" thành "Nhắn tin phòng ban" để không lẫn với Kvis |

**Smart Placement (nhánh `warehouse-smart-placement`)**: chưa commit, nằm ở worktree của Antigravity. Không gộp được nguyên vì trùng số migration `010`, thêm cột `weight` trùng `weight_kg`, ghi dữ liệu mẫu trong SQL. Phần có giá trị (cân nặng, ý tưởng tải trọng tầng kệ, lịch lễ tăng dự báo) nên làm lại trên nhánh này bằng migration `013` trở đi.

**Tài liệu còn khác với code (cần chủ dự án chốt):**
- Quy định Nhập hàng số 1: không nhận xe nếu chưa đăng ký Time-slot, nhưng tab 1 vẫn có nút "Nhận nhanh" bỏ qua lịch.
- Quy định Quản lý kho số 1: chỉ Quản lý được duyệt điều chỉnh sau kiểm kê và đơn đặt bổ sung. Hiện Lưu kho tự duyệt kiểm kê và tự tạo PO được (quyền `inv.adjust`, `po.create`).
- Q&A chung: chỉ Quản lý xem Tổng quan toàn kho; hiện mọi role xem được (`dash.view`).

## 7. Việc tiếp theo

1. Chạy thử giao diện ở dev (cổng 5001): `python database.py reset` trong worktree, đăng nhập từng role, đi hết 3 luồng.
2. Gộp `tich-hop-pr` vào `main` (fast-forward), push. Đóng 2 PR trên GitHub kèm link commit gộp, và báo Nsm-spp những chỗ đã sửa.
3. Deploy: `capnhat.bat` ở `E:\StockOps-live`. Migration 010, 011, 012 sẽ chạy lên `wms.db` thật (có sao lưu tự động). Database đang chạy không có `data/customers.csv` nên danh mục khách trống: nạp bằng tay hoặc khách mới tự lấy kênh "tạp hóa".

## 8. Cập nhật Claude — 29/11/2026

- Đọc `CLAUDE.md` và tuân thủ toàn bộ Agent Rules; không triển khai thay đổi nghiệp vụ khi các quy định còn cần chủ dự án chốt.
- Kiểm tra lại worktree `tich-hop-pr`: sạch trước khi xác minh; `git diff --check main...tich-hop-pr` không báo lỗi.
- Dùng Python tại `E:\RANDOM\StockOps\.venv\Scripts\python.exe` (venv không nằm trong worktree tích hợp) chạy `python -m unittest discover tests`: **212 tests, OK** (225.812 giây).
- Đã fast-forward `main` lên commit tích hợp `68ca1db` sau khi test xanh. Chưa push, chưa deploy và chưa thao tác PR từ xa.
- Còn việc cần theo dõi/chốt: chạy thử UI thủ công qua 3 luồng và từng vai trò; quyết định quy định Time-slot bắt buộc, quyền duyệt kiểm kê/đặt bổ sung, quyền xem Tổng quan; cân nhắc 15 câu đánh giá Kvis còn lại. Các điểm này chưa tự sửa vì thay đổi quyền/nghiệp vụ cần quyết định của chủ dự án.
- Không thay đổi code nghiệp vụ trong lần cập nhật này; chỉ cập nhật ghi chú bàn giao này để Claude nắm trạng thái.
