CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspaces (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  root_path text NOT NULL UNIQUE,
  opencode_project_id text,
  created_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS members (
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id),
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS chats (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  opencode_session_id text NOT NULL UNIQUE,
  parent_chat_id uuid REFERENCES chats (id),
  title text,
  agent text,
  model_provider text,
  model_id text,
  run_state text NOT NULL DEFAULT 'idle' CHECK (run_state IN ('idle', 'running', 'needs_you', 'failed', 'unavailable')),
  outcome text CHECK (outcome IS NULL OR outcome IN ('succeeded', 'failed', 'interrupted')),
  archived_at timestamptz,
  last_event_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chats_workspace_list ON chats (workspace_id, archived_at, last_event_at DESC);

CREATE TABLE IF NOT EXISTS prompt_accepts (
  id uuid PRIMARY KEY,
  chat_id uuid NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users (id),
  delivery text NOT NULL CHECK (delivery IN ('prompt', 'steer', 'queue')),
  opencode_message_id text,
  status text NOT NULL CHECK (status IN ('accepted', 'rejected')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chat_id, id)
);

CREATE TABLE IF NOT EXISTS settings (
  scope text NOT NULL CHECK (scope IN ('user', 'workspace')),
  scope_id uuid NOT NULL,
  key text NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (scope, scope_id, key)
);

INSERT INTO users (id, email, name)
VALUES ('00000000-0000-4000-8000-000000000001', 'dev@harbor.local', 'Dev')
ON CONFLICT (id) DO NOTHING;
