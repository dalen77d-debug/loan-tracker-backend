ALTER TABLE users
  ADD COLUMN IF NOT EXISTS province VARCHAR(100),
  ADD COLUMN IF NOT EXISTS district VARCHAR(100),
  ADD COLUMN IF NOT EXISTS phone VARCHAR(50);


UPDATE users
SET phone = phone_number
WHERE phone IS NULL AND phone_number IS NOT NULL;

ALTER TABLE loan_requests
  ADD COLUMN IF NOT EXISTS customer_province VARCHAR(100),
  ADD COLUMN IF NOT EXISTS customer_district VARCHAR(100);

UPDATE users
SET province = COALESCE(province, CASE
      WHEN LOWER(username) = 'sokha' THEN 'ភ្នំពេញ'
      WHEN LOWER(username) = 'co_test' THEN 'ភ្នំពេញ'
      WHEN COALESCE(zone_area, '') ILIKE '%mean chey%'
        OR COALESCE(zone_area, '') ILIKE '%sen sok%'
        OR COALESCE(zone_area, '') ILIKE '%phnom penh%' THEN 'ភ្នំពេញ'
      WHEN COALESCE(zone_area, '') ILIKE '%takhmao%'
        OR COALESCE(zone_area, '') ILIKE '%kandal%' THEN 'កណ្ដាល'
      WHEN COALESCE(zone_area, '') ILIKE '%siem reap%' THEN 'សៀមរាប'
      WHEN COALESCE(zone_area, '') ILIKE '%battambang%' THEN 'បាត់ដំបង'
      WHEN username = 'staff' AND email = 'staff@loantracker.com' THEN 'បាត់ដំបង'
    END),
    district = COALESCE(district, CASE
      WHEN LOWER(username) = 'sokha' THEN 'មានជ័យ'
      WHEN LOWER(username) = 'co_test' THEN 'សែនសុខ'
      WHEN COALESCE(zone_area, '') ILIKE '%mean chey%' THEN 'មានជ័យ'
      WHEN COALESCE(zone_area, '') ILIKE '%sen sok%' THEN 'សែនសុខ'
      WHEN COALESCE(zone_area, '') ILIKE '%phnom penh%' THEN 'ដូនពេញ'
      WHEN COALESCE(zone_area, '') ILIKE '%takhmao%' THEN 'តាខ្មៅ'
      WHEN COALESCE(zone_area, '') ILIKE '%kandal%' THEN 'តាខ្មៅ'
      WHEN COALESCE(zone_area, '') ILIKE '%siem reap%' THEN 'សៀមរាប'
      WHEN COALESCE(zone_area, '') ILIKE '%battambang%'
        OR (username = 'staff' AND email = 'staff@loantracker.com') THEN 'បាត់ដំបង'
    END)
WHERE role IN ('co', 'staff')
  AND (province IS NULL OR district IS NULL)
  AND (
    COALESCE(zone_area, '') ILIKE '%mean chey%'
    OR COALESCE(zone_area, '') ILIKE '%sen sok%'
    OR COALESCE(zone_area, '') ILIKE '%phnom penh%'
    OR COALESCE(zone_area, '') ILIKE '%takhmao%'
    OR COALESCE(zone_area, '') ILIKE '%kandal%'
    OR COALESCE(zone_area, '') ILIKE '%siem reap%'
    OR COALESCE(zone_area, '') ILIKE '%battambang%'
    OR LOWER(username) IN ('sokha', 'co_test')
    OR (username = 'staff' AND email = 'staff@loantracker.com')
  );
