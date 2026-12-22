ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('owner', 'admin', 'co', 'staff', 'customer'));

ALTER TABLE users ADD COLUMN IF NOT EXISTS borrower_id UUID REFERENCES borrowers(id);
ALTER TABLE borrowers ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id);


CREATE UNIQUE INDEX IF NOT EXISTS idx_borrowers_user_id ON borrowers(user_id)
  WHERE user_id IS NOT NULL;

UPDATE borrowers b
SET user_id = u.id
FROM users u
WHERE b.user_id IS NULL
  AND u.role = 'customer'
  AND (
    (
      COALESCE(u.email, '') <> ''
      AND LOWER(COALESCE(b.email, '')) = LOWER(u.email)
    )
  );

CREATE TABLE IF NOT EXISTS loan_requests (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  request_id VARCHAR(50) UNIQUE NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id),
  borrower_id UUID REFERENCES borrowers(id),
  assigned_to UUID REFERENCES users(id),
  assigned_co_id UUID REFERENCES users(id),
  requested_amount NUMERIC(18,2) NOT NULL CHECK (requested_amount > 0),
  currency VARCHAR(3) NOT NULL CHECK (currency IN ('USD', 'KHR')),
  term_months INTEGER NOT NULL CHECK (term_months BETWEEN 1 AND 120),
  purpose TEXT NOT NULL,
  notes TEXT,
  reject_reason TEXT,
  full_name VARCHAR(255),
  amount NUMERIC(15,2),
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  reviewed_by UUID REFERENCES users(id),
  reviewed_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE loan_requests ADD COLUMN IF NOT EXISTS full_name VARCHAR(255);
ALTER TABLE loan_requests ADD COLUMN IF NOT EXISTS amount NUMERIC(15,2);
ALTER TABLE loan_requests ADD COLUMN IF NOT EXISTS assigned_co_id UUID REFERENCES users(id);
ALTER TABLE loan_requests ADD COLUMN IF NOT EXISTS reject_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_loan_requests_user ON loan_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_loan_requests_assigned ON loan_requests(assigned_to);
CREATE INDEX IF NOT EXISTS idx_loan_requests_status ON loan_requests(status);

CREATE TRIGGER loan_requests_updated_at
  BEFORE UPDATE ON loan_requests
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
