CREATE TABLE IF NOT EXISTS daily_usage (
  date TEXT NOT NULL,
  family TEXT NOT NULL,
  tokens INTEGER NOT NULL CHECK (tokens >= 0),
  turns INTEGER NOT NULL CHECK (turns >= 0),
  PRIMARY KEY (date, family)
);

CREATE TABLE IF NOT EXISTS day_versions (
  date TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
