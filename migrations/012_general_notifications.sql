ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('owner', 'admin', 'co', 'staff', 'customer', 'borrower', 'credit_officer'));


ALTER TABLE notifications
  ALTER COLUMN borrower_id DROP NOT NULL,
  ALTER COLUMN loan_id DROP NOT NULL,
  ALTER COLUMN payment_date DROP NOT NULL,
  ALTER COLUMN reminder_type DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS category VARCHAR(30) NOT NULL DEFAULT 'reminder',
  ADD COLUMN IF NOT EXISTS entity_type VARCHAR(30),
  ADD COLUMN IF NOT EXISTS entity_id UUID,
  ADD COLUMN IF NOT EXISTS target_path TEXT;

ALTER TABLE notifications
  DROP CONSTRAINT IF EXISTS notifications_loan_id_payment_date_reminder_type_key;

UPDATE notifications
SET entity_type = 'loan',
    entity_id = loan_id,
    target_path = 'customer-portal.html#repayment-schedule'
WHERE reminder_type = 'reminder_3d'
  AND loan_id IS NOT NULL
  AND target_path IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_reminder_dedupe
  ON notifications(user_id, loan_id, payment_date, reminder_type);

CREATE INDEX IF NOT EXISTS idx_notifications_entity
  ON notifications(user_id, entity_type, entity_id);
