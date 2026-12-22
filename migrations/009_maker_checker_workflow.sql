ALTER TABLE loan_requests
  DROP CONSTRAINT IF EXISTS loan_requests_status_check,
  DROP CONSTRAINT IF EXISTS loan_requests_workflow_status_check;


ALTER TABLE loan_requests
  ALTER COLUMN status TYPE VARCHAR(40) USING status::text,
  ADD COLUMN IF NOT EXISTS disbursement_method VARCHAR(30),
  ADD COLUMN IF NOT EXISTS borrower_bank_account VARCHAR(500),
  ADD COLUMN IF NOT EXISTS borrower_bank_qr TEXT,
  ADD COLUMN IF NOT EXISTS meeting_location VARCHAR(500),
  ADD COLUMN IF NOT EXISTS meeting_note TEXT,
  ADD COLUMN IF NOT EXISTS forwarded_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS forwarded_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS owner_decision_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS owner_decision_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS disbursed_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS disbursed_at TIMESTAMP WITH TIME ZONE;

UPDATE loan_requests SET status = 'pending_co_review' WHERE status = 'pending';
UPDATE loan_requests SET status = 'disbursed' WHERE status = 'approved';

ALTER TABLE loan_requests
  ADD CONSTRAINT loan_requests_workflow_status_check
  CHECK (status IN (
    'pending_co_review',
    'pending_owner_approval',
    'owner_approved',
    'disbursed',
    'rejected',
    'cancelled'
  ));

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS owner_verified_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS owner_verified_at TIMESTAMP WITH TIME ZONE;

UPDATE payments SET status = 'pending_owner_verification' WHERE status = 'pending';

INSERT INTO settings (key, value, description)
VALUES
  ('owner_bank_name', '""'::jsonb, 'Official bank name for customer repayments'),
  ('owner_bank_account_name', '""'::jsonb, 'Official bank account holder name for customer repayments'),
  ('owner_bank_account_number', '""'::jsonb, 'Official bank account number for customer repayments'),
  ('owner_bank_qr', '""'::jsonb, 'Official bank QR code image for customer repayments')
ON CONFLICT (key) DO NOTHING;
