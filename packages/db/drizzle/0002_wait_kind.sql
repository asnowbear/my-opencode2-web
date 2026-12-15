ALTER TABLE chats
  ADD COLUMN IF NOT EXISTS wait_kind text
  CHECK (wait_kind IS NULL OR wait_kind IN ('permission', 'question'));
