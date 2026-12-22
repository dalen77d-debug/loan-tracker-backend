const express = require('express');
const router = express.Router();
const fs = require('fs').promises;
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool } = require('../config/database');
const { authenticate, JWT_SECRET } = require('../middleware/auth');
const authController = require('../controllers/authController');
const { changePasswordValidation } = require('../middleware/validation');
const paymentController = require('../controllers/paymentController');
const { getUsdToKhrRate, validateLoanRequest, MAX_DOCUMENT_LENGTH } = require('../services/loanRequestService');
const { generateUpcomingRepaymentReminders } = require('../services/repaymentReminderService');
const {
  listNotifications,
  markNotificationRead,
  markAllNotificationsRead,
  notifyUsers,
  getOwnerUserIds
} = require('../services/notificationService');
const logger = require('../utils/logger');
const ACTIVE_CO_ROLE = "LOWER(role) IN ('co', 'staff', 'credit_officer')";
const CO_ROLE_NAMES = ['co', 'staff', 'credit_officer'];

function roundMoney(amount, currency) {
  const num = Number(amount) || 0;
  return currency === 'KHR' ? Math.round(num) : Math.round(num * 100) / 100;
}

const NOTIFICATION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function removeCustomerAvatar(avatarUrl, userId) {
  const filename = String(avatarUrl || '').replace('/uploads/customer-avatars/', '');
  if (!filename || filename === avatarUrl || path.basename(filename) !== filename || !filename.startsWith(`${userId}-`)) return;
  try {
    await fs.unlink(path.join(__dirname, '..', 'uploads', 'customer-avatars', filename));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      logger.warn({ message: 'Unable to remove previous customer avatar', error: err.message, userId });
    }
  }
}

async function getCustomerContext(userId) {
  try {
    const userRes = await pool.query(
      'SELECT id, full_name, email, phone_number, province, address, avatar_url, borrower_id, role FROM users WHERE id = $1',
      [userId]
    );
    if (!userRes.rows.length) return null;

    const user = userRes.rows[0];
    const borrowerColumns = await pool.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'borrowers' AND column_name = 'user_id'`
    );
    const hasBorrowerUserId = borrowerColumns.rows.length > 0;
    const emailMatch = (parameter) => `
      (
        COALESCE(${parameter}, '') <> ''
        AND LOWER(COALESCE(b.email, '')) = LOWER(${parameter})
        AND NOT EXISTS (
          SELECT 1 FROM users u
          WHERE LOWER(COALESCE(u.email, '')) = LOWER(b.email)
            AND u.role IN ('owner', 'admin')
        )
      )`;
    const borrowerQuery = hasBorrowerUserId
      ? `SELECT b.* FROM borrowers b
         WHERE (b.user_id = $1::uuid OR ${emailMatch('$2')})
           AND ($3::uuid IS NULL OR b.id = $3)
         ORDER BY b.created_at DESC LIMIT 1`
      : `SELECT b.* FROM borrowers b
         WHERE ${emailMatch('$1')}
           AND ($2::uuid IS NULL OR b.id = $2)
         ORDER BY b.created_at DESC LIMIT 1`;
    const borrowerParams = hasBorrowerUserId
      ? [user.id, user.email || '', user.borrower_id || null]
      : [user.email || '', user.borrower_id || null];
    const borrowerRes = await pool.query(borrowerQuery, borrowerParams);
    const borrower = borrowerRes.rows[0] || null;

    await pool.query(
      'UPDATE users SET borrower_id = $1 WHERE id = $2',
      [borrower ? borrower.id : null, user.id]
    );

    return { user, borrower };
  } catch (err) {
    logger.error({ message: 'Failed to resolve customer context', error: err.message, stack: err.stack, userId });
    throw err;
  }
}

// Flat-Interest Monthly Schedule:
// Monthly Principal = Principal / Months
// Monthly Interest  = Principal * MonthlyRate
function buildFlatSchedule(loan, confirmedPayments, forceMonths = null) {
  const currency = loan.currency || 'USD';
  const principal = roundMoney(loan.principal_amount || loan.amount, currency);
  const rate = Number(loan.interest_rate) || 0;
  const ratePeriod = loan.rate_period || 'month';
  const start = new Date(loan.start_date || loan.loan_start_date);
  const due = new Date(loan.due_date);
  const diffDays = Math.max(1, Math.ceil((due - start) / (1000 * 60 * 60 * 24)));
  const months = forceMonths ? Number(forceMonths) : Math.max(1, Math.ceil(diffDays / 30));

  const monthlyRate = ratePeriod === 'year' ? (rate / 12) : rate;
  const monthlyPrincipal = roundMoney(principal / months, currency);
  const monthlyInterest = roundMoney(principal * (monthlyRate / 100), currency);

  let paidPool = roundMoney(
    (confirmedPayments || []).reduce((s, p) => s + Number(p.amount || 0), 0),
    currency
  );

  const totalScheduled = roundMoney(
    monthlyPrincipal * (months - 1) +
      roundMoney(principal - monthlyPrincipal * (months - 1), currency) +
      monthlyInterest * months,
    currency
  );

  let runningBalance = totalScheduled;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const rows = [];

  for (let i = 1; i <= months; i++) {
    const d = new Date(start);
    d.setMonth(d.getMonth() + i);
    if (!forceMonths && i === months && !isNaN(due.getTime())) d.setTime(due.getTime());

    const pPart = i === months
      ? roundMoney(principal - monthlyPrincipal * (months - 1), currency)
      : monthlyPrincipal;
    const iPart = monthlyInterest;
    const dueTotal = roundMoney(pPart + iPart, currency);

    let paid = 0;
    if (paidPool >= dueTotal) {
      paid = dueTotal;
      paidPool = roundMoney(paidPool - dueTotal, currency);
    } else if (paidPool > 0) {
      paid = paidPool;
      paidPool = 0;
    }

    const unpaid = Math.max(0, roundMoney(dueTotal - paid, currency));
    runningBalance = Math.max(0, roundMoney(runningBalance - dueTotal, currency));

    const checkDate = new Date(d);
    checkDate.setHours(0, 0, 0, 0);
    const daysDiff = Math.ceil((checkDate - today) / (1000 * 60 * 60 * 24));

    let status = 'upcoming';
    if (unpaid <= 0) status = 'paid';
    else if (daysDiff < 0 && loan.status !== 'pending') status = 'overdue';
    else if (daysDiff >= 0 && daysDiff <= 5 && loan.status !== 'pending') status = 'due_soon';

    rows.push({
      month_no: i,
      due_date: d.toISOString().slice(0, 10),
      days_diff: daysDiff,
      principal_due: pPart,
      interest_due: iPart,
      total_due: dueTotal,
      paid_amount: paid,
      unpaid_amount: unpaid,
      balance_after: runningBalance,
      status
    });
  }
  return rows;
}

// PUBLIC: Customer self-signup
router.post('/register', async (req, res) => {
  try {
    const { full_name, email, phone_number, password } = req.body;
    if (!email || !password) return res.status(400).json({ message: 'Email and password are required' });
    if (password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters' });

    const cleanEmail = email.trim().toLowerCase();
    const dup = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (dup.rows.length) return res.status(400).json({ message: 'Email already registered. Please log in.' });

    const bRes = await pool.query(
      `SELECT * FROM borrowers
       WHERE LOWER(COALESCE(email, '')) = $1
          OR ($2 <> '' AND phone_number = $2)
          OR ($3 <> '' AND LOWER(full_name) = LOWER($3))
       ORDER BY created_at DESC LIMIT 1`,
      [cleanEmail, (phone_number || '').trim(), (full_name || '').trim()]
    );

    const borrower = bRes.rows[0] || null;
    const displayName = (borrower && borrower.full_name) || (full_name || '').trim() || cleanEmail.split('@')[0];
    const username = cleanEmail.split('@')[0] + '_' + Math.floor(1000 + Math.random() * 9000);
    const hash = await bcrypt.hash(password, 10);

    const ins = await pool.query(
      `INSERT INTO users (username, full_name, email, password_hash, role, phone_number, borrower_id, is_active)
       VALUES ($1, $2, $3, $4, 'customer', $5, $6, true)
       RETURNING id, full_name, email, role, phone_number, borrower_id`,
      [username, displayName, cleanEmail, hash, (borrower && borrower.phone_number) || phone_number || null, borrower ? borrower.id : null]
    );

    const user = ins.rows[0];
    const token = jwt.sign(
      { userId: user.id, email: user.email, role: 'customer' },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.status(201).json({ success: true, token, user });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.use(authenticate);

router.get('/profile', async (req, res) => {
  if (req.user.role !== 'customer') {
    return res.status(403).json({ success: false, message: 'Customer access required', code: 'FORBIDDEN' });
  }
  try {
    const result = await pool.query(
      `SELECT id, full_name, email, phone_number, role, avatar_url, province, address
       FROM users WHERE id = $1`,
      [req.user.id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'User not found', code: 'USER_NOT_FOUND' });
    }
    const user = result.rows[0];
    res.json({ success: true, profile: user, data: user });
  } catch (err) {
    logger.error({ message: 'GET /api/customer/profile failed', error: err.message, stack: err.stack, userId: req.user.id });
    res.status(500).json({ success: false, message: 'Unable to load customer profile' });
  }
});

router.put('/profile', async (req, res) => {
  if (req.user.role !== 'customer') {
    return res.status(403).json({ success: false, message: 'Customer access required', code: 'FORBIDDEN' });
  }

  const body = req.body || {};
  const fullName = String(body.full_name || '').trim();
  const phoneNumber = String(body.phone_number || '').trim();
  const province = String(body.province || '').trim();
  const address = String(body.address || '').trim();
  if (fullName.length < 2 || fullName.length > 100) {
    return res.status(400).json({ success: false, message: 'Full name must be between 2 and 100 characters', code: 'INVALID_PROFILE' });
  }
  if (!/^[\d\s\-+()]{7,20}$/.test(phoneNumber)) {
    return res.status(400).json({ success: false, message: 'Please provide a valid phone number', code: 'INVALID_PROFILE' });
  }
  if (province.length > 100 || address.length > 500) {
    return res.status(400).json({ success: false, message: 'Province or address is too long', code: 'INVALID_PROFILE' });
  }

  let avatarUrl;
  let avatarImage;
  let avatarExtension;
  if (Object.prototype.hasOwnProperty.call(body, 'avatar_url')) {
    const value = body.avatar_url;
    if (value === null || value === '') {
      avatarUrl = null;
    } else {
      const match = typeof value === 'string'
        ? /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
        : null;
      if (!match) {
        return res.status(400).json({ success: false, message: 'Choose a JPG, PNG, or WebP image', code: 'INVALID_AVATAR' });
      }
      const image = Buffer.from(match[2], 'base64');
      const imageType = match[1];
      const validSignature = imageType === 'image/jpeg'
        ? image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff
        : imageType === 'image/png'
          ? image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          : image.toString('ascii', 0, 4) === 'RIFF' && image.toString('ascii', 8, 12) === 'WEBP';
      if (!image.length || image.length > 5 * 1024 * 1024) {
        return res.status(400).json({ success: false, message: 'Profile images must be 5 MB or smaller', code: 'AVATAR_TOO_LARGE' });
      }
      if (!validSignature || image.toString('base64') !== match[2]) {
        return res.status(400).json({ success: false, message: 'Choose a valid JPG, PNG, or WebP image', code: 'INVALID_AVATAR' });
      }
      avatarUrl = value;
      avatarImage = image;
      avatarExtension = imageType === 'image/jpeg' ? '.jpg' : imageType === 'image/png' ? '.png' : '.webp';
    }
  }

  let client;
  let uploadedAvatarPath;
  try {
    const context = await getCustomerContext(req.user.id);
    if (!context) {
      return res.status(404).json({ success: false, message: 'User not found', code: 'USER_NOT_FOUND' });
    }
    let uploadedAvatarUrl;
    if (avatarImage) {
      const avatarDirectory = path.join(__dirname, '..', 'uploads', 'customer-avatars');
      await fs.mkdir(avatarDirectory, { recursive: true });
      const filename = `${req.user.id}-${uuidv4()}${avatarExtension}`;
      uploadedAvatarPath = path.join(avatarDirectory, filename);
      await fs.writeFile(uploadedAvatarPath, avatarImage, { flag: 'wx' });
      uploadedAvatarUrl = `/uploads/customer-avatars/${filename}`;
    }
    client = await pool.connect();
    await client.query('BEGIN');
    const currentResult = await client.query(
      'SELECT id, full_name, phone_number, email, province, address, role, avatar_url FROM users WHERE id = $1 FOR UPDATE',
      [req.user.id]
    );
    if (!currentResult.rows.length || currentResult.rows[0].role !== 'customer') {
      await client.query('ROLLBACK');
      if (uploadedAvatarPath) {
        try {
          await fs.unlink(uploadedAvatarPath);
        } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') {
            logger.warn({ message: 'Unable to clean up rejected customer avatar upload', error: cleanupError.message, userId: req.user.id });
          }
        }
        uploadedAvatarPath = null;
      }
      return res.status(404).json({ success: false, message: 'Customer account not found', code: 'USER_NOT_FOUND' });
    }
    const current = currentResult.rows[0];
    const savedAvatar = avatarUrl === undefined ? current.avatar_url : avatarUrl === null ? null : uploadedAvatarUrl;
    const userResult = await client.query(
      `UPDATE users
       SET full_name = $1, phone_number = $2, phone = $2, province = $3, address = $4,
           avatar_url = $5, updated_at = NOW()
       WHERE id = $6
       RETURNING id, full_name, phone_number, email, province, address, role, avatar_url`,
      [fullName, phoneNumber, province || null, address || null, savedAvatar, req.user.id]
    );
    if (context.borrower) {
      await client.query(
        `UPDATE borrowers
         SET full_name = $1, phone_number = $2, address = $3, updated_at = NOW()
         WHERE id = $4`,
        [fullName, phoneNumber, address || null, context.borrower.id]
      );
    }
    await client.query('COMMIT');
    if (current.avatar_url && current.avatar_url !== savedAvatar) {
      await removeCustomerAvatar(current.avatar_url, req.user.id);
    }
    uploadedAvatarPath = null;
    res.json({
      success: true,
      message: 'Profile updated successfully',
      profile: userResult.rows[0],
      data: userResult.rows[0]
    });
  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        logger.error({ message: 'Customer profile rollback failed', error: rollbackError.message, userId: req.user.id });
      }
    }
    if (uploadedAvatarPath) {
      try {
        await fs.unlink(uploadedAvatarPath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          logger.warn({ message: 'Unable to clean up failed customer avatar upload', error: cleanupError.message, userId: req.user.id });
        }
      }
    }
    logger.error({ message: 'PUT /api/customer/profile failed', error: err.message, stack: err.stack, userId: req.user.id });
    res.status(500).json({ success: false, message: 'Unable to update customer profile' });
  } finally {
    if (client) client.release();
  }
});

router.put('/change-password', changePasswordValidation, authController.changePassword);

router.get('/cos', async (req, res) => {
  try {
    const province = String(req.query.province || '').trim();
    const district = String(req.query.district || '').trim();
    const result = await pool.query(
      `SELECT id, full_name, COALESCE(NULLIF(phone_number, ''), NULLIF(phone, ''), '') AS phone, province, district
       FROM users
       WHERE ${ACTIVE_CO_ROLE} AND is_active = true
         AND (
           ($1 = '' AND $2 = '')
           OR ($1 <> '' AND EXISTS (
             SELECT 1
             FROM unnest(string_to_array($1, '/')) AS province_parts(part)
             WHERE BTRIM(part) <> ''
               AND COALESCE(province, '') ILIKE '%' || BTRIM(part) || '%'
           ))
           OR ($2 <> '' AND district ILIKE '%' || $2 || '%')
         )
       ORDER BY
         CASE
           WHEN $1 <> '' AND $2 <> ''
             AND (
               LOWER(BTRIM(province)) = LOWER($1)
               OR EXISTS (
                 SELECT 1
                 FROM unnest(string_to_array($1, '/')) AS requested_provinces(part)
                 CROSS JOIN unnest(string_to_array(COALESCE(province, ''), '/')) AS stored_provinces(part)
                 WHERE BTRIM(requested_provinces.part) <> ''
                   AND BTRIM(stored_provinces.part) <> ''
                   AND LOWER(BTRIM(requested_provinces.part)) = LOWER(BTRIM(stored_provinces.part))
               )
             )
             AND LOWER(BTRIM(district)) = LOWER($2) THEN 0
           WHEN $1 <> '' AND EXISTS (
             SELECT 1
             FROM unnest(string_to_array($1, '/')) AS province_parts(part)
             WHERE BTRIM(part) <> ''
               AND COALESCE(province, '') ILIKE '%' || BTRIM(part) || '%'
           ) THEN 1
           WHEN $2 <> '' AND LOWER(BTRIM(district)) = LOWER($2) THEN 2
           ELSE 3
         END,
         full_name`,
      [province, district]
    );
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('GET /api/customer/cos error:', err);
    res.status(500).json({ success: false, message: err.message || 'Unable to load credit officers' });
  }
});

// CO / Owner creates customer login
router.post('/create-account', async (req, res) => {
  try {
    if (!['owner', 'admin', 'co'].includes((req.user || {}).role)) {
      return res.status(403).json({ message: 'Only Owner or CO can create customer accounts' });
    }
    const { borrower_id, borrower_email, borrower_name, email, password } = req.body;
    if (!email || !password) return res.status(400).json({ message: 'Email and password are required' });

    let bRes = { rows: [] };
    if (borrower_id) bRes = await pool.query('SELECT * FROM borrowers WHERE id::text = $1::text', [String(borrower_id)]);
    if (!bRes.rows.length && borrower_email) bRes = await pool.query('SELECT * FROM borrowers WHERE LOWER(email) = LOWER($1) LIMIT 1', [borrower_email.trim()]);
    if (!bRes.rows.length && borrower_name) bRes = await pool.query('SELECT * FROM borrowers WHERE LOWER(full_name) = LOWER($1) LIMIT 1', [borrower_name.trim()]);

    const borrower = bRes.rows[0];
    if (!borrower) return res.status(404).json({ message: 'Borrower not found' });

    const cleanEmail = email.trim().toLowerCase();
    const dup = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1', [cleanEmail]);
    if (dup.rows.length) return res.status(400).json({ message: 'Email already exists' });

    const username = cleanEmail.split('@')[0] + '_' + Math.floor(1000 + Math.random() * 9000);
    const hash = await bcrypt.hash(password, 10);
    const ins = await pool.query(
      `INSERT INTO users (username, full_name, email, password_hash, role, phone_number, borrower_id, is_active)
       VALUES ($1, $2, $3, $4, 'customer', $5, $6, true)
       RETURNING id, full_name, email, role, borrower_id`,
      [username, borrower.full_name, cleanEmail, hash, borrower.phone_number || null, borrower.id]
    );

    res.status(201).json({ success: true, message: `Created account for ${borrower.full_name}`, data: ins.rows[0] });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// READ-ONLY Customer Portal Data (strictly scoped to logged-in borrower)
router.get('/me', async (req, res) => {
  try {
    const context = await getCustomerContext(req.user.id);
    if (!context) return res.status(404).json({ success: false, message: 'User not found' });
    const { user, borrower } = context;
    const bankSettings = await pool.query(
      `SELECT key, value FROM settings
       WHERE key IN ('owner_bank_name', 'owner_bank_account_name', 'owner_bank_account_number', 'owner_bank_qr')`
    );
    const paymentInstructions = Object.fromEntries(bankSettings.rows.map(setting => [setting.key, setting.value]));
    let unreadNotificationsCount = 0;

    if (!borrower) {
      return res.json({
        success: true,
        user: req.user,
        profile: user,
        borrower: null,
        loans: [],
        payment_instructions: paymentInstructions,
        unread_notifications_count: unreadNotificationsCount
      });
    }

    if (req.user.role === 'customer') {
      await generateUpcomingRepaymentReminders(req.user.id);
      const unreadResult = await pool.query(
        'SELECT COUNT(*)::integer AS unread_count FROM notifications WHERE user_id = $1 AND is_read = false',
        [req.user.id]
      );
      unreadNotificationsCount = unreadResult.rows[0].unread_count;
    }

    const loansRes = await pool.query(`
      SELECT l.*, b.full_name AS borrower_name, b.phone_number AS borrower_phone,
        u.full_name AS co_name, u.phone_number AS co_phone, u.email AS co_email
      FROM loans l
      JOIN borrowers b ON b.id = l.borrower_id
      LEFT JOIN users u ON u.id = COALESCE(l.co_id, l.created_by)
      WHERE l.borrower_id = $1
      ORDER BY l.created_at DESC
    `, [borrower.id]);

    const upcomingSchedulesRes = await pool.query(
      `SELECT ps.loan_id, ps.payment_date AS due_date,
              ps.principal_amount AS principal_due, ps.interest_amount AS interest_due,
              ps.total_amount AS total_due, ps.remaining_amount AS unpaid_amount,
              ps.status
       FROM payment_schedules ps
       JOIN loans l ON l.id = ps.loan_id
       WHERE l.borrower_id = $1
         AND l.status = 'active'
         AND ps.payment_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '3 days'
         AND ps.status IN ('pending', 'unpaid', 'scheduled', 'due_soon', 'partially_paid')
         AND ps.remaining_amount > 0
       ORDER BY ps.payment_date, l.loan_id`,
      [borrower.id]
    );
    const reminderSchedulesByLoan = new Map();
    upcomingSchedulesRes.rows.forEach(payment => {
      const payments = reminderSchedulesByLoan.get(payment.loan_id) || [];
      payments.push(payment);
      reminderSchedulesByLoan.set(payment.loan_id, payments);
    });

    const loans = [];
    for (const row of loansRes.rows) {
      const payRes = await pool.query(
        `SELECT id, payment_id, amount, payment_date,
                COALESCE(payment_method_label, payment_method) AS payment_method,
                COALESCE(notes, note) AS note,
                COALESCE(reference_number, transaction_ref) AS transaction_ref,
                COALESCE(NULLIF(receipt_image, ''), NULLIF(proof_image, '')) AS receipt_image,
                COALESCE(status, 'approved') AS status
         FROM payments
         WHERE loan_id = $1 AND COALESCE(is_reversed, false) = false
         ORDER BY payment_date DESC, created_at DESC`,
        [row.id]
      );

      const confirmedPayments = payRes.rows.filter(p => ['approved', 'confirmed', 'VERIFIED'].includes(p.status));
      const currency = row.currency || 'USD';
      const principal = roundMoney(row.principal_amount || row.amount, currency);
      const schedule = buildFlatSchedule(row, confirmedPayments);
      const schedule12 = buildFlatSchedule(row, confirmedPayments, 12);

      const totalToRepay = roundMoney(schedule.reduce((s, r) => s + r.total_due, 0), currency);
      const totalPaid = roundMoney(confirmedPayments.reduce((s, p) => s + Number(p.amount || 0), 0), currency);
      const remaining = Math.max(0, roundMoney(totalToRepay - totalPaid, currency));
      const reminderSchedule = reminderSchedulesByLoan.get(row.id) || [];
      if (!reminderSchedule.length && row.status === 'active') {
        const dueDate = String(row.due_date).slice(0, 10);
        const fallbackDue = schedule.find(item =>
          item.due_date === dueDate
          && item.days_diff >= 0
          && item.days_diff <= 3
          && item.unpaid_amount > 0
        );
        if (fallbackDue) reminderSchedule.push(fallbackDue);
      }

      loans.push({
        id: row.id,
        loan_code: row.loan_code || row.loan_id,
        borrower_name: row.borrower_name,
        co_name: row.co_name || 'Credit Officer',
        co_phone: row.co_phone || '012 345 678',
        co_email: row.co_email || '',
        currency,
        principal,
        interest_rate: Number(row.interest_rate) || 0,
        rate_period: row.rate_period || 'month',
        total_to_repay: totalToRepay,
        total_paid: totalPaid,
        remaining,
        start_date: row.start_date || row.loan_start_date,
        due_date: row.due_date,
        status: row.status,
        schedule,
        schedule_12m: schedule12,
        reminder_schedule: reminderSchedule,
        payments: payRes.rows
      });
    }

    const payoffReqRes = await pool.query(
      `SELECT id, loan_id, request_type, selected_date, calculated_amount,
              status, rejection_reason, payment_status, transaction_ref,
              payment_note, payment_submitted_at, payment_confirmed_at,
              payment_id, created_at, updated_at
       FROM customer_payoff_requests
       WHERE borrower_id = $1::uuid
       ORDER BY created_at DESC`,
      [borrower.id]
    );
    const payoffRequests = payoffReqRes.rows;

    res.json({
      success: true,
      user: req.user,
      profile: user,
      borrower,
      loans,
      payoff_requests: payoffRequests,
      payment_instructions: paymentInstructions,
      unread_notifications_count: unreadNotificationsCount
    });
  } catch (err) {
    console.error('GET /api/customer/me error:', err);
    logger.error({ message: 'Customer portal /me failed', error: err.message, stack: err.stack, userId: req.user?.id });
    res.status(500).json({ success: false, message: 'Unable to load customer portal data' });
  }
});

router.post('/payoff-requests', async (req, res) => {
  try {
    const context = await getCustomerContext(req.user.id);
    if (!context?.borrower) {
      return res.status(404).json({ success: false, message: 'Borrower profile not found' });
    }

    const requestType = String(req.body.request_type || '');
    const loanId = String(req.body.loan_id || '');
    const selectedDate = String(req.body.selected_date || '');
    const calculatedAmount = Number(req.body.calculated_amount);
    if (!['early_payoff', 'interest_only'].includes(requestType)) {
      return res.status(400).json({ success: false, message: 'Unsupported payoff request type' });
    }
    if (!loanId || !/^\d{4}-\d{2}-\d{2}$/.test(selectedDate) || !Number.isFinite(calculatedAmount) || calculatedAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Loan, date, and calculated amount are required' });
    }

    const loanResult = await pool.query(
      `SELECT l.id, l.loan_id, l.loan_code, l.status, l.co_id,
              l.branch_id, b.branch_id AS borrower_branch_id
       FROM loans l
       JOIN borrowers b ON b.id = l.borrower_id
       WHERE l.id = $1::uuid AND l.borrower_id = $2::uuid AND l.status = 'active'
       LIMIT 1`,
      [loanId, context.borrower.id]
    );
    if (!loanResult.rows.length) {
      return res.status(404).json({ success: false, message: 'Active loan not found' });
    }

    const loan = loanResult.rows[0];
    const requestResult = await pool.query(
      `INSERT INTO customer_payoff_requests
         (customer_id, borrower_id, loan_id, request_type, selected_date, calculated_amount, status)
       VALUES ($1,$2,$3,$4,$5,$6,'pending')
       RETURNING id`,
      [req.user.id, context.borrower.id, loan.id, requestType, selectedDate, calculatedAmount]
    );
    const payoffRequestId = requestResult.rows[0].id;
    const branchId = loan.branch_id || loan.borrower_branch_id;
    const coTargetIds = loan.co_id ? [loan.co_id] : [];
    const accountantTargetIds = [];
    if (branchId) {
      const accountantResult = await pool.query(
        `SELECT id FROM users
         WHERE LOWER(role) = 'accountant' AND branch_id = $1::uuid
           AND COALESCE(is_active, true) = true`,
        [branchId]
      );
      accountantTargetIds.push(...accountantResult.rows.map(row => row.id));
    }
    if (!coTargetIds.length && !accountantTargetIds.length) {
      coTargetIds.push(...await getOwnerUserIds(pool));
    }

    const loanCode = loan.loan_code || loan.loan_id;
    const isEarlyPayoff = requestType === 'early_payoff';
    const titleKm = isEarlyPayoff ? 'សំណើបង់ផ្ដាច់មុនកាលកំណត់' : 'សំណើបង់តែការប្រាក់';
    const titleEn = isEarlyPayoff ? 'Early Payoff Request' : 'Interest-Only Request';
    const messageKm = `សំណើ ${loanCode}៖ ${isEarlyPayoff ? 'បង់ផ្ដាច់' : 'បង់តែការប្រាក់'} ចំនួន $${calculatedAmount.toFixed(2)} នៅថ្ងៃទី ${selectedDate}`;
    const messageEn = `Request for ${loanCode}: ${isEarlyPayoff ? 'early payoff' : 'interest-only'} of $${calculatedAmount.toFixed(2)} on ${selectedDate}`;

    const notification = {
      category: 'loan',
      titleKm,
      messageKm,
      titleEn,
      messageEn,
      borrowerId: context.borrower.id,
      loanId: loan.id,
      entityType: 'payoff_request',
      entityId: payoffRequestId
    };
    await notifyUsers(pool, coTargetIds, {
      ...notification,
      targetPath: `loans.html#payoff-requests&request=${payoffRequestId}`
    });
    await notifyUsers(pool, accountantTargetIds, {
      ...notification,
      targetPath: `accountant-dashboard.html#payoff-requests&request=${payoffRequestId}`
    });

    return res.status(200).json({
      success: true,
      message: isEarlyPayoff ? 'Early payoff request submitted' : 'Interest-only request submitted'
    });
  } catch (err) {
    console.error('POST /api/customer/payoff-requests error:', err);
    logger.error({
      message: 'Customer payoff request failed',
      error: err.message,
      stack: err.stack,
      userId: req.user?.id
    });
    return res.status(500).json({ success: false, message: err.message || 'Unable to submit payoff request' });
  }
});

// Customer submits payment proof for an approved early_payoff or interest_only request
router.post('/payoff-requests/:id/submit-payment', async (req, res) => {
  try {
    const context = await getCustomerContext(req.user.id);
    if (!context?.borrower) {
      return res.status(404).json({ success: false, message: 'Borrower profile not found' });
    }

    const paymentProof = String(req.body.payment_proof || '').trim();
    const transactionRef = String(req.body.transaction_ref || '').trim().slice(0, 120) || null;
    const paymentNote = String(req.body.note || '').trim().slice(0, 1000) || null;

    if (!paymentProof) {
      return res.status(400).json({ success: false, message: 'Payment slip / screenshot is required' });
    }
    if (paymentProof.length > 7 * 1024 * 1024) {
      return res.status(400).json({ success: false, message: 'Payment slip image is too large (max 5MB)' });
    }
    if (!/^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(paymentProof)) {
      return res.status(400).json({ success: false, message: 'Invalid image format. Please upload PNG, JPG, or WEBP.' });
    }

    const reqRes = await pool.query(
      `SELECT p.*, l.loan_id AS loan_code, l.co_id, l.branch_id, b.branch_id AS borrower_branch_id
       FROM customer_payoff_requests p
       JOIN loans l ON l.id = p.loan_id
       JOIN borrowers b ON b.id = p.borrower_id
       WHERE p.id = $1::uuid AND p.customer_id = $2::uuid
       LIMIT 1`,
      [req.params.id, req.user.id]
    );
    const payoffReq = reqRes.rows[0];
    if (!payoffReq) {
      return res.status(404).json({ success: false, message: 'Payoff request not found' });
    }
    if (payoffReq.status !== 'approved') {
      return res.status(400).json({ success: false, message: 'This request has not been approved yet' });
    }
    if (payoffReq.payment_status === 'confirmed') {
      return res.status(409).json({ success: false, message: 'Payment for this request is already confirmed' });
    }

    const updated = await pool.query(
      `UPDATE customer_payoff_requests
       SET payment_status = 'pending_verification',
           payment_proof = $1,
           transaction_ref = $2,
           payment_note = $3,
           payment_submitted_at = NOW(),
           updated_at = NOW()
       WHERE id = $4::uuid
       RETURNING id, loan_id, request_type, selected_date, calculated_amount,
                 status, payment_status, transaction_ref, payment_note,
                 payment_submitted_at, payment_confirmed_at, payment_id`,
      [paymentProof, transactionRef, paymentNote, payoffReq.id]
    );

    const branchId = payoffReq.branch_id || payoffReq.borrower_branch_id;
    const coTargetIds = payoffReq.co_id ? [payoffReq.co_id] : [];
    const accountantTargetIds = [];
    if (branchId) {
      const accountantResult = await pool.query(
        `SELECT id FROM users
         WHERE LOWER(role) = 'accountant' AND branch_id = $1::uuid
           AND COALESCE(is_active, true) = true`,
        [branchId]
      );
      accountantTargetIds.push(...accountantResult.rows.map(row => row.id));
    }
    if (!coTargetIds.length && !accountantTargetIds.length) {
      coTargetIds.push(...await getOwnerUserIds(pool));
    }

    const isEarly = payoffReq.request_type === 'early_payoff';
    const amountNum = Number(payoffReq.calculated_amount || 0);
    const notification = {
      category: 'payment',
      titleKm: 'អតិថិជនបានបញ្ជូនបង្កាន់ដៃបង់ប្រាក់',
      messageKm: `កម្ចី ${payoffReq.loan_code}៖ បានបង់ប្រាក់${isEarly ? 'បង់ផ្ដាច់' : 'បង់តែការប្រាក់'} $${amountNum.toFixed(2)} — សូមពិនិត្យបញ្ជាក់`,
      titleEn: 'Customer Submitted Payoff Payment Proof',
      messageEn: `Loan ${payoffReq.loan_code}: submitted $${amountNum.toFixed(2)} for ${isEarly ? 'early payoff' : 'interest-only'} — awaiting verification`,
      borrowerId: context.borrower.id,
      loanId: payoffReq.loan_id,
      entityType: 'payoff_request',
      entityId: payoffReq.id
    };

    await notifyUsers(pool, coTargetIds, {
      ...notification,
      targetPath: `loans.html#payoff-requests&request=${payoffReq.id}`
    });
    await notifyUsers(pool, accountantTargetIds, {
      ...notification,
      targetPath: `accountant-dashboard.html#payoff-requests&request=${payoffReq.id}`
    });

    return res.json({
      success: true,
      message: 'Payment proof submitted for verification',
      data: updated.rows[0]
    });
  } catch (err) {
    console.error('POST /api/customer/payoff-requests/:id/submit-payment error:', err);
    logger.error({
      message: 'Payoff payment proof submission failed',
      error: err.message,
      stack: err.stack,
      userId: req.user?.id
    });
    return res.status(500).json({ success: false, message: err.message || 'Unable to submit payment proof' });
  }
});

router.get('/notifications', async (req, res) => {
  try {
    if (['customer', 'borrower'].includes(String(req.user.role || '').toLowerCase())) {
      await generateUpcomingRepaymentReminders(req.user.id);
    }
    const result = await listNotifications(req.user.id);
    res.json({
      success: true,
      notifications: result.notifications,
      data: result.notifications,
      unread_count: result.unread_count
    });
  } catch (err) {
    logger.error({ message: 'Notifications lookup failed', error: err.message, stack: err.stack, userId: req.user?.id });
    res.status(500).json({ success: false, message: 'Unable to load notifications' });
  }
});

router.patch('/notifications/:id/read', async (req, res) => {
  if (!NOTIFICATION_UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ success: false, message: 'Invalid notification ID' });
  }
  try {
    const result = await markNotificationRead(req.user.id, req.params.id);
    if (!result) return res.status(404).json({ success: false, message: 'Notification not found' });
    res.json({ success: true, data: result });
  } catch (err) {
    logger.error({ message: 'Notification update failed', error: err.message, stack: err.stack, userId: req.user?.id });
    res.status(500).json({ success: false, message: 'Unable to update notification' });
  }
});

router.post('/notifications/read-all', async (req, res) => {
  try {
    const updated = await markAllNotificationsRead(req.user.id);
    res.json({ success: true, updated });
  } catch (err) {
    logger.error({ message: 'Mark all notifications read failed', error: err.message, stack: err.stack, userId: req.user?.id });
    res.status(500).json({ success: false, message: 'Unable to update notifications' });
  }
});

router.get('/loan-requests', async (req, res) => {
  try {
    let query;
    let params;
    if (req.user.role === 'customer') {
      query = `SELECT id, request_id, full_name, COALESCE(amount, requested_amount) AS amount,
                      currency, term_months, purpose, reason, notes, phone_number,
                      borrow_date, repayment_date, tier_level, id_card_number,
                      collateral_type, guarantor_name, guarantor_phone, guarantor_id_card_number,
                      customer_province, customer_district,
                      status, created_at, reviewed_at
               FROM loan_requests
               WHERE user_id = $1
               ORDER BY created_at DESC`;
      params = [req.user.id];
    } else if (['owner', 'admin'].includes(req.user.role)) {
      query = `SELECT lr.*, u.full_name AS customer_name, u.email AS customer_email,
                      u.phone_number AS customer_phone
               FROM loan_requests lr
               JOIN users u ON u.id = lr.user_id
               ORDER BY lr.created_at DESC`;
      params = [];
    } else if (CO_ROLE_NAMES.includes(req.user.role)) {
      query = `SELECT lr.*, u.full_name AS customer_name, u.email AS customer_email,
                      u.phone_number AS customer_phone
               FROM loan_requests lr
               JOIN users u ON u.id = lr.user_id
               WHERE (lr.assigned_to = $1 OR lr.assigned_co_id = $1)
               ORDER BY lr.created_at DESC`;
      params = [req.user.id];
    } else {
      return res.status(403).json({ message: 'Loan request access denied' });
    }

    const requests = await pool.query(query, params);
    res.json({ success: true, data: requests.rows });
  } catch (err) {
    logger.error({ message: 'Customer loan request lookup failed', error: err.message, stack: err.stack, userId: req.user?.id });
    res.status(500).json({ success: false, message: 'Unable to load loan requests' });
  }
});

router.post('/loan-requests', async (req, res) => {
  try {
    if (req.user.role !== 'customer') {
      return res.status(403).json({ message: 'Customer access required' });
    }

    const usdToKhrRate = await getUsdToKhrRate((...args) => pool.query(...args));
    const validation = validateLoanRequest(req.body || {}, usdToKhrRate);
    if (validation.error) return res.status(400).json({ success: false, message: validation.error, code: 'INVALID_LOAN_REQUEST' });

    const requestedAmount = validation.amount;
    const termMonths = Number(req.body.term_months ?? req.body.duration);
    const currency = validation.currency;
    const purpose = validation.reason;
    const notes = String(req.body.notes || '').trim();
    const phoneNumber = validation.phoneNumber;
    const customerProvince = String(req.body.customer_province || '').trim();
    const customerDistrict = String(req.body.customer_district || '').trim();
    const assignedCoId = req.body.assigned_co_id || null;

    if (!Number.isInteger(termMonths) || termMonths < 1 || termMonths > 120) {
      return res.status(400).json({ message: 'Loan term must be between 1 and 120 months' });
    }
    if (customerProvince.length > 100 || customerDistrict.length > 100) {
      return res.status(400).json({ message: 'Province and district must be 100 characters or fewer' });
    }
    if (assignedCoId) {
      const coResult = await pool.query(
        `SELECT id FROM users WHERE id = $1 AND ${ACTIVE_CO_ROLE} AND is_active = true`,
        [assignedCoId]
      );
      if (!coResult.rows.length) {
        return res.status(400).json({ success: false, message: 'Selected credit officer is unavailable' });
      }
    }

    const context = await getCustomerContext(req.user.id);
    if (!context) return res.status(404).json({ message: 'Customer account not found' });

    let branchId = null;
    if (customerProvince) {
      const branchResult = await pool.query(
        `SELECT id
         FROM branches
         WHERE is_active = true
           AND (
             LOWER(BTRIM(province_km)) = LOWER(BTRIM($1))
             OR LOWER(BTRIM(province_en)) = LOWER(BTRIM($1))
             OR LOWER(BTRIM($1)) LIKE '%' || LOWER(BTRIM(province_km)) || '%'
             OR LOWER(BTRIM($1)) LIKE '%' || LOWER(BTRIM(province_en)) || '%'
           )
         ORDER BY
           CASE
             WHEN LOWER(BTRIM(province_km)) = LOWER(BTRIM($1))
               OR LOWER(BTRIM(province_en)) = LOWER(BTRIM($1)) THEN 0
             ELSE 1
           END
         LIMIT 1`,
        [customerProvince]
      );
      branchId = branchResult.rows[0]?.id || null;
    }
    if (!branchId && !customerProvince) {
      branchId = context.borrower?.branch_id || null;
    }
    if (!branchId) {
      return res.status(400).json({
        success: false,
        message: 'Please select a supported province/branch for your loan request'
      });
    }
    const accountantResult = await pool.query(
      `SELECT u.id
       FROM users u
       WHERE u.branch_id = $1
         AND LOWER(u.role) = 'accountant'
         AND COALESCE(u.is_active, true) = true
       ORDER BY u.created_at
       LIMIT 1`,
      [branchId]
    );
    const assignedAccountantId = accountantResult.rows[0]?.id || null;
    if (!assignedAccountantId) {
      return res.status(400).json({
        success: false,
        message: 'No active Accountant is assigned to this province/branch'
      });
    }

    let autoAssignedCoId = null;
    if (!assignedCoId && (customerProvince || customerDistrict)) {
      const matchingCo = await pool.query(
        `SELECT id
         FROM users
         WHERE ${ACTIVE_CO_ROLE} AND is_active = true
           AND (($1 <> '' AND EXISTS (
                 SELECT 1
                 FROM unnest(string_to_array($1, '/')) AS province_parts(part)
                 WHERE BTRIM(part) <> ''
                   AND COALESCE(province, '') ILIKE '%' || BTRIM(part) || '%'
               ))
             OR ($2 <> '' AND district ILIKE '%' || $2 || '%'))
         ORDER BY
           CASE
             WHEN $1 <> '' AND $2 <> ''
               AND (
                 LOWER(BTRIM(province)) = LOWER($1)
                 OR EXISTS (
                   SELECT 1
                   FROM unnest(string_to_array($1, '/')) AS requested_provinces(part)
                   CROSS JOIN unnest(string_to_array(COALESCE(province, ''), '/')) AS stored_provinces(part)
                   WHERE BTRIM(requested_provinces.part) <> ''
                     AND BTRIM(stored_provinces.part) <> ''
                     AND LOWER(BTRIM(requested_provinces.part)) = LOWER(BTRIM(stored_provinces.part))
                 )
               )
               AND LOWER(BTRIM(district)) = LOWER($2) THEN 0
             WHEN $1 <> '' AND EXISTS (
               SELECT 1
               FROM unnest(string_to_array($1, '/')) AS province_parts(part)
               WHERE BTRIM(part) <> ''
                 AND COALESCE(province, '') ILIKE '%' || BTRIM(part) || '%'
             ) THEN 1
             WHEN $2 <> '' AND LOWER(BTRIM(district)) = LOWER($2) THEN 2
             ELSE 3
           END,
           full_name
         LIMIT 1`,
        [customerProvince, customerDistrict]
      );
      autoAssignedCoId = matchingCo.rows[0]?.id || null;
    }
    const assignedTo = assignedCoId || autoAssignedCoId ||
      (!customerProvince && !customerDistrict && context.borrower ? context.borrower.co_id : null);
    const assignedCoField = assignedTo;
    const disbursementMethod = String(req.body.disbursement_method || '').trim();
    const borrowerBankAccount = String(req.body.borrower_bank_account || '').trim();
    const borrowerBankQr = String(req.body.borrower_bank_qr || '').trim();
    const meetingLocation = String(req.body.meeting_location || '').trim();
    const meetingNote = String(req.body.meeting_note || '').trim();

    if (!['digital_qr', 'in_person'].includes(disbursementMethod)) {
      return res.status(400).json({ success: false, message: 'Please select a disbursement method' });
    }
    if (disbursementMethod === 'digital_qr') {
      if (!borrowerBankAccount && !borrowerBankQr) {
        return res.status(400).json({ success: false, message: 'A borrower bank account or QR code is required for digital disbursement' });
      }
      if (borrowerBankAccount.length > 500) {
        return res.status(400).json({ success: false, message: 'Borrower bank account details must be 500 characters or fewer' });
      }
      if (borrowerBankQr && (
        borrowerBankQr.length > MAX_DOCUMENT_LENGTH
        || !/^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(borrowerBankQr)
      )) {
        return res.status(400).json({ success: false, message: 'Borrower QR code must be a PNG, JPEG, or WebP image under 10 MB' });
      }
    } else {
      if (!meetingLocation || meetingLocation.length > 500) {
        return res.status(400).json({ success: false, message: 'A meeting location of 500 characters or fewer is required for in-person disbursement' });
      }
      if (meetingNote.length > 2000) {
        return res.status(400).json({ success: false, message: 'Meeting notes must be 2000 characters or fewer' });
      }
    }
    const requestId = 'LR-' + Math.floor(100000 + Math.random() * 900000);
    const client = await pool.connect();
    let inserted;
    try {
      await client.query('BEGIN');
      inserted = await client.query(
        `INSERT INTO loan_requests
           (request_id, user_id, borrower_id, assigned_to, assigned_co_id, full_name, amount, requested_amount,
            currency, term_months, purpose, reason, notes, phone_number, customer_province, customer_district,
            borrow_date, repayment_date, tier_level, id_card_number, id_card_doc, birth_certificate_doc,
            collateral_type, collateral_doc, guarantor_name, guarantor_phone, guarantor_id_card_number,
            guarantor_id_card_doc, disbursement_method, borrower_bank_account, borrower_bank_qr,
            meeting_location, meeting_note, assigned_accountant_id, branch_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $10, $11, $12, $13, $14,
                 $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31,
                  $32, $33, 'pending_accountant_review')
         RETURNING id, request_id, full_name, amount,
                   COALESCE(amount, requested_amount) AS requested_amount,
                   currency, term_months, purpose, reason, phone_number, borrow_date, repayment_date, tier_level,
                   id_card_number, collateral_type, guarantor_name, guarantor_phone, guarantor_id_card_number,
                   customer_province, customer_district, disbursement_method, status, created_at`,
        [
          requestId,
          context.user.id,
          context.borrower ? context.borrower.id : null,
          assignedTo,
          assignedCoField,
          validation.fullName,
          requestedAmount,
          currency,
          termMonths,
          purpose,
          notes || null,
          phoneNumber,
          customerProvince || null,
          customerDistrict || null,
          validation.borrowDate,
          validation.repaymentDate,
          validation.tier,
          validation.idCardNumber || null,
          validation.idCardDoc || null,
          req.body.birth_certificate_doc || null,
          String(req.body.collateral_type || '').trim() || null,
          req.body.collateral_doc || null,
          String(req.body.guarantor_name || '').trim() || null,
          String(req.body.guarantor_phone || '').trim() || null,
          validation.guarantorIdCardNumber || null,
          req.body.guarantor_id_card_doc || null,
          disbursementMethod,
          borrowerBankAccount || null,
          borrowerBankQr || null,
          meetingLocation || null,
          meetingNote || null,
          assignedAccountantId,
          branchId
        ]
      );
      if (assignedAccountantId) {
        await notifyUsers(client, [assignedAccountantId], {
          category: 'loan_request',
          titleKm: 'មានសំណើកម្ចីថ្មី',
          messageKm: `អតិថិជន ${validation.fullName} បានដាក់សំណើ ${requestId}។`,
          titleEn: 'New loan request',
          messageEn: `${validation.fullName} submitted request ${requestId}.`,
          entityType: 'loan_request',
          entityId: inserted.rows[0].id,
          targetPath: 'accountant-dashboard.html#loan-requests'
        });
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    res.status(201).json({
      success: true,
      message: 'Loan request submitted successfully',
      data: inserted.rows[0]
    });
  } catch (err) {
    logger.error({ message: 'Customer loan request creation failed', error: err.message, stack: err.stack, userId: req.user?.id });
    res.status(500).json({ success: false, message: 'Unable to submit loan request' });
  }
});

// Customer submits transfer proof for Owner verification before CO approval.
router.post('/repay', async (req, res) => {
  try {
    if (req.user.role !== 'customer') {
      return res.status(403).json({ success: false, message: 'Customer access required' });
    }
    const { loan_id, amount, payment_method, transaction_ref, proof_image, receipt_url, note } = req.body;
    const proof = String(receipt_url || proof_image || '').trim();
    const payAmount = Number(amount);
    if (!loan_id || !Number.isFinite(payAmount) || payAmount <= 0) {
      return res.status(400).json({ message: 'Please enter a valid payment amount' });
    }
    if (
      proof.length > MAX_DOCUMENT_LENGTH
      || !/^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(proof)
    ) {
      return res.status(400).json({ success: false, message: 'A valid payment receipt image under 10 MB is required' });
    }

    // Verify loan belongs to the logged-in customer's linked borrower.
    const context = await getCustomerContext(req.user.id);
    if (!context?.borrower) return res.status(403).json({ message: 'Customer borrower profile not found' });

    const loanRes = await pool.query(
      'SELECT * FROM loans WHERE id::text = $1::text AND borrower_id = $2',
      [String(loan_id), context.borrower.id]
    );
    if (!loanRes.rows.length) return res.status(403).json({ message: 'Loan access denied' });
    const loan = loanRes.rows[0];
    const bankSettings = await pool.query(
      `SELECT value FROM settings
       WHERE key IN ('owner_bank_name', 'owner_bank_account_name', 'owner_bank_account_number', 'owner_bank_qr')`
    );
    if (!bankSettings.rows.some(row => String(row.value || '').trim() && row.value !== '""')) {
      return res.status(503).json({ success: false, message: 'Official Owner bank payment instructions are not configured yet' });
    }

    const payCode = 'RCP-' + Math.floor(100000 + Math.random() * 900000);
    const methodLabel = String(payment_method || 'KHQR / Bank Transfer').trim();
    const normalizedMethod = methodLabel.toLowerCase();
    if (/cash/.test(normalizedMethod)) {
      return res.status(400).json({ success: false, message: 'Customer repayments must be sent to the Owner bank account' });
    }
    const validMethods = ['bank_transfer', 'aba', 'acleda', 'other'];
    const method = validMethods.includes(normalizedMethod)
      ? normalizedMethod
      : /aba/.test(normalizedMethod)
        ? 'aba'
        : /acleda/.test(normalizedMethod)
          ? 'acleda'
          : 'bank_transfer';
    const reference = String(transaction_ref || '').trim();
    if (reference.length > 100) {
      return res.status(400).json({ message: 'Transaction reference must be 100 characters or fewer' });
    }
    const fullNote = `[Pending Owner Verification - ${methodLabel}] Ref: ${reference || 'N/A'} ${note ? '| ' + String(note).trim() : ''}`.trim();

    const client = await pool.connect();
    let inserted;
    try {
      await client.query('BEGIN');
      inserted = await client.query(
        `INSERT INTO payments
           (payment_id, loan_id, amount, currency_id, payment_date, payment_method,
            payment_method_label, reference_number, transaction_ref, notes, note,
            proof_image, receipt_image, status, created_by)
         VALUES ($1, $2, $3, $4, CURRENT_DATE, $5, $6, $7, $7, $8, $8, $9, $9, 'pending_owner_verification', $10)
         RETURNING id, payment_id, loan_id, amount, payment_date, payment_method,
                   payment_method_label, reference_number, transaction_ref,
                   notes, note, proof_image, receipt_image, status`,
        [
          payCode,
          loan.id,
          payAmount,
          loan.currency_id,
          method,
          methodLabel,
          reference || null,
          fullNote,
          proof,
          req.user.id
        ]
      );
      const ownerIds = await getOwnerUserIds(client);
      await notifyUsers(client, ownerIds, {
        category: 'payment',
        titleKm: 'មានបង្កាន់ដៃទូទាត់ថ្មីត្រូវពិនិត្យ',
        messageKm: `បង្កាន់ដៃ ${payCode} សម្រាប់កម្ចី ${loan.loan_code || loan.loan_id} រង់ចាំការផ្ទៀងផ្ទាត់។`,
        titleEn: 'Payment receipt needs verification',
        messageEn: `Receipt ${payCode} for loan ${loan.loan_code || loan.loan_id} is awaiting verification.`,
        borrowerId: context.borrower.id,
        loanId: loan.id,
        entityType: 'payment',
        entityId: inserted.rows[0].id,
        targetPath: `payments.html?loan_id=${encodeURIComponent(loan.id)}`
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    res.status(201).json({
      success: true,
      receipt_no: payCode,
      data: inserted.rows[0],
      message: `Transfer proof submitted (${payCode}). Status: Pending Owner verification.`
    });
  } catch (err) {
    logger.error({ message: 'Customer payment submission failed', error: err.message, stack: err.stack, userId: req.user?.id });
    res.status(500).json({ success: false, message: 'Unable to submit payment proof' });
  }
});

// Keep the legacy customer-scoped approval URL, but use the same transactional workflow.
router.post('/payments/:id/approve', paymentController.approvePayment);

module.exports = router;
