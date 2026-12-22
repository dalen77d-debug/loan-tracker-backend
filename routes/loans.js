const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { authenticate, authorize } = require('../middleware/auth');


function buildMonthlySchedule(loan, payments, forceMonths = null) {
  const currency = loan.currency || 'USD';
  const principal = roundMoney(loan.amount || loan.principal_amount, currency);
  const rate = Number(loan.interest_rate) || 0;
  const ratePeriod = loan.rate_period || 'month';
  const start = new Date(loan.start_date || loan.loan_start_date);
  const due = new Date(loan.due_date);
  const diffDays = Math.max(1, Math.ceil((due - start) / (1000 * 60 * 60 * 24)));
  const naturalMonths = Math.max(1, Math.ceil(diffDays / 30));
  const months = forceMonths ? Number(forceMonths) : naturalMonths;

  const monthlyRate = ratePeriod === 'year' ? (rate / 12) : rate;
  const monthlyPrincipal = roundMoney(principal / months, currency);
  const monthlyInterest = roundMoney(principal * (monthlyRate / 100), currency);

  let remainingPaidPool = roundMoney(
    (payments || [])
      .filter(p => !p.is_reversed && ['approved', 'confirmed', 'VERIFIED'].includes(p.status || 'approved'))
      .reduce((s, p) => s + Number(p.amount || 0), 0),
    currency
  );

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const schedule = [];

  for (let i = 1; i <= months; i++) {
    const instDate = new Date(start);
    instDate.setMonth(instDate.getMonth() + i);
    if (!forceMonths && i === months && !isNaN(due.getTime())) {
      instDate.setTime(due.getTime());
    }

    const pPart = i === months
      ? roundMoney(principal - monthlyPrincipal * (months - 1), currency)
      : monthlyPrincipal;
    const iPart = monthlyInterest;
    const dueTotal = roundMoney(pPart + iPart, currency);

    let paidForMonth = 0;
    if (remainingPaidPool >= dueTotal) {
      paidForMonth = dueTotal;
      remainingPaidPool = roundMoney(remainingPaidPool - dueTotal, currency);
    } else if (remainingPaidPool > 0) {
      paidForMonth = remainingPaidPool;
      remainingPaidPool = 0;
    }

    const unpaid = Math.max(0, roundMoney(dueTotal - paidForMonth, currency));
    const checkDate = new Date(instDate);
    checkDate.setHours(0, 0, 0, 0);

    let monthStatus = 'unpaid';
    if (unpaid <= 0) monthStatus = 'paid';
    else if (checkDate < today && loan.status !== 'pending') monthStatus = 'overdue';
    else if (paidForMonth > 0) monthStatus = 'partial';

    schedule.push({
      month_no: i,
      due_date: instDate.toISOString().slice(0, 10),
      principal_due: pPart,
      interest_due: iPart,
      total_due: dueTotal,
      paid_amount: paidForMonth,
      unpaid_amount: unpaid,
      status: monthStatus
    });
  }
  return schedule;
}

// Public endpoint so Customer can view their own monthly schedule without login
router.get('/public/:code', async (req, res) => {
  try {
    const code = req.params.code;
    const loanRes = await pool.query(`
      SELECT l.*, b.full_name AS borrower_name, b.phone_number AS borrower_phone,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.loan_id = l.id AND COALESCE(p.is_reversed, false) = false AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')), 0) AS total_paid
      FROM loans l
      JOIN borrowers b ON b.id = l.borrower_id
      WHERE l.loan_code = $1 OR l.loan_id = $1 OR l.id::text = $1
      LIMIT 1
    `, [code]);

    if (!loanRes.rows.length) return res.status(404).json({ message: 'រកមិនឃើញលេខកូដកម្ចីនេះទេ' });
    const payRes = await pool.query(`SELECT * FROM payments WHERE loan_id = $1 ORDER BY payment_date ASC`, [loanRes.rows[0].id]);
    const loan = enrichLoan(loanRes.rows[0]);
    loan.schedule = buildMonthlySchedule(loanRes.rows[0], payRes.rows, req.query.months || null); loan.schedule_12m = buildMonthlySchedule(loanRes.rows[0], payRes.rows, 12);
    loan.payments = payRes.rows;
    loan.schedule = buildMonthlySchedule(loanRes.rows[0], payRes.rows, req.query.months || null); loan.schedule_12m = buildMonthlySchedule(loanRes.rows[0], payRes.rows, 12);
    res.json({ success: true, data: loan });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});
router.use(authenticate);

const isOwner = (user) => ['owner', 'admin'].includes((user || {}).role);
const isAccountant = (user) => String((user || {}).role || '').toLowerCase() === 'accountant';

function roundMoney(amount, currency) {
  const num = Number(amount) || 0;
  return currency === 'KHR' ? Math.round(num) : Math.round(num * 100) / 100;
}

function calcSimpleInterest(principal, rate, ratePeriod, startDate, dueDate, currency) {
  const p = Number(principal) || 0;
  const r = Number(rate) || 0;
  const start = new Date(startDate);
  const due = new Date(dueDate);
  const diffDays = Math.max(1, Math.ceil((due - start) / (1000 * 60 * 60 * 24)));
  const periods = ratePeriod === 'year' ? (diffDays / 365) : Math.max(1, Math.ceil(diffDays / 30));
  const interest = roundMoney(p * (r / 100) * periods, currency);
  const totalToRepay = roundMoney(p + interest, currency);
  return { interest, totalToRepay, diffDays };
}

function computeStatus(rawStatus, dueDate, remaining) {
  if (rawStatus === 'cancelled' || rawStatus === 'archived') return 'cancelled';
  if (rawStatus === 'pending') return 'pending';
  if (remaining <= 0) return 'paid';
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(dueDate);
  due.setHours(0, 0, 0, 0);
  if (due < today && remaining > 0) return 'overdue';
  return 'active';
}

function enrichLoan(row) {
  const currency = row.currency || 'USD';
  const principal = roundMoney(row.amount || row.principal_amount, currency);
  const interestRate = Number(row.interest_rate) || 0;
  const ratePeriod = row.rate_period || 'month';
  const startDate = row.start_date || row.loan_start_date;
  const { interest, totalToRepay } = calcSimpleInterest(principal, interestRate, ratePeriod, startDate, row.due_date, currency);
  const totalPaid = roundMoney(row.total_paid || 0, currency);
  const remaining = Math.max(0, roundMoney(totalToRepay - totalPaid, currency));
  const status = computeStatus(row.status, row.due_date, remaining);

  return {
    id: row.id,
    loan_code: row.loan_code || row.loan_id || `LN-${String(row.id).slice(0, 6).toUpperCase()}`,
    borrower_id: row.borrower_id,
    borrower_name: row.borrower_name,
    borrower_phone: row.borrower_phone,
    principal,
    currency,
    interest_rate: interestRate,
    rate_period: ratePeriod,
    interest_amount: interest,
    total_to_repay: totalToRepay,
    totalPaid,
    remaining,
    start_date: startDate,
    due_date: row.due_date,
    purpose: row.purpose || row.notes || '',
    collateral_note: row.collateral_note || '',
    status,
    created_at: row.created_at
  };
}

function validateLoanPayload(body) {
  const { borrower_id, amount, currency, interest_rate, rate_period, start_date, due_date } = body;
  if (!borrower_id) return 'សូមជ្រើសរើសអ្នកខ្ចី (Borrower is required)';
  if (amount === undefined || amount === null || Number(amount) <= 0) return 'ចំនួនទឹកប្រាក់ត្រូវតែធំជាង 0';
  if (!['USD', 'KHR'].includes(currency)) return 'រូបិយប័ណ្ណត្រូវតែជា USD ឬ KHR';
  if (interest_rate === undefined || interest_rate === null || Number(interest_rate) < 0) return 'អត្រាការប្រាក់ត្រូវតែ >= 0';
  if (!['month', 'year'].includes(rate_period || 'month')) return 'Rate period must be month or year';
  if (!start_date || !due_date) return 'សូមបញ្ចូលថ្ងៃចាប់ផ្តើម និងថ្ងៃកំណត់';
  if (new Date(due_date) <= new Date(start_date)) return 'ថ្ងៃកំណត់ត្រូវតែនៅក្រោយថ្ងៃចាប់ផ្តើម';
  return null;
}

// GET /api/loans/summary
router.get('/summary', async (req, res) => {
  try {
    const params = [];
    let coFilter = '';
    if (isAccountant(req.user)) {
      params.push(req.user.branch_id);
      coFilter = 'WHERE l.branch_id = $1::uuid';
    } else if (!isOwner(req.user)) {
      params.push(req.user.id);
      coFilter = 'WHERE COALESCE(l.co_id, l.created_by) = $1';
    }
    const result = await pool.query(`
      SELECT l.*,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.loan_id = l.id AND COALESCE(p.is_reversed, false) = false AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')), 0) AS total_paid
      FROM loans l
      ${coFilter}
    `, params);
    const loans = result.rows.map(enrichLoan);
    const summary = {
      totalLoans: loans.length,
      activeLoans: loans.filter(l => l.status === 'active').length,
      overdueLoans: loans.filter(l => l.status === 'overdue').length,
      pendingLoans: loans.filter(l => l.status === 'pending').length,
      remainingUSD: roundMoney(loans.filter(l => l.currency === 'USD' && !['cancelled', 'pending'].includes(l.status)).reduce((s, l) => s + l.remaining, 0), 'USD'),
      remainingKHR: roundMoney(loans.filter(l => l.currency === 'KHR' && !['cancelled', 'pending'].includes(l.status)).reduce((s, l) => s + l.remaining, 0), 'KHR')
    };
    res.json({ success: true, data: summary });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/loans
router.get('/', async (req, res) => {
  try {
    const { search = '', status = '', currency = '', sort = 'newest', page = 1, limit = 10 } = req.query;
    const params = [];
    let coFilter = '';
    if (isAccountant(req.user)) {
      params.push(req.user.branch_id);
      coFilter = 'WHERE l.branch_id = $1::uuid';
    } else if (!isOwner(req.user)) {
      params.push(req.user.id);
      coFilter = 'WHERE COALESCE(l.co_id, l.created_by) = $1';
    }
    const result = await pool.query(`
      SELECT l.*, b.full_name AS borrower_name, b.phone_number AS borrower_phone,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.loan_id = l.id AND COALESCE(p.is_reversed, false) = false AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')), 0) AS total_paid
      FROM loans l
      JOIN borrowers b ON b.id = l.borrower_id
      ${coFilter}
      ORDER BY l.created_at DESC
    `, params);

    let items = result.rows.map(enrichLoan);

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      items = items.filter(l =>
        (l.borrower_name && l.borrower_name.toLowerCase().includes(q)) ||
        (l.loan_code && l.loan_code.toLowerCase().includes(q))
      );
    }
    if (status && status !== 'all') items = items.filter(l => l.status === status);
    if (currency && currency !== 'all') items = items.filter(l => l.currency === currency);

    if (sort === 'due_date') items.sort((a, b) => new Date(a.due_date) - new Date(b.due_date));
    else if (sort === 'amount') items.sort((a, b) => b.principal - a.principal);

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 10);
    const total = items.length;
    const paginated = items.slice((pageNum - 1) * limitNum, pageNum * limitNum);

    res.json({
      success: true,
      data: paginated,
      pagination: { total, page: pageNum, limit: limitNum, totalPages: Math.max(1, Math.ceil(total / limitNum)) }
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/loans/:id
router.get('/:id', async (req, res) => {
  try {
    const loanRes = await pool.query(`
      SELECT l.*, b.full_name AS borrower_name, b.phone_number AS borrower_phone,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.loan_id = l.id AND COALESCE(p.is_reversed, false) = false AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')), 0) AS total_paid
      FROM loans l
      JOIN borrowers b ON b.id = l.borrower_id
      WHERE l.id = $1
    `, [req.params.id]);

    if (!loanRes.rows.length) return res.status(404).json({ message: 'Loan not found' });
    const loanRow = loanRes.rows[0];
    if (isAccountant(req.user) && loanRow.branch_id !== req.user.branch_id) {
      return res.status(403).json({ success: false, message: 'Access denied to another branch loan', code: 'FORBIDDEN' });
    }
    if (!isOwner(req.user) && !isAccountant(req.user) && (loanRow.co_id || loanRow.created_by) !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Access denied to another CO loan', code: 'FORBIDDEN' });
    }

    const payRes = await pool.query(`SELECT * FROM payments WHERE loan_id = $1 ORDER BY payment_date DESC, created_at DESC`, [loanRow.id]);
    const loan = enrichLoan(loanRow);
    loan.payments = payRes.rows;
    loan.schedule = buildMonthlySchedule(loanRow, payRes.rows, req.query.months || null); loan.schedule_12m = buildMonthlySchedule(loanRow, payRes.rows, 12);
    res.json({ success: true, data: loan });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// POST /api/loans (Create - CO loans enter 'pending' for Owner approval)
router.post('/', authorize('accountant', 'co', 'staff', 'credit_officer'), async (req, res) => {
  try {
    const error = validateLoanPayload(req.body);
    if (error) return res.status(400).json({ message: error });

    const { borrower_id, amount, currency, interest_rate, rate_period = 'month', start_date, due_date, purpose = '', collateral_note = '' } = req.body;

    const borrowerCheck = await pool.query('SELECT id, co_id, created_by, branch_id FROM borrowers WHERE id = $1', [borrower_id]);
    if (!borrowerCheck.rows.length) return res.status(404).json({ message: 'Borrower not found' });
    if (!isOwner(req.user) && borrowerCheck.rows[0].branch_id !== req.user.branch_id) {
      return res.status(403).json({ success: false, message: 'Access denied to another branch borrower', code: 'FORBIDDEN' });
    }
    if (!isOwner(req.user) && !isAccountant(req.user) && (borrowerCheck.rows[0].co_id || borrowerCheck.rows[0].created_by) !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Access denied to another CO borrower', code: 'FORBIDDEN' });
    }

    const requestedCoId = req.body.co_id;
    if (isOwner(req.user) && requestedCoId) {
      const coCheck = await pool.query(
        "SELECT id FROM users WHERE id = $1 AND role IN ('co', 'staff') AND is_active = true",
        [requestedCoId]
      );
      if (!coCheck.rows.length) {
        return res.status(400).json({ success: false, message: 'Selected CO is not active or does not exist', code: 'INVALID_CO' });
      }
    }
    const assignedCoId = isOwner(req.user)
      ? (requestedCoId || borrowerCheck.rows[0].co_id || req.user.id)
      : req.user.id;
    if ((borrowerCheck.rows[0].co_id || borrowerCheck.rows[0].created_by) !== assignedCoId) {
      return res.status(400).json({
        success: false,
        message: 'Assign the borrower to this CO before creating the loan',
        code: 'CO_ASSIGNMENT_MISMATCH'
      });
    }

    const cleanAmount = roundMoney(amount, currency);
    const { totalToRepay, diffDays } = calcSimpleInterest(cleanAmount, interest_rate, rate_period, start_date, due_date, currency);

    // Check CO capital limit if created by CO
    const initialStatus = isOwner(req.user) ? 'active' : 'pending';
    if (!isOwner(req.user)) {
      const capRes = await pool.query(`
        SELECT u.capital_limit_usd, u.capital_limit_khr,
          COALESCE(SUM(COALESCE(l.principal_amount, l.amount)) FILTER (WHERE l.status IN ('active','overdue','pending') AND COALESCE(l.currency, 'USD') = 'USD'), 0) AS used_usd,
          COALESCE(SUM(COALESCE(l.principal_amount, l.amount)) FILTER (WHERE l.status IN ('active','overdue','pending') AND COALESCE(l.currency, 'USD') = 'KHR'), 0) AS used_khr
        FROM users u
        LEFT JOIN loans l ON COALESCE(l.co_id, l.created_by) = u.id
        WHERE u.id = $1
        GROUP BY u.id
      `, [req.user.id]);

      if (capRes.rows.length > 0) {
        const cap = capRes.rows[0];
        if (currency === 'USD' && Number(cap.capital_limit_usd) > 0 && (Number(cap.used_usd) + cleanAmount) > Number(cap.capital_limit_usd)) {
          return res.status(400).json({
            message: `លើសកញ្ចប់ទុន USD (${cap.used_usd} / ${cap.capital_limit_usd})! សូមចូល "ស្នើទុន & ការងារ CO" ដើម្បីស្នើបន្ថែមទុនពី Owner ជាមុនសិន។`
          });
        }
        if (currency === 'KHR' && Number(cap.capital_limit_khr) > 0 && (Number(cap.used_khr) + cleanAmount) > Number(cap.capital_limit_khr)) {
          return res.status(400).json({
            message: `លើសកញ្ចប់ទុន KHR (${cap.used_khr} / ${cap.capital_limit_khr})! សូមស្នើបន្ថែមទុនពី Owner ជាមុនសិន។`
          });
        }
      }
    }

    const currRow = await pool.query('SELECT id FROM currencies WHERE code = $1 LIMIT 1', [currency]);
    const currencyId = currRow.rows.length ? currRow.rows[0].id : null;
    const shortCode = 'LN-' + Math.floor(100000 + Math.random() * 900000);

    const insertRes = await pool.query(`
      INSERT INTO loans (
        loan_id, loan_code, borrower_id, principal_amount, amount, currency_id, currency,
        interest_rate, interest_type, rate_period, loan_start_date, start_date, due_date, loan_duration,
        notes, purpose, collateral_note, status, total_amount, created_by, co_id, approved_by, approved_at, branch_id
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
      RETURNING *
    `, [
      shortCode, shortCode, borrower_id, cleanAmount, cleanAmount, currencyId, currency,
      Number(interest_rate), rate_period === 'year' ? 'yearly' : 'monthly', rate_period,
      start_date, start_date, due_date, diffDays,
      purpose, purpose, collateral_note, initialStatus, totalToRepay,
      req.user.id, assignedCoId, isOwner(req.user) ? req.user.id : null, isOwner(req.user) ? new Date() : null,
      borrowerCheck.rows[0].branch_id
    ]);

    const created = insertRes.rows[0];
    const fullRes = await pool.query(`
      SELECT l.*, b.full_name AS borrower_name, b.phone_number AS borrower_phone, 0 AS total_paid
      FROM loans l JOIN borrowers b ON b.id = l.borrower_id WHERE l.id = $1
    `, [created.id]);

    res.status(201).json({
      success: true,
      message: initialStatus === 'pending' ? 'បានបញ្ជូនសំណើកម្ចីទៅ Owner រង់ចាំការអនុម័ត!' : 'បង្កើតកម្ចីជោគជ័យ!',
      data: enrichLoan(fullRes.rows[0])
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// PUT /api/loans/:id (Update)
router.put('/:id', authorize('accountant', 'co', 'staff', 'credit_officer'), async (req, res) => {
  try {
    const existingRes = await pool.query(`
      SELECT l.*,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.loan_id = l.id AND COALESCE(p.is_reversed, false) = false AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')), 0) AS total_paid
      FROM loans l WHERE l.id = $1
    `, [req.params.id]);

    if (!existingRes.rows.length) return res.status(404).json({ message: 'Loan not found' });
    const existing = existingRes.rows[0];

    if (isAccountant(req.user) && existing.branch_id !== req.user.branch_id) {
      return res.status(403).json({ message: 'Access denied to another branch loan' });
    }
    if (!isOwner(req.user) && !isAccountant(req.user) && (existing.co_id || existing.created_by) !== req.user.id) {
      return res.status(403).json({ message: 'Access denied' });
    }
    if (existing.status === 'cancelled') {
      return res.status(400).json({ message: 'Cancelled loans cannot be edited' });
    }

    const error = validateLoanPayload(req.body);
    if (error) return res.status(400).json({ message: error });

    const { borrower_id, amount, currency, interest_rate, rate_period = 'month', start_date, due_date, purpose = '', collateral_note = '' } = req.body;
    const borrowerCheck = await pool.query('SELECT co_id, created_by, branch_id FROM borrowers WHERE id = $1', [borrower_id]);
    if (!borrowerCheck.rows.length) return res.status(404).json({ message: 'Borrower not found' });
    if (!isOwner(req.user) && borrowerCheck.rows[0].branch_id !== req.user.branch_id) {
      return res.status(403).json({ success: false, message: 'Access denied to another branch borrower', code: 'FORBIDDEN' });
    }
    if (!isOwner(req.user) && !isAccountant(req.user) && (borrowerCheck.rows[0].co_id || borrowerCheck.rows[0].created_by) !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Access denied to another CO borrower', code: 'FORBIDDEN' });
    }
    if ((borrowerCheck.rows[0].co_id || borrowerCheck.rows[0].created_by) !== (existing.co_id || existing.created_by)) {
      return res.status(400).json({
        success: false,
        message: 'Assign the borrower to this CO before moving the loan',
        code: 'CO_ASSIGNMENT_MISMATCH'
      });
    }
    const cleanAmount = roundMoney(amount, currency);
    const { totalToRepay, diffDays } = calcSimpleInterest(cleanAmount, interest_rate, rate_period, start_date, due_date, currency);

    await pool.query(`
      UPDATE loans
      SET borrower_id = $1, principal_amount = $2, amount = $2, currency = $3, interest_rate = $4, rate_period = $5,
          loan_start_date = $6, start_date = $6, due_date = $7, loan_duration = $8,
          notes = $9, purpose = $9, collateral_note = $10, total_amount = $11, updated_at = NOW()
      WHERE id = $12
    `, [borrower_id, cleanAmount, currency, Number(interest_rate), rate_period, start_date, due_date, diffDays, purpose, collateral_note, totalToRepay, req.params.id]);

    const updatedRes = await pool.query(`
      SELECT l.*, b.full_name AS borrower_name, b.phone_number AS borrower_phone,
        COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.loan_id = l.id AND COALESCE(p.is_reversed, false) = false AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')), 0) AS total_paid
      FROM loans l JOIN borrowers b ON b.id = l.borrower_id WHERE l.id = $1
    `, [req.params.id]);

    res.json({ success: true, data: enrichLoan(updatedRes.rows[0]) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// PATCH /api/loans/:id/cancel
router.patch('/:id/cancel', authorize('accountant', 'co', 'staff', 'credit_officer'), async (req, res) => {
  try {
    const check = await pool.query('SELECT * FROM loans WHERE id = $1', [req.params.id]);
    if (!check.rows.length) return res.status(404).json({ message: 'Loan not found' });
    if (!isOwner(req.user)) return res.status(403).json({ message: 'Only Owner can cancel loans' });

    await pool.query(`UPDATE loans SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [req.params.id]);
    res.json({ success: true, message: 'Loan cancelled' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;


