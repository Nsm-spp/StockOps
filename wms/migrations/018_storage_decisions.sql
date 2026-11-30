-- Mở rộng quyền ra quyết định của Nhóm 2 (Lưu trữ & Kiểm soát tồn kho: CV1–CV5):
-- 1. Lưu kết luận nguyên nhân thực tế (confirmed_rca) và quyết định xử lý của nhân viên kiểm kê trên cycle_counts.
-- 2. Lưu các quyết định xử lý hàng chậm bán / cận hạn / hết hạn (SLOB & Phiếu Hủy Hàng Mẫu 03 - HH).
ALTER TABLE cycle_counts ADD COLUMN confirmed_rca TEXT;
ALTER TABLE cycle_counts ADD COLUMN worker_decision TEXT;
ALTER TABLE cycle_counts ADD COLUMN counted_by TEXT;

CREATE TABLE IF NOT EXISTS slob_decisions (
  id INTEGER PRIMARY KEY,
  disp_no TEXT UNIQUE NOT NULL,
  action_type TEXT NOT NULL CHECK (action_type IN ('dispose', 'promo_push', 're_slot_front', 'adjust_policy')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'applied')),
  product_id INTEGER NOT NULL REFERENCES products(id),
  batch_id INTEGER REFERENCES batches(id),
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  pack INTEGER,
  unit TEXT NOT NULL DEFAULT 'thùng',
  batch_no TEXT,
  loc TEXT,
  qty INTEGER NOT NULL DEFAULT 0,
  unit_price INTEGER NOT NULL DEFAULT 0,
  discount_pct INTEGER NOT NULL DEFAULT 0,
  target_channel TEXT,
  cause_tags TEXT,
  method TEXT,
  reason TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_name TEXT NOT NULL,
  approved_by TEXT,
  approved_name TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_slob_dec_prod ON slob_decisions(product_id);
