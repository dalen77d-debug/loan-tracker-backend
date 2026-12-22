ALTER TABLE loan_requests
  ADD COLUMN IF NOT EXISTS reason TEXT,
  ADD COLUMN IF NOT EXISTS borrow_date DATE,
  ADD COLUMN IF NOT EXISTS repayment_date DATE,
  ADD COLUMN IF NOT EXISTS tier_level SMALLINT,
  ADD COLUMN IF NOT EXISTS id_card_number VARCHAR(100),
  ADD COLUMN IF NOT EXISTS id_card_doc TEXT,
  ADD COLUMN IF NOT EXISTS birth_certificate_doc TEXT,
  ADD COLUMN IF NOT EXISTS collateral_type VARCHAR(120),
  ADD COLUMN IF NOT EXISTS collateral_doc TEXT,
  ADD COLUMN IF NOT EXISTS guarantor_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS guarantor_phone VARCHAR(50),
  ADD COLUMN IF NOT EXISTS guarantor_id_card_number VARCHAR(100),
  ADD COLUMN IF NOT EXISTS guarantor_id_card_doc TEXT;

UPDATE loan_requests
SET reason = purpose
WHERE reason IS NULL;

