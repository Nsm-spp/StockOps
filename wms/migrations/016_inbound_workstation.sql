-- Inbound Workstation: per-user resumable work sessions and task drafts.
-- This is additive; the existing PO workflow columns remain the business source of truth.
CREATE TABLE IF NOT EXISTS inbound_work_sessions (
  id INTEGER PRIMARY KEY,
  po_id INTEGER NOT NULL REFERENCES pos(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'PAUSED' CHECK (status IN ('ACTIVE', 'PAUSED', 'COMPLETED')),
  current_task_id TEXT NOT NULL DEFAULT 'cv1' CHECK (current_task_id IN ('cv1', 'cv2', 'cv3', 'cv4')),
  draft_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_active_at TEXT,
  UNIQUE(po_id, user_id)
);
CREATE INDEX IF NOT EXISTS ix_inbound_ws_user_status ON inbound_work_sessions(user_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS inbound_work_tasks (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES inbound_work_sessions(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL CHECK (task_id IN ('cv1', 'cv2', 'cv3', 'cv4')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'BLOCKED', 'COMPLETED')),
  validation_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE(session_id, task_id)
);
CREATE INDEX IF NOT EXISTS ix_inbound_wt_session ON inbound_work_tasks(session_id, task_id);
