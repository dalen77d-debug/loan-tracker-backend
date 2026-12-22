ALTER TABLE borrowers ADD COLUMN IF NOT EXISTS co_id UUID REFERENCES users(id);
ALTER TABLE loans ADD COLUMN IF NOT EXISTS co_id UUID REFERENCES users(id);

UPDATE borrowers SET co_id = created_by WHERE co_id IS NULL AND created_by IS NOT NULL;
UPDATE loans SET co_id = created_by WHERE co_id IS NULL AND created_by IS NOT NULL;


CREATE INDEX IF NOT EXISTS idx_borrowers_co ON borrowers(co_id);
CREATE INDEX IF NOT EXISTS idx_loans_co ON loans(co_id);
