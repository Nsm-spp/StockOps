# Menu dọc bên trái và cảnh báo nổi — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Menu chuyển sang cột dọc bên trái; admin và lưu kho nhận cảnh báo mức cao nổi 8 giây rồi theo dõi tiếp trong thanh bên, cảnh báo tự mất khi hết lỗi.

**Architecture:** `core.get_alerts()` thêm `key` cố định; blueprint mới `alerts` trả `GET /api/alerts` cho quyền `alert.view`. Giao diện JS thuần: `core.route()` vẽ menu theo nhóm vào `#side`, `static/js/alerts.js` hỏi API mỗi 5 giây và vẽ thanh bên, chuông, thông báo nổi.

**Tech Stack:** Flask, SQLite, HTML/CSS, JS ES modules (không thêm thư viện).

**Spec:** `docs/superpowers/specs/2026-11-29-menu-trai-canh-bao-noi-design.md`

## Global Constraints
- Thông báo nổi 8 giây; chỉ `level == "high"`; tối đa 3 cùng lúc; mỗi `key` nổi 1 lần mỗi phiên (`sessionStorage`), mất rồi quay lại thì nổi lại.
- Polling 5 giây, chỉ khi `document.visibilityState === "visible"`.
- Thanh bên hiện tối đa 4 cảnh báo, nút "Xem tất cả N cảnh báo".
- Quyền `alert.view` = `{"admin", "storage"}`; route `GET /api/alerts`.
- Màu thanh bên: `#123a7a` nền, `#f5b94a` tiêu đề nhóm và mục đang mở; khai trong `theme.css` dạng biến `--side*`.
- Màn hình ≤ 900px: thanh bên ẩn, nút ☰.
- Comment tiếng Việt, tên biến ngắn theo code cũ; mọi chữ do dữ liệu sinh ra đi qua `esc()`.

## Review Focus
- Tên SKU/lô có ký tự `<`, `&` → phải hiện đúng chữ, không chèn HTML (dùng `esc()` cho `msg`).
- Role không có `alert.view` (inbound, picking, shipping) → không gọi `/api/alerts` lần nào, không có 403 trong console.
- Máy chủ tắt giữa chừng → polling lỗi im lặng, không hiện toast lỗi mỗi 5 giây; máy chủ bật lại thì tự chạy tiếp.
- Nhiều cảnh báo high cùng lúc lúc mới đăng nhập (vd 6) → chỉ 3 nổi, phần còn lại vào thẳng thanh bên và không nổi bù sau đó.
- Trang Sơ đồ kho 3D (trang `wide`) → khung 3D vừa phần còn lại bên phải thanh bên, không tràn ngang.

---

### Task 1: API cảnh báo và quyền

**Files:**
- Modify: `wms/core.py` (`get_alerts`)
- Create: `wms/features/alerts.py`
- Modify: `wms/__init__.py` (import + `FEATURES`)
- Modify: `wms/roles.py` (`PERMS`)
- Modify: `docs/roles.md` (bảng sinh lại bằng `python -m wms.roles`)
- Test: `tests/test_alerts.py`

**Interfaces:**
- Produces: `GET /api/alerts` → `{"alerts": [{"key": str, "kind": "temp"|"cap"|"expiry"|"stock", "level": "high"|"med", "msg": str}, ...]}`, đã xếp high trước. `key`: `temp:<zone code>`, `cap:<zone code>`, `expiry:<batch_no>`, `stock:<sku>`.
- Produces: quyền `"alert.view"` trong `me.perms` cho admin, storage.

- [ ] **Step 1: Viết test hỏng** — `tests/test_alerts.py`, dựng giống `tests/test_auth.py` (DB tạm, `set_password` cho `WHO`, `login()`):
  - `test_role_duoc_xem`: admin, `luu01` → 200, `alerts` là list, mỗi phần tử có đủ `key/kind/level/msg`.
  - `test_role_bi_chan`: `nhap01`, `soan01`, `xuat01` → 403; client chưa đăng nhập → 401.
  - `test_key_dung_dang`: mọi `key` khớp `^(temp|cap):[A-Z0-9]+$|^expiry:\S+$|^stock:\S+$`; không có 2 phần tử trùng `(key)` trong cùng 1 kind.
  - `test_nhiet_do_tu_tat`: `UPDATE zones SET temp=9.5 WHERE code='CHL'` (trong `with con:` + `lock(con)`) → có `temp:CHL`; `UPDATE ... temp=4.5` → không còn `temp:CHL`.
- [ ] **Step 2: Chạy** `$env:PYTHONUTF8=1; E:/RANDOM/StockOps/.venv/Scripts/python.exe -m unittest tests.test_alerts -v` → FAIL (404/403).
- [ ] **Step 3: Code** — thêm `"key"` vào từng `out.append` trong `core.get_alerts` (giữ nguyên `kind/level/msg`); `wms/features/alerts.py` có `bp = Blueprint("alerts", __name__)` và `api_alerts()` mở `db()`, trả `jsonify(alerts=get_alerts(con))`, đóng kết nối như các blueprint khác; đăng ký vào `FEATURES`; `PERMS["alert.view"] = ("Nhận cảnh báo nổi, danh sách cảnh báo", {"admin", "storage"}, {"GET /api/alerts"})`; sinh lại bảng trong `docs/roles.md`.
- [ ] **Step 4: Chạy** `tests.test_alerts tests.test_roles tests.test_rules tests.test_core -v` → tất cả PASS.
- [ ] **Step 5: Commit** `feat: API canh bao cho admin va luu kho, key co dinh moi canh bao`

### Task 2: Khung trang: menu dọc bên trái + thanh trên

**Files:**
- Modify: `static/index.html` (khung `#side`, `header.top`, `main`)
- Modify: `static/css/theme.css` (biến `--side`, `--side-2`, `--side-text`, `--side-muted`, `--side-accent`)
- Modify: `static/css/base.css` (bố cục 2 cột, thanh bên, thanh trên, ≤ 900px, ≤ 480px)
- Modify: `static/js/core.js` (`startRouter(pages, homeFn, groups)`, `route()` vẽ menu nhóm + tên trang ở thanh trên, đóng menu điện thoại khi đổi trang)
- Modify: `static/js/app.js` (khai `GROUPS`, `body.in` khi đã đăng nhập)
- Modify: `static/js/features/auth.js` (`userBox` vẽ trong thanh bên)
- Create: `static/icons/bell.svg`, `static/icons/menu.svg` (viewBox 48, stroke 4, cùng kiểu icon cũ)

**Interfaces:**
- Consumes: không.
- Produces: phần tử `#sideAlerts` (trống, nằm giữa khối tài khoản và menu) và `#bell` (nút ẩn sẵn, có `<b>` đếm) cho Task 3. `GROUPS = [[tên nhóm, [page,...]], ...]`; trang không nằm trong nhóm nào thì vào nhóm "Khác".

- [ ] **Step 1: Code** theo spec: chưa đăng nhập thì không có `body.in` → thanh bên ẩn, trang đăng nhập như cũ. `route()` giữ nguyên logic tải trang, chỉ đổi phần vẽ `nav` thành các khối `<div class="gh">tên nhóm</div>` + link; mục đang mở `class="on" aria-current="page"`. Nút ☰ (`#menuBtn`) bật/tắt `body.menu`; bấm ra ngoài thanh bên hoặc đổi trang thì tắt.
- [ ] **Step 2: Kiểm tra** `$env:PYTHONUTF8=1; E:/RANDOM/StockOps/.venv/Scripts/python.exe -m unittest discover tests` → OK (không test nào đọc HTML khung).
- [ ] **Step 3: Xem trên trình duyệt** (server worktree cổng 5002): đăng nhập admin → thanh bên đủ 3 nhóm, mục đang mở vàng cam; mở Sơ đồ kho 3D → khung vừa, không có thanh cuộn ngang; khung 375px → thanh bên ẩn, ☰ mở được, bấm 1 mục thì tự đóng; ngăn chi tiết và nút chat vẫn đúng chỗ.
- [ ] **Step 4: Commit** `feat: menu doc ben trai chia nhom, thanh tren co ten trang`

### Task 3: Cảnh báo trong thanh bên, chuông, thông báo nổi

**Files:**
- Create: `static/js/alerts.js` (`export function mountAlerts()`)
- Modify: `static/js/app.js` (`if (can("alert.view")) mountAlerts();`)
- Modify: `static/css/components.css` (`.side-al`, `.pop` thông báo nổi, thanh đếm lùi, hiệu ứng trượt, `.al.new` sáng 1,5 giây)
- Modify: `docs/architecture.md` (dòng Changelog 2026-11-29)

**Interfaces:**
- Consumes: `GET /api/alerts` (Task 1), `#sideAlerts`, `#bell` (Task 2), `api`, `esc`, `icon`, `openDrawer` từ `core.js`.
- Produces: không.

- [ ] **Step 1: Code** `mountAlerts()`: gọi ngay 1 lần rồi `setInterval` 5000 ms, bỏ qua khi tab ẩn và gọi lại khi `visibilitychange` sang hiện; lỗi mạng thì bỏ qua im lặng. Mỗi lần có dữ liệu: vẽ tối đa 4 dòng vào `#sideAlerts` (ẩn cả mục khi 0 cảnh báo), nút "Xem tất cả N cảnh báo" và `#bell` mở `openDrawer("Cảnh báo đang mở", ...)` liệt kê hết; số trên chuông = N (ẩn khi 0). Thông báo nổi: `key` high chưa có trong `sessionStorage["shown"]` → thêm vào và nổi nếu đang có < 3 thông báo; `key` không còn trong danh sách thì xóa khỏi `shown`. Hết 8 giây hoặc bấm × → trượt đi, dòng cùng `key` trong thanh bên thêm `.new` 1,5 giây.
- [ ] **Step 2: Kiểm tra** `unittest discover tests` → OK.
- [ ] **Step 3: Xem trên trình duyệt** (cổng 5002, DB của worktree): đăng nhập admin lần đầu → tối đa 3 thông báo nổi, 8 giây sau trượt vào thanh bên; tải lại trang → không nổi lại. Đặt CHL về 4.5°C (lệnh Python ngắn trên DB worktree, có `lock(con)`) → trong ≤ 5 giây dòng nhiệt độ biến mất, số chuông giảm; đặt lại 9.5°C → nổi lại. Đăng nhập `soan01` → không có mục cảnh báo, không có chuông, tab Network không có `/api/alerts`. Tắt server 10 giây rồi bật lại → không có toast lỗi, cảnh báo tự cập nhật lại.
- [ ] **Step 4: Commit** `feat: canh bao noi 8 giay roi vao thanh ben, tu tat khi het loi`
