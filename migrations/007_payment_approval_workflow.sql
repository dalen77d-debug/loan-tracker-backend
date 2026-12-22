ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS proof_image TEXT,
  ADD COLUMN IF NOT EXISTS receipt_image TEXT,
  ADD COLUMN IF NOT EXISTS payment_method_label VARCHAR(100),
  ADD COLUMN IF NOT EXISTS transaction_ref VARCHAR(120),
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id),Add a new **Early Payoff & Interest-Only Calculator** feature to the **Customer Portal** in my Loan Tracker app, fully bilingual (Khmer / English) and matching the existing dark navy sidebar + blue gradient active pill + clean light/dark mode fintech theme.


### 1. Sidebar Navigation
- Add a new menu item right below `តារាងបង់ប្រាក់ប្រចាំខែ` (Monthly Payment Schedule) with a calculator icon:
  - Khmer: `គណនាការបង់ផ្ដាច់`
  - English: `Payoff Calculator`
- Link it to a new view/section (or tab) inside the Customer Portal. Keep the active pill styling and smooth dark/light mode transitions consistent with the rest of the sidebar.

### 2. Data Loading
- Automatically load the logged-in customer's active loan(s) from the backend API (if the customer has multiple active loans, show a clean dropdown selector to switch between them).
- Use real values from the selected loan: remaining principal, monthly interest amount/rate, remaining months, start date, and next due date.
- If the customer has no active loan yet, show a clean empty state message with a button to request a loan (`ស្នើសុំកម្ចីថ្មី`).

### 3. Two Calculator Tabs / Modes
Add two smooth pill tabs at the top of the page:

#### Tab 1: បង់ផ្ដាច់មុនកាលកំណត់ (Full Early Payoff)
- Include a **Payoff Date Picker** (defaulting to today).
- Display **3 crisp summary cards** at the top:
  1. **ប្រាក់ដើមនៅសល់ (Remaining Principal)**
  2. **ការប្រាក់ដល់ថ្ងៃផ្ដាច់ (Accrued Interest)** — calculated based on the selected date / current billing period
  3. **សរុបត្រូវបង់ផ្ដាច់ (Total Payoff Amount)** — highlighted in bold blue gradient
- Include an optional early-payoff fee line (default `0%` / configurable).
- Show a green highlight badge: **"អ្នកចំណេញបាន / You Save: $X.XX"** comparing remaining scheduled interest vs. paying off on the selected date.

#### Tab 2: បង់តែការប្រាក់ + ផ្ដាច់ដើមចុងក្រោយ (Interest-Only + Final Payoff)
- Display **3 summary cards**:
  1. **ការប្រាក់ប្រចាំខែ (Monthly Interest Only)**
  2. **បង់ផ្ដាច់ខែចុងក្រោយ (Final Month Payoff)** = Remaining Principal + Final Month Interest
  3. **សរុបត្រូវបង់ទាំងអស់ (Total Cost)**
- Show a clean **Preview Comparison Table** contrasting the customer's **Current Installment Schedule** vs. the **Interest-Only Schedule** month by month.

### 4. Action Buttons (Request Only — Do Not Auto-Mutate Loan Balance)
- At the bottom of Tab 1: add a primary button **`ស្នើសុំបង់ផ្ដាច់` (Request Early Payoff)**.
- At the bottom of Tab 2: add a primary button **`ស្នើសុំបង់តែការប្រាក់` (Request Interest-Only)**.
- When clicked, send a request (or open a quick confirmation modal) that notifies the CO / Accountant with the loan ID, request type (`early_payoff` or `interest_only`), selected date, and calculated amount. Show a clean success toast message after submitting.

### 5. UI & Technical Polish
- Fully responsive (desktop + mobile) with zero table overflow or wrapping glitches.
- Support both Light Mode and Dark Mode seamlessly using the app's existing dark theme classes (`html.dark`, `body.dark`, `[data-theme="dark"]`).
- Ensure every label updates cleanly when switching the header language toggle between **ខ្មែរ** and **EN**.
- Keep all money formatting consistent (`USD $X.XX`) and wrap any new backend API route in `try / catch` so errors never crash the server.

  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS rejected_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS reject_reason TEXT;

ALTER TABLE payments ALTER COLUMN status SET DEFAULT 'approved';

UPDATE payments
SET status = 'approved'
WHERE status = 'confirmed' OR status IS NULL;
