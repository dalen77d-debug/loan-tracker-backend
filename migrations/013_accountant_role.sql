ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN (
    'owner', 'admin', 'co', 'staff', 'customer', 'borrower',
    'credit_officer', 'accountant'
  ));
  

CREATE TABLE IF NOT EXISTS branches (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  code VARCHAR(20) UNIQUE NOT NULL,
  name VARCHAR(100) NOT NULL,
  province_km VARCHAR(100) NOT NULL,
  province_en VARCHAR(100) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO branches (code, name, province_km, province_en)
VALUES
  ('KH-PNH', 'Phnom Penh', 'ភ្នំពេញ', 'Phnom Penh'),
  ('KH-BMC', 'Banteay Meanchey', 'បន្ទាយមានជ័យ', 'Banteay Meanchey'),
  ('KH-BTB', 'Battambang', 'បាត់ដំបង', 'Battambang'),
  ('KH-KCM', 'Kampong Cham', 'កំពង់ចាម', 'Kampong Cham'),
  ('KH-KCN', 'Kampong Chhnang', 'កំពង់ឆ្នាំង', 'Kampong Chhnang'),
  ('KH-KSP', 'Kampong Speu', 'កំពង់ស្ពឺ', 'Kampong Speu'),
  ('KH-KTH', 'Kampong Thom', 'កំពង់ធំ', 'Kampong Thom'),
  ('KH-KMT', 'Kampot', 'កំពត', 'Kampot'),
  ('KH-KDL', 'Kandal', 'កណ្ដាល', 'Kandal'),
  ('KH-KEP', 'Kep', 'កែប', 'Kep'),
  ('KH-KKG', 'Koh Kong', 'កោះកុង', 'Koh Kong'),
  ('KH-KRT', 'Kratie', 'ក្រចេះ', 'Kratie'),
  ('KH-MDK', 'Mondulkiri', 'មណ្ឌលគិរី', 'Mondulkiri'),
  ('KH-ODM', 'Oddar Meanchey', 'ឧត្តរមានជ័យ', 'Oddar Meanchey'),
  ('KH-PLL', 'Pailin', 'ប៉ៃលិន', 'Pailin'),
  ('KH-PVH', 'Preah Vihear', 'ព្រះវិហារ', 'Preah Vihear'),
  ('KH-SHN', 'Preah Sihanouk', 'ព្រះសីហនុ', 'Preah Sihanouk'),
  ('KH-PVG', 'Prey Veng', 'ព្រៃវែង', 'Prey Veng'),
  ('KH-PRS', 'Pursat', 'ពោធិ៍សាត់', 'Pursat'),
  ('KH-RTK', 'Ratanakiri', 'រតនគិរី', 'Ratanakiri'),
  ('KH-SRP', 'Siem Reap', 'សៀមរាប', 'Siem Reap'),
  ('KH-STG', 'Stung Treng', 'ស្ទឹងត្រែង', 'Stung Treng'),
  ('KH-SVR', 'Svay Rieng', 'ស្វាយរៀង', 'Svay Rieng'),
  ('KH-TKO', 'Takeo', 'តាកែវ', 'Takeo'),
  ('KH-TBK', 'Tboung Khmum', 'ត្បូងឃ្មុំ', 'Tboung Khmum')
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  province_km = EXCLUDED.province_km,
  province_en = EXCLUDED.province_en,
  updated_at = CURRENT_TIMESTAMP;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS profile_picture TEXT,
  ADD COLUMN IF NOT EXISTS employee_id VARCHAR(50),
  ADD COLUMN IF NOT EXISTS phone VARCHAR(50),
  ADD COLUMN IF NOT EXISTS province VARCHAR(100),
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id),
  ADD COLUMN IF NOT EXISTS position VARCHAR(100),
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'ACTIVE';

UPDATE users
SET status = CASE WHEN COALESCE(is_active, true) THEN 'ACTIVE' ELSE 'INACTIVE' END
WHERE status IS NULL;

UPDATE users u
SET branch_id = b.id
FROM branches b
WHERE u.branch_id IS NULL
  AND (
    LOWER(BTRIM(COALESCE(u.province, ''))) = LOWER(b.province_km)
    OR LOWER(BTRIM(COALESCE(u.province, ''))) = LOWER(b.province_en)
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_ci
  ON users (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_employee_id
  ON users (employee_id)
  WHERE employee_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS user_branches (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  branch_id UUID NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, branch_id)
);

CREATE INDEX IF NOT EXISTS idx_user_branches_branch
  ON user_branches(branch_id);

INSERT INTO user_branches (user_id, branch_id)
SELECT id, branch_id
FROM users
WHERE role = 'accountant' AND branch_id IS NOT NULL
ON CONFLICT DO NOTHING;

ALTER TABLE loans
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id);
ALTER TABLE borrowers
  ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id);

UPDATE loans l
SET branch_id = b.id
FROM users u
JOIN branches b
  ON LOWER(BTRIM(COALESCE(u.province, ''))) = LOWER(b.province_km)
  OR LOWER(BTRIM(COALESCE(u.province, ''))) = LOWER(b.province_en)
WHERE l.branch_id IS NULL
  AND u.id = COALESCE(l.co_id, l.created_by);

UPDATE borrowers br
SET branch_id = b.id
FROM users u
JOIN branches b
  ON LOWER(BTRIM(COALESCE(u.province, ''))) = LOWER(b.province_km)
  OR LOWER(BTRIM(COALESCE(u.province, ''))) = LOWER(b.province_en)
WHERE br.branch_id IS NULL
  AND u.id = COALESCE(br.co_id, br.created_by);

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS verified_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

ALTER TABLE payments ALTER COLUMN status SET DEFAULT 'approved';

CREATE TABLE IF NOT EXISTS payment_verification_logs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
  action VARCHAR(20) NOT NULL CHECK (action IN ('APPROVED', 'REJECTED')),
  performed_by UUID NOT NULL REFERENCES users(id),
  reason TEXT,
  previous_status VARCHAR(30),
  new_status VARCHAR(30) NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_payment_verification_logs_payment
  ON payment_verification_logs(payment_id, created_at DESC);
