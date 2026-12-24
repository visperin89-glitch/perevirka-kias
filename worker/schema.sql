-- Ізольована база даних Cloudflare D1 для «Перевірка КІАС» (perevirka-kias-db)
-- НЕ пов'язана з planer-bpd-db.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  jurist_name_lower TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'jurist',
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kias_records (
  registration_number TEXT PRIMARY KEY,
  registered_at TEXT NOT NULL DEFAULT '',
  record_year TEXT NOT NULL DEFAULT '',
  record_month TEXT NOT NULL DEFAULT '',
  management TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  bureau TEXT NOT NULL DEFAULT '',
  jurist_name TEXT NOT NULL DEFAULT '',
  jurist_name_lower TEXT NOT NULL DEFAULT '',
  client_characteristics TEXT NOT NULL DEFAULT '',
  client_full_name TEXT NOT NULL DEFAULT '',
  client_full_name_lower TEXT NOT NULL DEFAULT '',
  question_category TEXT NOT NULL DEFAULT '',
  question_summary TEXT NOT NULL DEFAULT '',
  preliminary_review_type TEXT NOT NULL DEFAULT '',
  aid_type TEXT NOT NULL DEFAULT '',
  case_state TEXT NOT NULL DEFAULT '',
  prev_case_state TEXT NOT NULL DEFAULT '',
  state_changed_at TEXT NOT NULL DEFAULT '',
  written_file_url TEXT NOT NULL DEFAULT '',
  written_note TEXT NOT NULL DEFAULT '',
  is_written INTEGER NOT NULL DEFAULT 0,
  consultation_unit TEXT NOT NULL DEFAULT '',
  kias_case_id TEXT NOT NULL DEFAULT '',
  kias_url TEXT NOT NULL DEFAULT '',
  quality_flags TEXT NOT NULL DEFAULT '',
  quality_severity TEXT NOT NULL DEFAULT 'ok',
  issues_count INTEGER NOT NULL DEFAULT 0,
  review_status TEXT NOT NULL DEFAULT '',
  review_note TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT NOT NULL DEFAULT '',
  last_import_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  search_text TEXT NOT NULL DEFAULT '',
  rules_version INTEGER NOT NULL DEFAULT 3
);

CREATE INDEX IF NOT EXISTS idx_kias_jurist ON kias_records(jurist_name_lower, registered_at DESC);
CREATE INDEX IF NOT EXISTS idx_kias_year_month ON kias_records(record_year, record_month);
CREATE INDEX IF NOT EXISTS idx_kias_bureau ON kias_records(bureau);
CREATE INDEX IF NOT EXISTS idx_kias_sev_rev ON kias_records(quality_severity, review_status);
CREATE INDEX IF NOT EXISTS idx_kias_dup ON kias_records(registered_at, client_full_name_lower, aid_type);
CREATE INDEX IF NOT EXISTS idx_kias_import ON kias_records(last_import_id);

CREATE TABLE IF NOT EXISTS kias_imports (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL DEFAULT '',
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  uploaded_at TEXT NOT NULL DEFAULT '',
  import_mode TEXT NOT NULL DEFAULT 'upsert',
  filters_json TEXT NOT NULL DEFAULT '{}',
  total_rows INTEGER NOT NULL DEFAULT 0,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  fixed_issues_count INTEGER NOT NULL DEFAULT 0,
  period_from TEXT NOT NULL DEFAULT '',
  period_to TEXT NOT NULL DEFAULT ''
);
