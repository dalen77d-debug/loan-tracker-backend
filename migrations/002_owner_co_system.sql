-- Allow 'owner' and 'co' roles alongside legacy 'admin' and 'staff'
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('owner', 'admin', 'co', 'staff', 'customer', 'borrower', 'credit_officer', 'accountant'));


-- Add CO management fields to users
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_number VARCHAR(30);
ALTER TABLE users ADD COLUMN IF NOT EXISTS zone_area VARCHAR(120);
ALTER TABLE users ADD COLUMN IF NOT EXISTS capital_limit_usd NUMERIC(18,2) DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS capital_limit_khr NUMERIC(18,2) DEFAULT 0;

-- Assign borrowers & loans to a CO (co_id) + approval workflow on loans
ALTER TABLE borrowers ADD COLUMN IF NOT EXISTS co_id UUID REFERENCES users(id);
ALTER TABLE loans ADD COLUMN IF NOT EXISTS co_id UUID REFERENCES users(id);
ALTER TABLE loans ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id);
ALTER TABLE loans ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE loans ADD COLUMN IF NOT EXISTS reject_reason TEXT;

-- Backfill co_id from created_by where missing
UPDATE borrowers SET co_id = created_by WHERE co_id IS NULL AND created_by IS NOT NULL;
UPDATE loans SET co_id = created_by WHERE co_id IS NULL AND created_by IS NOT NULL;

-- Daily Cash Handover table (CO submits collected cash -> Owner verifies)
CREATE TABLE IF NOT EXISTS daily_handovers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    co_id UUID NOT NULL REFERENCES users(id),
    handover_date DATE NOT NULL DEFAULT CURRENT_DATE,
    amount_usd NUMERIC(18,2) NOT NULL DEFAULT 0,
    amount_khr NUMERIC(18,2) NOT NULL DEFAULT 0,
    notes TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'rejected')),
    verified_by UUID REFERENCES users(id),
    verified_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_borrowers_co ON borrowers(co_id);
CREATE INDEX IF NOT EXISTS idx_loans_co ON loans(co_id);
CREATE INDEX IF NOT EXISTS idx_handovers_co ON daily_handovers(co_id);
