CREATE TABLE IF NOT EXISTS public_board_workflow (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  payload TEXT NOT NULL
);
