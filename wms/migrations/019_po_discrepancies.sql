-- Hồ sơ đối chiếu 2 bên tại khâu Nhận hàng (Chuẩn Phiếu Mua Hàng PO từ Bộ phận Mua hàng ↔ Thực tế NCC giao tại Dock).
-- Nếu khớp 100%: Nhóm 1 tiếp nhận hợp lệ ngay.
-- Nếu có bất kỳ chỉ tiêu nào không khớp: lưu hồ sơ cảnh báo lệch (DCL-...) để chuyển sang Nhóm 2 (Lưu kho) ra quyết định.
CREATE TABLE IF NOT EXISTS po_discrepancies (
  id INTEGER PRIMARY KEY,
  disc_no TEXT UNIQUE NOT NULL,
  po_id INTEGER NOT NULL REFERENCES pos(id),
  po_no TEXT NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id),
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  supplier TEXT,
  storage TEXT NOT NULL,
  unit_price INTEGER NOT NULL DEFAULT 0,
  po_qty INTEGER NOT NULL,
  actual_qty INTEGER NOT NULL DEFAULT 0,
  dmg_qty INTEGER NOT NULL DEFAULT 0,
  po_uom TEXT NOT NULL DEFAULT 'thùng',
  actual_uom TEXT NOT NULL DEFAULT 'thùng',
  sku_ok INTEGER NOT NULL DEFAULT 1 CHECK (sku_ok IN (0, 1)),
  po_exp TEXT,
  actual_exp TEXT NOT NULL,
  batch_no TEXT NOT NULL,
  measured_temp REAL,
  plate TEXT,
  driver TEXT,
  mismatches_json TEXT NOT NULL,
  inbound_note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'quarantined', 'rejected')),
  decision_note TEXT,
  reported_by TEXT NOT NULL,
  reported_name TEXT NOT NULL,
  decided_by TEXT,
  decided_name TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_po_disc_po ON po_discrepancies(po_id);
