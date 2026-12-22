CREATE TABLE IF NOT EXISTS customer_payoff_requests (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  customer_id UUID NOT NULL REFERENCES users(id),
  borrower_id UUID NOT NULL REFERENCES borrowers(id),
  loan_id UUID NOT NULL REFERENCES loans(id),
  request_type VARCHAR(30) NOT NULL CHECK (request_type IN ('early_payoff', 'interest_only')),
  selected_date DATE NOT NULL,
  calculated_amount NUMERIC(18,2) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  reviewed_by UUID REFERENCES users(id),
  reviewed_at TIMESTAMP WITH TIME ZONE,
  rejection_reason TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

