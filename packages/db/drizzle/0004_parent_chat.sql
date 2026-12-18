DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname INTO constraint_name
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY (con.conkey)
  WHERE rel.relname = 'chats' AND att.attname = 'parent_chat_id' AND con.contype = 'f';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE chats DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE chats
  ADD CONSTRAINT chats_parent_chat_id_fkey
  FOREIGN KEY (parent_chat_id) REFERENCES chats (id) ON DELETE CASCADE;
