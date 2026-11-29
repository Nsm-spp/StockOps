-- Quy trình Nhóm 3: Picking & Packing (Soạn hàng và Đóng gói CV1–CV5).
-- Mở rộng trạng thái đơn bán (priority, cutoff_slot, pack_status, pick_list_id, tote_code, vật tư & vận đơn),
-- thêm bảng pick_lists, picking_issues, pack_materials.

-- 1. Mở rộng sos cho quy trình Picking & Packing
ALTER TABLE sos ADD COLUMN priority TEXT NOT NULL DEFAULT 'standard' CHECK (priority IN ('express', 'same_day', 'standard'));
ALTER TABLE sos ADD COLUMN cutoff_slot TEXT NOT NULL DEFAULT '16:00';
ALTER TABLE sos ADD COLUMN pack_status TEXT NOT NULL DEFAULT 'waiting_pick'
  CHECK (pack_status IN ('waiting_pick', 'picking', 'waiting_pack', 'packing', 'packed', 'issue'));
ALTER TABLE sos ADD COLUMN pick_list_id INTEGER;
ALTER TABLE sos ADD COLUMN tote_code TEXT;
ALTER TABLE sos ADD COLUMN pack_material TEXT;
ALTER TABLE sos ADD COLUMN pack_weight_kg REAL;
ALTER TABLE sos ADD COLUMN tracking_code TEXT;
ALTER TABLE sos ADD COLUMN pick_started_at TEXT;
ALTER TABLE sos ADD COLUMN packed_at TEXT;

-- Đồng bộ dữ liệu đang có trong DB
UPDATE sos SET pack_status='waiting_pack' WHERE status='picked';
UPDATE sos SET pack_status='packed' WHERE status IN ('shipping', 'delivered');

-- 2. Mở rộng picks để theo dõi số lượng đã quét lấy tại kệ & đã Scan-to-Verify tại bàn đóng gói
ALTER TABLE picks ADD COLUMN picked_qty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE picks ADD COLUMN verified_qty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE picks ADD COLUMN issue_reason TEXT;
UPDATE picks SET picked_qty=qty WHERE picked_qty=0;

-- 3. Lệnh lấy hàng (Pick List: Single / Batch / Zone)
CREATE TABLE IF NOT EXISTS pick_lists (
  id INTEGER PRIMARY KEY,
  pick_no TEXT UNIQUE NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('single', 'batch', 'zone')),
  assignee TEXT NOT NULL,
  zone_filter TEXT,
  status TEXT NOT NULL DEFAULT 'picking' CHECK (status IN ('picking', 'completed', 'issue')),
  created_by TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);

-- 4. Sự cố phát sinh tại kệ hoặc tại bàn đóng gói
CREATE TABLE IF NOT EXISTS picking_issues (
  id INTEGER PRIMARY KEY,
  pick_list_id INTEGER REFERENCES pick_lists(id),
  so_id INTEGER REFERENCES sos(id),
  batch_id INTEGER REFERENCES batches(id),
  zone TEXT,
  bin INTEGER,
  reason TEXT NOT NULL,
  expected_qty INTEGER NOT NULL DEFAULT 0,
  actual_qty INTEGER NOT NULL DEFAULT 0,
  reassigned_batch_id INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_by TEXT,
  created_at TEXT NOT NULL
);

-- 5. Danh mục & tồn kho vật tư đóng gói (dữ liệu mẫu: data/pack_materials.csv)
CREATE TABLE IF NOT EXISTS pack_materials (
  id INTEGER PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  dims TEXT NOT NULL,
  max_kg REAL NOT NULL DEFAULT 20.0,
  for_cold INTEGER NOT NULL DEFAULT 0 CHECK (for_cold IN (0, 1)),
  for_fragile INTEGER NOT NULL DEFAULT 0 CHECK (for_fragile IN (0, 1)),
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  min_stock INTEGER NOT NULL DEFAULT 10
);
