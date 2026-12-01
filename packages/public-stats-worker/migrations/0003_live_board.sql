CREATE TABLE IF NOT EXISTS public_board_metrics (
  range TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  payload TEXT NOT NULL
);
