ALTER TABLE inbound_recommendations ADD COLUMN target_page TEXT NOT NULL DEFAULT '/#/inb';
CREATE TABLE IF NOT EXISTS inbound_recommendation_events (
  id INTEGER PRIMARY KEY,
  recommendation_id INTEGER NOT NULL REFERENCES inbound_recommendations(id),
  actor_id INTEGER NOT NULL REFERENCES users(id),
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL CHECK (to_status IN ('accepted', 'dismissed', 'completed')),
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_inbound_rec_events ON inbound_recommendation_events(recommendation_id, created_at DESC);
