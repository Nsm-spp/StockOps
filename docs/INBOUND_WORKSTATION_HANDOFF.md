# Inbound Workstation Handoff

Ngày cập nhật: 2026-11-29

## Trạng thái triển khai

Inbound đã có workstation desktop-first gồm ba vùng cố định: Order Queue, Order Workspace và Kvis Assistant. UI dùng static ES modules hiện có; không tạo SPA/build step mới.

Các bước nghiệp vụ cũ vẫn là nguồn sự thật và được giữ nguyên: PO/ASN Validation, Dock & Time-slot Allocation, Receiving Preparation & QC, Receiving & FEFO. Các endpoint `/api/pos/<id>/...` hiện hữu tiếp tục thực hiện validation và transaction nghiệp vụ.

## Kiến trúc thực tế sau thay đổi

- Frontend: `static/js/features/inbound.js` render workstation, chọn PO không reload toàn trang, lưu draft debounce và hiển thị Saving/Saved/Error.
- Backend: `wms/inbound_workstation.py` là service state engine; `wms/features/inbound.py` expose API và giữ business rules CV1–CV4.
- Database: SQLite WAL + migration tự viết, bổ sung migration 016.
- Kvis: `POST /api/ai/assistant` nhận thêm `po_id`; backend lấy context PO từ DB rồi truyền vào inbound agent. Kvis chỉ đọc/đề xuất, không được ghi PO.
- Kvis UI có hai mode: compact trong cột phải và expanded conversation tự mở rộng cột Kvis theo viewport. History trình duyệt được key theo PO ID, không dùng chung giữa các PO.

## Work Session implementation

`inbound_work_sessions` lưu một session theo `(po_id, user_id)` với `ACTIVE`, `PAUSED`, `COMPLETED`, `current_task_id`, `draft_json`, `version`, timestamps.

`inbound_work_tasks` lưu bốn task `cv1`–`cv4` với `PENDING`, `IN_PROGRESS`, `BLOCKED`, `COMPLETED` và validation evidence.

Switch PO chạy trong một transaction: optimistic version check cho session nguồn, lưu draft/current task, pause session nguồn, pause active sessions cùng user, rồi activate hoặc resume session đích. Draft stale trả HTTP 409; không chuyển đơn âm thầm khi lưu thất bại.

PO `plan_status` vẫn là nguồn sự thật business. Task status được đồng bộ khi workspace được tải; PO `received`/`rejected` kết thúc Work Session.

## API thêm/thay đổi

- `GET /api/inbound/workstation/queue`
- `GET /api/inbound/workstation/orders/<po_id>`
- `POST /api/inbound/workstation/sessions/switch` — create/activate/resume target, pause source, save draft.
- `POST /api/inbound/workstation/sessions/<session_id>/draft` — autosave với `expected_version`.
- `POST /api/inbound/workstation/sessions/<session_id>/pause`
- `POST /api/inbound/workstation/sessions/<session_id>/resume`
- `POST /api/inbound/workstation/sessions/<session_id>/tasks/<task_id>/validate`
- `POST /api/inbound/workstation/sessions/<session_id>/tasks/<task_id>/complete`
- `POST /api/ai/assistant` hỗ trợ `po_id` để chat theo context PO.

Không tạo endpoint trùng với các endpoint PO/ASN/Dock/Receiving hiện hữu.

## Database/schema changes

Thêm `wms/migrations/016_inbound_workstation.sql` với hai bảng mới và index. Không sửa/xóa bảng `pos`, không thay đổi business columns, không xóa dữ liệu hay logic cũ.

## Files đã tạo/chỉnh sửa

Đã tạo:

- `wms/migrations/016_inbound_workstation.sql`
- `wms/inbound_workstation.py`
- `tests/test_inbound_workstation.py`
- `tests/test_kvis_inbound.py`
- `docs/INBOUND_WORKSTATION_HANDOFF.md`

Đã chỉnh sửa:

- `wms/features/inbound.py`
- `wms/roles.py`
- `static/js/features/inbound.js`
- `static/css/components.css`

## Đã hoàn thành và kiểm thử

- Queue hiển thị PO, supplier, priority, progress, ASN/Dock readiness, warning và session status.
- Workspace hiển thị PO/SKU/quantity/ETA, bốn task, active task, draft, evidence và action CV1–CV4.
- Kvis nhận context PO hiện tại; không yêu cầu nhập lại PO ID.
- Kvis integration test xác nhận PO context được backend truy vấn, context không tồn tại bị từ chối, và tool catalog không có capability ghi PO/ASN/Receiving.
- Các chức năng PO cũ đã được gắn lại vào workstation: nhập PO bằng camera/OCR, tạo PO thủ công, in phiếu/tem, in RTV và xuất CSV thông tin PO ở cuối workflow. Excel parser/API cũ vẫn được giữ trong code nhưng không còn là action toolbar.
- Toolbar hiện dùng Camera Scan làm luồng nhập PO chính và giữ Tạo PO thủ công. Camera Scan cũng có action ngữ cảnh trong Active Task `Receiving & FEFO` khi user có quyền Vision và PO đang ở trạng thái có thể nhận.
- `Quét SKU (CV)` không còn là một mục menu độc lập; đã chuyển cạnh `Thêm SKU` trong Danh mục SKU. CV prefill SKU/tên/barcode vào form thêm SKU và người dùng xác nhận trước khi backend tạo bản ghi.
- Kvis compact hiển thị PO context, Active Task, PO status, severity, kết luận ngắn và nút Expand Conversation. Expanded hiển thị message bubbles User/Kvis, Markdown, bảng, evidence context, scroll độc lập và composer cố định.
- Khi chuyển PO, Kvis history được đọc từ key riêng của PO; khi chưa có history thì hiển thị hội thoại mới, không trộn dữ liệu PO khác.
- Auto-save draft có optimistic concurrency và lỗi rõ ràng.
- Switch/resume test đã xác nhận pause/resume và draft không mất.
- Validation fail trả 409 khi complete task.

Commands đã chạy:

```text
python -m compileall -q wms app.py
python -m unittest tests.test_migrate tests.test_inbound_intelligence tests.test_inbound_agent
python -m unittest tests.test_inbound_workstation -v
python -m unittest tests.test_kvis_inbound -v
python -m unittest discover -s tests -p "test*.py"
```

Kết quả:

- Compile: OK.
- Targeted existing tests: 18/18 OK.
- Workstation tests: 2/2 OK.
- Kvis Inbound tests: 4/4 OK.
- Regression smoke sau khi khôi phục action PO: 13/13 Kvis + Workstation/Agent tests OK.
- Toolbar/Kvis UX regression: 15/15 tests OK.
- Full suite: 247 tests; các test Inbound/workstation pass. Có 5 lỗi cũ trong `database.py` do `print()` tiếng Việt không encode được ở Windows cp1252 console; cần chạy với `PYTHONIOENCODING=utf-8` hoặc sửa riêng lớp CLI này.

## Chưa hoàn thành / known issues

- Chưa có browser E2E runner trong repository; kiểm thử UI hiện dùng code review + API smoke tests. Checklist manual cần chạy trên browser local.
- Kvis history hiện lưu ở `localStorage` theo PO trên từng browser, chưa đồng bộ giữa nhiều thiết bị/browser và chưa lưu server-side.
- Camera Scan hiện được gắn vào Receiving; chưa tự động ghi kết quả OCR vào receiving form vì service hiện tại trả callback để mở form PO/nhập tay.
- Các thao tác “Save ASN”, “Schedule”, “Area ready”, “Receive” vẫn mở modal/action cũ; chúng đã được đặt trong workspace nhưng chưa được tái viết thành một form duy nhất.
- `Task.complete` chỉ hoàn tất task state khi business state đã đạt; nó không thay thế action nghiệp vụ cũ.
- Chưa có unique partial index cho một ACTIVE session; service vẫn pause tất cả active session của user trong cùng transaction trước khi activate target.

## Hướng dẫn chạy local

```text
python app.py
```

Mở `http://127.0.0.1:5000`, đăng nhập role `inbound` hoặc `admin`, chọn menu Nhập hàng. Chọn PO trong Order Queue, nhập ghi chú để kiểm tra autosave, chuyển sang PO khác rồi quay lại. Dùng `Validate task` để kiểm tra blocker; Kvis nằm ở panel phải và tự nhận context PO đang mở.

## Quyết định kiến trúc cần giữ nguyên

1. Không đưa business rules vào JavaScript.
2. Không để Kvis/LLM cập nhật database trực tiếp.
3. Không bỏ qua hoặc chạy lại bước đã hoàn tất theo `pos.plan_status`.
4. Mọi switch session có ghi dữ liệu phải transactional và kiểm tra `version`.
5. Không xóa hay đổi semantics các endpoint Inbound cũ nếu chưa có migration/compatibility plan.

## Cập nhật CV1 → CV2 (2026-11-29)

- Đã sửa `_ensure_tasks` để đồng bộ `current_task_id` theo `pos.plan_status`; trạng thái PO vẫn là nguồn quyết định task hiện tại.
- Workstation tải lại workspace PO từ backend mỗi lần render để phản ánh ngay action nghiệp vụ vừa hoàn tất.
- Sau khi xác nhận PO/ASN thành công, có toast và callout xác nhận CV1 hoàn tất, CV2 Dock & Time-slot đang active.
- Kiểm thử: `python -m unittest tests.test_inbound_workstation -v` — 6/6 đạt, gồm kiểm tra CV1 validate → session CV2 và phản hồi UI.
- `git diff --check` trên các file thay đổi — đạt.
