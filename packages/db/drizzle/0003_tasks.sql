CREATE TABLE IF NOT EXISTS tasks (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  chat_id uuid NOT NULL UNIQUE REFERENCES chats (id) ON DELETE CASCADE,
  completed_at timestamptz,
  cancelled_at timestamptz,
  created_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tasks_one_mark CHECK (completed_at IS NULL OR cancelled_at IS NULL)
);

CREATE INDEX IF NOT EXISTS tasks_workspace_list ON tasks (workspace_id, created_at DESC);
