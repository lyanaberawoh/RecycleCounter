-- D1 database "recycle-feedback" (bound to the worker as DB)
CREATE TABLE IF NOT EXISTS scans (
  id TEXT PRIMARY KEY,
  created TEXT NOT NULL,
  client TEXT,
  model TEXT,
  items INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created TEXT NOT NULL,
  scan_id TEXT,
  client TEXT,
  action TEXT NOT NULL,          -- relabel | remove | add | confirm
  ai_label TEXT,
  ai_type TEXT,
  ai_size TEXT,
  ai_description TEXT,
  user_label TEXT,
  image TEXT                     -- small JPEG cut-out, only if the user agreed
);
CREATE INDEX IF NOT EXISTS feedback_lesson ON feedback (action, ai_description, ai_label, user_label);
CREATE INDEX IF NOT EXISTS feedback_created ON feedback (created);
CREATE INDEX IF NOT EXISTS scans_created ON scans (created);
CREATE TABLE IF NOT EXISTS lesson_status (
  lesson_key TEXT PRIMARY KEY,
  status TEXT NOT NULL,          -- on | off
  updated TEXT NOT NULL
);
