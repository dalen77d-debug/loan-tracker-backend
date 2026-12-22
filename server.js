require('dotenv').config();
const express=require('express');
const cors=require('cors');
const helmet=require('helmet');
const rateLimit=require('express-rate-limit');
const path=require('path');
const {pool}=require('./config/database');
const errorHandler=require('./middleware/errorHandler');
const logger=require('./utils/logger');
const {generateUpcomingRepaymentReminders}=require('./services/repaymentReminderService');
const {authenticate}=require('./middleware/auth');
const accountantController=require('./controllers/accountantController');
const app=express();
app.use(helmet({contentSecurityPolicy:false}));
app.use(cors({origin:process.env.CORS_ORIGIN||'*',credentials:true}));
app.use(express.json({limit:'10mb'}));
app.use(express.urlencoded({extended:true}));
const limiter=rateLimit({ skip: () => true,windowMs:parseInt(process.env.RATE_LIMIT_WINDOW_MS)||900000,max:parseInt(process.env.RATE_LIMIT_MAX_REQUESTS)||100,message:{success:false,message:'Too many requests'}});
app.use('/api',limiter);
app.get('/api/health',async(req,res)=>{try{const r=await pool.query('SELECT NOW() as time');res.json({success:true,message:'Loan Tracker API is running',timestamp:r.rows[0].time,version:'1.0.0'})}catch(e){res.status(500).json({success:false,message:'Database connection failed'})}});
app.use('/api/auth',require('./routes/auth'));
app.use('/api/borrowers',require('./routes/borrowers'));
app.use('/api/loans',require('./routes/loans'));
app.use('/api/loan-requests', require('./routes/loanRequests'));
app.use('/api/customer', require('./routes/customerPortal'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/payments',require('./routes/payments'));
app.use('/api/reports',require('./routes/reports'));
app.use('/api/settings',require('./routes/settings'));
app.use('/api/cos',require('./routes/cos'));
app.use('/api/accountant',require('./routes/accountant'));
app.get('/api/accountants/:id/profile',authenticate,accountantController.getAccountantProfile);
app.use('/api/accountants',require('./routes/accountants'));
app.use('/api/admin',require('./routes/admin'));
const frontendPath=path.join(__dirname,'../frontend');
app.use(express.static(frontendPath));
app.use('/uploads/customer-avatars',express.static(path.join(__dirname,'uploads','customer-avatars'),{maxAge:'1d'}));
app.use((req,res,next)=>{if(!req.path.startsWith('/api')) return res.sendFile(path.join(frontendPath,'index.html')); next();});
app.use(errorHandler);
app.use((req,res)=>{res.status(404).json({success:false,message:'Endpoint not found'})});
const PORT=process.env.PORT||3000;

async function ensureCustomerPortalSchema() {
  await pool.query('ALTER TABLE borrowers ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id)');
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS province VARCHAR(100),
      ADD COLUMN IF NOT EXISTS district VARCHAR(100),
      ADD COLUMN IF NOT EXISTS phone VARCHAR(50),
      ADD COLUMN IF NOT EXISTS address TEXT,
      ADD COLUMN IF NOT EXISTS avatar_url TEXT
  `);
  await pool.query('UPDATE users SET phone = phone_number WHERE phone IS NULL AND phone_number IS NOT NULL');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS loan_requests (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      request_id VARCHAR(50) UNIQUE NOT NULL,
      user_id UUID NOT NULL REFERENCES users(id),
      borrower_id UUID REFERENCES borrowers(id),
      assigned_to UUID REFERENCES users(id),
      full_name VARCHAR(255),
      amount NUMERIC(15,2),
      requested_amount NUMERIC(18,2),
      currency VARCHAR(10) NOT NULL DEFAULT 'USD',
      term_months INTEGER NOT NULL CHECK (term_months BETWEEN 1 AND 120),
      purpose TEXT NOT NULL,
      notes TEXT,
      status VARCHAR(30) NOT NULL DEFAULT 'pending',
      reviewed_by UUID REFERENCES users(id),
      reviewed_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )
  `);
  await pool.query(`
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
    )
  `);
  await pool.query(`
    ALTER TABLE customer_payoff_requests
      ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30),
      ADD COLUMN IF NOT EXISTS payment_proof TEXT,
      ADD COLUMN IF NOT EXISTS transaction_ref VARCHAR(120),
      ADD COLUMN IF NOT EXISTS payment_note TEXT,
      ADD COLUMN IF NOT EXISTS payment_submitted_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS payment_confirmed_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS payment_confirmed_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS payment_id UUID REFERENCES payments(id)
  `);
  await pool.query(`
    ALTER TABLE loan_requests
      ADD COLUMN IF NOT EXISTS request_id VARCHAR(50),
      ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS borrower_id UUID REFERENCES borrowers(id),
      ADD COLUMN IF NOT EXISTS assigned_to UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS assigned_co_id UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS assigned_accountant_id UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id),
      ADD COLUMN IF NOT EXISTS accountant_decision_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS accountant_decision_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS full_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS amount NUMERIC(15,2),
      ADD COLUMN IF NOT EXISTS requested_amount NUMERIC(18,2),
      ADD COLUMN IF NOT EXISTS currency VARCHAR(10) DEFAULT 'USD',
      ADD COLUMN IF NOT EXISTS term_months INTEGER,
      ADD COLUMN IF NOT EXISTS purpose TEXT,
      ADD COLUMN IF NOT EXISTS reason TEXT,
      ADD COLUMN IF NOT EXISTS notes TEXT,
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
      ADD COLUMN IF NOT EXISTS guarantor_id_card_doc TEXT,
      ADD COLUMN IF NOT EXISTS phone_number VARCHAR(50),
      ADD COLUMN IF NOT EXISTS customer_province VARCHAR(100),
      ADD COLUMN IF NOT EXISTS customer_district VARCHAR(100),
      ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'pending',
      ADD COLUMN IF NOT EXISTS reject_reason TEXT,
      ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
  `);
  await pool.query(`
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
      )
  `);
}

async function ensurePaymentsSchema() {
  await pool.query(`
    ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS note TEXT,
      ADD COLUMN IF NOT EXISTS notes TEXT,
      ADD COLUMN IF NOT EXISTS reference_number VARCHAR(100),
      ADD COLUMN IF NOT EXISTS transaction_ref VARCHAR(120),
      ADD COLUMN IF NOT EXISTS receipt_image TEXT,
      ADD COLUMN IF NOT EXISTS proof_image TEXT,
      ADD COLUMN IF NOT EXISTS payment_method_label VARCHAR(100),
      ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'approved',
      ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS rejected_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS reject_reason TEXT,
      ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id)
  `);
  await pool.query("ALTER TABLE payments ALTER COLUMN status SET DEFAULT 'approved'");
  await pool.query("UPDATE payments SET status = 'approved' WHERE status = 'confirmed' OR status IS NULL");
}

async function ensureMakerCheckerSchema() {
  await pool.query("ALTER TABLE loan_requests DROP CONSTRAINT IF EXISTS loan_requests_status_check");
  await pool.query("ALTER TABLE loan_requests DROP CONSTRAINT IF EXISTS loan_requests_workflow_status_check");
  await pool.query(`
    ALTER TABLE loan_requests
      ALTER COLUMN status TYPE VARCHAR(40) USING status::text,
      ADD COLUMN IF NOT EXISTS disbursement_method VARCHAR(30),
      ADD COLUMN IF NOT EXISTS borrower_bank_account VARCHAR(500),
      ADD COLUMN IF NOT EXISTS borrower_bank_qr TEXT,
      ADD COLUMN IF NOT EXISTS meeting_location VARCHAR(500),
      ADD COLUMN IF NOT EXISTS meeting_note TEXT,
      ADD COLUMN IF NOT EXISTS forwarded_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS forwarded_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS owner_decision_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS owner_decision_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS disbursed_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS disbursed_at TIMESTAMP WITH TIME ZONE
  `);
  await pool.query(`
    UPDATE loan_requests
    SET status = CASE status
      WHEN 'pending' THEN 'pending_co_review'
      WHEN 'approved' THEN 'disbursed'
      ELSE status
    END
    WHERE status IN ('pending', 'approved')
  `);
  await pool.query(`
    ALTER TABLE loan_requests
      ADD CONSTRAINT loan_requests_workflow_status_check
      CHECK (status IN (
        'pending_co_review',
        'pending_accountant_review',
        'pending_owner_approval',
        'accountant_approved',
        'owner_approved',
        'disbursed',
        'rejected',
        'cancelled'
      ))
  `);
  await pool.query(`
    ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS owner_verified_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS owner_verified_at TIMESTAMP WITH TIME ZONE
  `);
  await pool.query(`
    UPDATE payments SET status = 'pending_owner_verification' WHERE status = 'pending'
  `);
  await pool.query(`
    INSERT INTO settings (key, value, description)
    VALUES
      ('owner_bank_name', '""'::jsonb, 'Official bank name for customer repayments'),
      ('owner_bank_account_name', '""'::jsonb, 'Official bank account holder name for customer repayments'),
      ('owner_bank_account_number', '""'::jsonb, 'Official bank account number for customer repayments'),
      ('owner_bank_qr', '""'::jsonb, 'Official bank QR code image for customer repayments')
    ON CONFLICT (key) DO NOTHING
  `);
}

async function ensureCOSchema() {
  await pool.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS phone_number VARCHAR(30),
      ADD COLUMN IF NOT EXISTS phone VARCHAR(50),
      ADD COLUMN IF NOT EXISTS province VARCHAR(100),
      ADD COLUMN IF NOT EXISTS district VARCHAR(100),
      ADD COLUMN IF NOT EXISTS zone_area VARCHAR(120),
      ADD COLUMN IF NOT EXISTS capital_limit_usd NUMERIC(18,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS capital_limit_khr NUMERIC(18,2) DEFAULT 0,
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true
  `);
  await pool.query('ALTER TABLE borrowers ADD COLUMN IF NOT EXISTS co_id UUID REFERENCES users(id)');
  await pool.query(`
    ALTER TABLE loans
      ADD COLUMN IF NOT EXISTS co_id UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS reject_reason TEXT
  `);
  await pool.query('UPDATE borrowers SET co_id = created_by WHERE co_id IS NULL AND created_by IS NOT NULL');
  await pool.query('UPDATE loans SET co_id = created_by WHERE co_id IS NULL AND created_by IS NOT NULL');
  await pool.query(`
    CREATE TABLE IF NOT EXISTS capital_requests (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      co_id UUID NOT NULL REFERENCES users(id),
      amount_usd NUMERIC(18,2) NOT NULL DEFAULT 0,
      amount_khr NUMERIC(18,2) NOT NULL DEFAULT 0,
      purpose TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      reject_reason TEXT,
      decided_by UUID REFERENCES users(id),
      decided_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    ALTER TABLE capital_requests
      ADD COLUMN IF NOT EXISTS requested_by UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS accountant_id UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS branch_id UUID REFERENCES branches(id),
      ADD COLUMN IF NOT EXISTS target_co_id UUID REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS requested_by_role VARCHAR(30)
  `);
  await pool.query(`
    UPDATE capital_requests
    SET requested_by = COALESCE(requested_by, co_id),
        requested_by_role = COALESCE(requested_by_role, 'co')
    WHERE requested_by IS NULL OR requested_by_role IS NULL
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS daily_handovers (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      co_id UUID NOT NULL REFERENCES users(id),
      handover_date DATE NOT NULL DEFAULT CURRENT_DATE,
      amount_usd NUMERIC(18,2) NOT NULL DEFAULT 0,
      amount_khr NUMERIC(18,2) NOT NULL DEFAULT 0,
      notes TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      verified_by UUID REFERENCES users(id),
      verified_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function ensureNotificationsSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      borrower_id UUID REFERENCES borrowers(id) ON DELETE CASCADE,
      loan_id UUID REFERENCES loans(id) ON DELETE CASCADE,
      payment_date DATE,
      reminder_type VARCHAR(30),
      title_km TEXT NOT NULL,
      message_km TEXT NOT NULL,
      title_en TEXT NOT NULL,
      message_en TEXT NOT NULL,
      category VARCHAR(30) NOT NULL DEFAULT 'reminder',
      entity_type VARCHAR(30),
      entity_id UUID,
      target_path TEXT,
      is_read BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      read_at TIMESTAMP WITH TIME ZONE
    )
  `);
  await pool.query(`
    ALTER TABLE notifications
      ALTER COLUMN borrower_id DROP NOT NULL,
      ALTER COLUMN loan_id DROP NOT NULL,
      ALTER COLUMN payment_date DROP NOT NULL,
      ALTER COLUMN reminder_type DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS category VARCHAR(30) NOT NULL DEFAULT 'reminder',
      ADD COLUMN IF NOT EXISTS entity_type VARCHAR(30),
      ADD COLUMN IF NOT EXISTS entity_id UUID,
      ADD COLUMN IF NOT EXISTS target_path TEXT,
      DROP CONSTRAINT IF EXISTS notifications_loan_id_payment_date_reminder_type_key
  `);
  await pool.query(`
    UPDATE notifications
    SET entity_type = 'loan',
        entity_id = loan_id,
        target_path = 'customer-portal.html#repayment-schedule'
    WHERE reminder_type = 'reminder_3d'
      AND loan_id IS NOT NULL
      AND target_path IS NULL
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
      ON notifications(user_id, is_read, created_at DESC)
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_reminder_dedupe
      ON notifications(user_id, loan_id, payment_date, reminder_type)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_notifications_entity
      ON notifications(user_id, entity_type, entity_id)
  `);
}

function scheduleDailyRepaymentReminders() {
  const runReminderCheck = async () => {
    try {
      const created = await generateUpcomingRepaymentReminders();
      logger.info({ message: 'Daily repayment reminder check completed', created });
    } catch (err) {
      logger.error({ message: 'Daily repayment reminder check failed', error: err.message, stack: err.stack });
    }
  };

  runReminderCheck();
  const timer = setInterval(runReminderCheck, 24 * 60 * 60 * 1000);
  timer.unref();
}

async function startServer() {
  try {
    await ensureCustomerPortalSchema();
    await ensurePaymentsSchema();
    await ensureMakerCheckerSchema();
    await ensureCOSchema();
    await ensureNotificationsSchema();
    const server = app.listen(PORT,()=>{console.log(`Server running on port ${PORT}`);console.log(`Frontend: http://localhost:${PORT}`);logger.info(`Server started on port ${PORT}`)});
    scheduleDailyRepaymentReminders();
    server.on('error', async err => {
      logger.error({ message: 'Server listen failed', error: err.message, stack: err.stack, port: PORT });
      await pool.end();
      process.exitCode = 1;
    });
  } catch (err) {
    logger.error({ message: 'Server startup failed', error: err.message, stack: err.stack });
    process.exitCode = 1;
  }
}

startServer();
process.on('SIGTERM',async()=>{console.log('Shutting down...');await pool.end();process.exit(0)});




