-- Quy trình vận hành 3 nhóm (PR #1): Nhập hàng (PO/ASN/Dock), Lưu kho (Slotting/Kiểm kê/Điều chuyển),
-- Xuất kho (kênh khách, đối chiếu 3 chiều, ghép chuyến LIFO, Staging/QR/ETA), cộng nhật ký thao tác và chat nội bộ.
-- Số gốc trên nhánh của PR là 004; đổi thành 011 vì main đã dùng 004..010.
-- Chỉ đổi cấu trúc bảng. Dữ liệu mẫu (cân nặng SKU, tải xe, danh mục khách) nằm ở data/*.csv.
-- Hạn dùng chuẩn và thể tích thùng dùng cột shelf, vol có sẵn từ 009_fmcg (không thêm shelf_days, vol_m3).

-- 1. Thuộc tính vật lý của SKU (xếp tải 2 tầng, ROP)
ALTER TABLE products ADD COLUMN weight_kg REAL NOT NULL DEFAULT 10.0 CHECK (weight_kg > 0);   -- kg / thùng
ALTER TABLE products ADD COLUMN fragile INTEGER NOT NULL DEFAULT 0 CHECK (fragile IN (0, 1));  -- 1 = dễ vỡ/móp, xếp tầng trên
ALTER TABLE products ADD COLUMN lead_days INTEGER NOT NULL DEFAULT 2 CHECK (lead_days > 0);   -- số ngày NCC giao kể từ khi đặt

-- 2. Trạng thái chất lượng, khóa kiểm kê/điều chuyển và giờ nhận của lô
ALTER TABLE batches ADD COLUMN q_status TEXT NOT NULL DEFAULT 'ok' CHECK (q_status IN ('ok', 'hold', 'quarantine'));
ALTER TABLE batches ADD COLUMN locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1));
ALTER TABLE batches ADD COLUMN received_at TEXT;

-- 3. Kế hoạch nhập kho (Inbound CV1-CV4): ASN, cờ ưu tiên, Dock/Time-slot, mặt bằng, thẻ cổng
ALTER TABLE pos ADD COLUMN plan_status TEXT NOT NULL DEFAULT 'draft';   -- draft, validated, scheduled, ready_area, arrived, received, rejected
ALTER TABLE pos ADD COLUMN asn_no TEXT;
ALTER TABLE pos ADD COLUMN asn_uom TEXT DEFAULT 'thùng';
ALTER TABLE pos ADD COLUMN asn_exp TEXT;
ALTER TABLE pos ADD COLUMN asn_batch TEXT;
ALTER TABLE pos ADD COLUMN priority TEXT NOT NULL DEFAULT 'standard' CHECK (priority IN ('standard', 'urgent'));
ALTER TABLE pos ADD COLUMN need_qc INTEGER NOT NULL DEFAULT 0 CHECK (need_qc IN (0, 1));
ALTER TABLE pos ADD COLUMN dock TEXT;
ALTER TABLE pos ADD COLUMN slot_time TEXT;
ALTER TABLE pos ADD COLUMN est_min INTEGER NOT NULL DEFAULT 45;
ALTER TABLE pos ADD COLUMN workers INTEGER NOT NULL DEFAULT 2;
ALTER TABLE pos ADD COLUMN forklift TEXT;
ALTER TABLE pos ADD COLUMN area_ready INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pos ADD COLUMN gate_pass TEXT;
ALTER TABLE pos ADD COLUMN plate TEXT;
ALTER TABLE pos ADD COLUMN driver TEXT;
ALTER TABLE pos ADD COLUMN pre_batch TEXT;

-- PO đã nhận từ trước (database đang chạy) thì bước kế hoạch cũng là đã nhận
UPDATE pos SET plan_status='received' WHERE status='received';

-- 4. Xuất hàng (Outbound CV1-CV5): kênh khách, % HSD tối thiểu, tuyến giao, đối chiếu 3 chiều, chuyến xe, staging, QR
ALTER TABLE sos ADD COLUMN channel TEXT NOT NULL DEFAULT 'taphoa' CHECK (channel IN ('sieuthi', 'daily', 'taphoa'));
ALTER TABLE sos ADD COLUMN min_shelf_pct INTEGER NOT NULL DEFAULT 40 CHECK (min_shelf_pct BETWEEN 0 AND 100);
ALTER TABLE sos ADD COLUMN route_zone TEXT NOT NULL DEFAULT 'Q1';
ALTER TABLE sos ADD COLUMN audit_status TEXT NOT NULL DEFAULT 'pending';   -- pending, approved, returned
ALTER TABLE sos ADD COLUMN audit_note TEXT;
ALTER TABLE sos ADD COLUMN trip_id INTEGER;
ALTER TABLE sos ADD COLUMN staged_at TEXT;
ALTER TABLE sos ADD COLUMN scanned_qty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sos ADD COLUMN epod_note TEXT;

-- 5. Tải trọng, thể tích và chi phí 1 chuyến của đội xe
ALTER TABLE vehicles ADD COLUMN cap_qty INTEGER NOT NULL DEFAULT 300 CHECK (cap_qty > 0);
ALTER TABLE vehicles ADD COLUMN cap_kg REAL NOT NULL DEFAULT 3500.0 CHECK (cap_kg > 0);
ALTER TABLE vehicles ADD COLUMN cap_m3 REAL NOT NULL DEFAULT 15.0 CHECK (cap_m3 > 0);
ALTER TABLE vehicles ADD COLUMN cost_trip INTEGER NOT NULL DEFAULT 1800000;

-- 6. Danh mục khách hàng và chuẩn % HSD tối thiểu theo kênh (dữ liệu mẫu: data/customers.csv)
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('sieuthi', 'daily', 'taphoa')),
  min_shelf_pct INTEGER NOT NULL CHECK (min_shelf_pct BETWEEN 0 AND 100),
  route_zone TEXT NOT NULL,
  unload_min INTEGER NOT NULL DEFAULT 15
);

-- 7. Chuyến xe ghép đơn, sơ đồ LIFO 2D, lịch cửa xuất và nhật ký nhiệt độ thùng xe
CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY,
  trip_no TEXT UNIQUE NOT NULL,
  plate TEXT REFERENCES vehicles(plate),
  route_zone TEXT NOT NULL,
  storage TEXT NOT NULL,
  dock TEXT,
  slot_start TEXT,
  slot_end TEXT,
  est_load_min INTEGER NOT NULL DEFAULT 40,
  status TEXT NOT NULL DEFAULT 'planned',   -- planned, scheduled, loading, in_transit, completed
  load_plan_json TEXT,
  fill_pct REAL NOT NULL DEFAULT 0,
  saved_vnd INTEGER NOT NULL DEFAULT 0,
  eta_text TEXT,
  sla_risk_pct INTEGER NOT NULL DEFAULT 0,
  temp_log_json TEXT,                       -- hiện là số mô phỏng, chưa nối cảm biến thật
  proof_note TEXT,
  created_at TEXT NOT NULL
);

-- 8. Đợt kiểm kê theo rủi ro (Lưu kho CV3)
CREATE TABLE IF NOT EXISTS cycle_counts (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER REFERENCES batches(id),
  zone TEXT NOT NULL,
  bin INTEGER NOT NULL,
  sku TEXT NOT NULL,
  batch_no TEXT NOT NULL,
  q_system INTEGER NOT NULL,
  q_physical INTEGER,
  variance INTEGER DEFAULT 0,
  val_diff INTEGER DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open',      -- open, recount, pending_approve, approved, rejected
  rca_hint TEXT,
  approval_level TEXT,
  note TEXT,
  created_by TEXT,
  approved_by TEXT,
  created_at TEXT NOT NULL
);

-- 9. Điều chuyển vị trí/khu xác nhận 2 đầu (Lưu kho CV4)
CREATE TABLE IF NOT EXISTS transfers (
  id INTEGER PRIMARY KEY,
  batch_id INTEGER REFERENCES batches(id),
  sku TEXT NOT NULL,
  batch_no TEXT NOT NULL,
  from_zone TEXT NOT NULL,
  from_bin INTEGER NOT NULL,
  to_zone TEXT NOT NULL,
  to_bin INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
  status TEXT NOT NULL DEFAULT 'in_transit',   -- in_transit, completed, cancelled
  note TEXT,
  created_by TEXT,
  confirmed_by TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

-- 10. Nhật ký thao tác liên phòng ban (Audit Trail của mọi role)
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  username TEXT NOT NULL,
  user_name TEXT NOT NULL,
  role TEXT NOT NULL,
  module TEXT NOT NULL,
  action TEXT NOT NULL,
  ref_no TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs(ts DESC);

-- 11. Chat nội bộ giữa các role (kênh: all, admin, inbound, storage, picking, shipping)
CREATE TABLE IF NOT EXISTS team_messages (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  sender_user TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  sender_role TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'all',
  ref_no TEXT,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_msg_ch ON team_messages(channel, id DESC);
