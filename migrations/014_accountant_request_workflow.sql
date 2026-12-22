ALTER TABLE loan_requests
  ADD COLUMN IF NOT EXISTS assigned_accountant_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id),
  ADD COLUMN IF NOT EXISTS accountant_decision_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS accountant_decision_at TIMESTAMP WITH TIME ZONE;


CREATE INDEX IF NOT EXISTS idx_loan_requests_accountant
  ON loan_requests(assigned_accountant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_loan_requests_branch
  ON loan_requests(branch_id, status, created_at DESC);

ALTER TABLE loan_requests
  DROP CONSTRAINT IF EXISTS loan_requests_status_check,
  DROP CONSTRAINT IF EXISTS loan_requests_workflow_status_check;

ALTER TABLE loan_requests
  ADD CONSTRAINT loan_requests_workflow_status_check
  CHECK (status IN (
    'pending',
    'pending_co_review',
    'pending_accountant_review',
    'pending_owner_approval',
    'accountant_approved',
    'owner_approved',
    'disbursed',
    'approved',
    'rejected',
    'cancelled'
  ));

ALTER TABLE branches
  ADD COLUMN IF NOT EXISTS capital_limit_usd NUMERIC(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS capital_limit_khr NUMERIC(18,2) NOT NULL DEFAULT 0;

ALTER TABLE capital_requests
  ADD COLUMN IF NOT EXISTS requested_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS accountant_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id),
  ADD COLUMN IF NOT EXISTS target_co_id UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS requested_by_role VARCHAR(30);

UPDATE capital_requests
SET requested_by = COALESCE(requested_by, co_id),
    requested_by_role = COALESCE(requested_by_role, 'co')
WHERE requested_by IS NULL OR requested_by_role IS NULL;

CREATE INDEX IF NOT EXISTS idx_capital_requests_accountant
  ON capital_requests(accountant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capital_requests_branch
  ON capital_requests(branch_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_capital_requests_target_co
  ON capital_requests(target_co_id, status, created_at DESC);
