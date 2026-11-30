-- Phiếu Yêu cầu Đặt hàng / Đề xuất Mua hàng bổ sung kho (chuyển giao Bộ phận Mua hàng lên đơn PO).
-- Kho chỉ tính toán nhu cầu thiếu theo ROP/SS và lập phiếu đề xuất; tuyệt đối không tự phát hành PO cho NCC.
CREATE TABLE IF NOT EXISTS purchase_requests (
  id INTEGER PRIMARY KEY,
  req_no TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'urgent')),
  needed_date TEXT NOT NULL,
  reason TEXT,
  note TEXT,
  created_by TEXT NOT NULL,
  created_name TEXT NOT NULL,
  approved_by TEXT,
  approved_name TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_request_items (
  id INTEGER PRIMARY KEY,
  req_id INTEGER NOT NULL REFERENCES purchase_requests(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  pack INTEGER,
  unit TEXT NOT NULL DEFAULT 'thùng',
  supplier TEXT,
  qty INTEGER NOT NULL CHECK (qty > 0),
  est_price INTEGER NOT NULL DEFAULT 0,
  cur_av INTEGER NOT NULL DEFAULT 0,
  incoming_qty INTEGER NOT NULL DEFAULT 0,
  rop INTEGER NOT NULL DEFAULT 0,
  safety INTEGER NOT NULL DEFAULT 0,
  item_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_pr_items_req ON purchase_request_items(req_id);
