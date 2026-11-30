-- Bổ sung chi tiết nhiều dòng cho Phiếu Hủy Hàng (Mẫu số: 03 - HH) và bảng Phiếu Trả Hàng 2 chiều (Mẫu số: 04 - TH).

-- 1. Cho phép 1 Phiếu Hủy Hàng (PHH-...) chứa nhiều dòng mặt hàng/lô (giống chuẩn PDF Mẫu 03 - HH)
CREATE TABLE IF NOT EXISTS slob_decision_items (
  id INTEGER PRIMARY KEY,
  dec_id INTEGER NOT NULL REFERENCES slob_decisions(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  batch_id INTEGER REFERENCES batches(id),
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'thùng',
  batch_no TEXT,
  loc TEXT,
  qty_propose INTEGER NOT NULL CHECK (qty_propose > 0),
  qty_actual INTEGER NOT NULL DEFAULT 0,
  unit_price INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_slob_dec_items ON slob_decision_items(dec_id);

-- 2. Bảng Phiếu Trả Hàng (Mẫu số: 04 - TH):
--    return_type = 'customer_in' (Nhập lại hàng Khách hàng trả: Nợ 1561 / Có 632)
--    return_type = 'supplier_out' (Xuất trả lại Nhà cung cấp NCC: Nợ 331 / Có 1561)
CREATE TABLE IF NOT EXISTS return_vouchers (
  id INTEGER PRIMARY KEY,
  pth_no TEXT UNIQUE NOT NULL,
  return_type TEXT NOT NULL CHECK (return_type IN ('customer_in', 'supplier_out')),
  partner_name TEXT NOT NULL,
  contact_person TEXT,
  contact_phone TEXT,
  orig_doc_no TEXT,
  warehouse_loc TEXT,
  reason TEXT NOT NULL,
  attached_docs TEXT,
  created_by TEXT NOT NULL,
  created_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS return_voucher_items (
  id INTEGER PRIMARY KEY,
  return_id INTEGER NOT NULL REFERENCES return_vouchers(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  batch_id INTEGER REFERENCES batches(id),
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'thùng',
  doc_qty INTEGER NOT NULL CHECK (doc_qty > 0),
  actual_qty INTEGER NOT NULL CHECK (actual_qty > 0),
  unit_price INTEGER NOT NULL DEFAULT 0,
  exp TEXT,
  batch_no TEXT
);
CREATE INDEX IF NOT EXISTS idx_ret_items ON return_voucher_items(return_id);
