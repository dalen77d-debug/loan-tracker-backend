ALTER TABLE loan_requests ADD COLUMN IF NOT EXISTS assigned_co_id UUID REFERENCES users(id);
ALTER TABLE loan_requests ADD COLUMN IF NOT EXISTS reject_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_loan_requests_assigned_co ON loan_requests(assigned_co_id);

