CREATE TABLE IF NOT EXISTS inbound_ai_runs (
  id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  model TEXT,
  status TEXT NOT NULL CHECK (status IN ('completed', 'rules_only', 'failed')),
  summary TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS inbound_recommendations (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES inbound_ai_runs(id),
  po_id INTEGER REFERENCES pos(id),
  po_no TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('critical', 'high', 'medium', 'low')),
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence TEXT NOT NULL,
  suggested_action TEXT NOT NULL,
  target_step TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'dismissed', 'completed', 'expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(fingerprint, status)
);
CREATE INDEX IF NOT EXISTS ix_inbound_rec_status ON inbound_recommendations(status, priority, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_inbound_rec_po ON inbound_recommendations(po_id, created_at DESC);
