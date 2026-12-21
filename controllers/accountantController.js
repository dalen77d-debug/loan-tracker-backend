const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const Decimal = require('decimal.js');
const moment = require('moment');
const { query, getClient } = require('../config/database');
const { logAudit } = require('../utils/audit');
const loanCalculator = require('../services/loanCalculator');
const {
  allocatePaymentToSchedule,
  updateLoanStatus
} = require('./paymentController');

const ADMIN_ROLES = ['owner', 'admin'];
const ACCOUNTANT_ROLE = 'accountant';
const CONFIRMED_STATUSES = ['approved', 'confirmed', 'VERIFIED'];

const isAdmin = user => ADMIN_ROLES.includes(String((user || {}).role || '').toLowerCase());

function branchScope(user, paramIndex = 1) {
  if (isAdmin(user)) return { clause: '', params: [] };
  if (!user.branch_id) return { clause: ' AND FALSE', params: [] };
  return {
    clause: ` AND COALESCE(l.branch_id, b.branch_id) = $${paramIndex}::uuid`,
    params: [user.branch_id]
  };
}

function getBranchId(body) {
  const value = body.branch_id ?? body.branchId;
  return typeof value === 'string' ? value.trim() : '';
}

async function getAccountantLoanRequests(req, res, next) {
  try {
    const params = [req.user.branch_id];
    let statusFilter = '';
    if (req.query.status) {
      statusFilter = ' AND lr.status = $2';
      params.push(String(req.query.status));
    }
    const result = await query(
      `SELECT lr.*, u.full_name AS customer_name, u.email AS customer_email,
              u.phone_number AS customer_phone, b.name AS branch_name,
              acc.full_name AS assigned_accountant_name
       FROM loan_requests lr
       JOIN users u ON u.id = lr.user_id
       LEFT JOIN branches b ON b.id = lr.branch_id
       LEFT JOIN users acc ON acc.id = lr.assigned_accountant_id
       WHERE lr.branch_id = $1::uuid${statusFilter}
       ORDER BY lr.created_at DESC`,
      params
    );
    res.json({ success: true, data: result.rows });
  } catch (error) {
    next(error);
  }
}

async function lockLoanRequestForAccountant(client, requestId, user) {
  const result = await client.query(
    `SELECT lr.*, b.name AS branch_name
     FROM loan_requests lr
     LEFT JOIN branches b ON b.id = lr.branch_id
     WHERE lr.id::text = $1::text OR lr.request_id = $1
     FOR UPDATE OF lr`,
    [requestId]
  );
  if (!result.rows.length) {
    return { error: { status: 404, code: 'LOAN_REQUEST_NOT_FOUND', message: 'Loan request not found' } };
  }
  const request = result.rows[0];
  if (request.branch_id !== user.branch_id) {
    return { error: { status: 403, code: 'FORBIDDEN', message: 'Loan request belongs to another branch' } };
  }
  if (request.assigned_accountant_id && request.assigned_accountant_id !== user.id) {
    return { error: { status: 403, code: 'FORBIDDEN', message: 'Loan request belongs to another Accountant' } };
  }
  return { request };
}

async function approveAccountantLoanRequest(req, res, next) {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const review = await lockLoanRequestForAccountant(client, req.params.id, req.user);
    if (review.error) {
      await client.query('ROLLBACK');
      return res.status(review.error.status).json({ success: false, ...review.error });
    }
    const request = review.request;
    if (request.status !== 'pending_accountant_review') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        code: 'INVALID_LOAN_REQUEST_STATUS',
        message: 'Loan request has already been reviewed'
      });
    }
    const updated = await client.query(
      `UPDATE loan_requests
       SET status = 'accountant_approved',
           accountant_decision_by = $1,
           accountant_decision_at = NOW(),
           reviewed_by = $1,
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE id = $2 AND status = 'pending_accountant_review'
       RETURNING *`,
      [req.user.id, request.id]
    );
    if (!updated.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Loan request changed while being approved' });
    }
    await client.query('COMMIT');
    await logAudit(req.user.id, 'APPROVE_LOAN_REQUEST', 'loan_request', request.id, request, updated.rows[0], req.ip, req.headers['user-agent']);
    res.json({ success: true, data: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
}

async function rejectAccountantLoanRequest(req, res, next) {
  const reason = String(req.body.reason || req.body.reject_reason || '').trim();
  if (!reason) {
    return res.status(400).json({ success: false, code: 'REJECTION_REASON_REQUIRED', message: 'A rejection reason is required' });
  }
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const review = await lockLoanRequestForAccountant(client, req.params.id, req.user);
    if (review.error) {
      await client.query('ROLLBACK');
      return res.status(review.error.status).json({ success: false, ...review.error });
    }
    const request = review.request;
    if (request.status !== 'pending_accountant_review') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        code: 'INVALID_LOAN_REQUEST_STATUS',
        message: 'Loan request has already been reviewed'
      });
    }
    const updated = await client.query(
      `UPDATE loan_requests
       SET status = 'rejected',
           reject_reason = $1,
           accountant_decision_by = $2,
           accountant_decision_at = NOW(),
           reviewed_by = $2,
           reviewed_at = NOW(),
           updated_at = NOW()
       WHERE id = $3 AND status = 'pending_accountant_review'
       RETURNING *`,
      [reason, req.user.id, request.id]
    );
    if (!updated.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Loan request changed while being rejected' });
    }
    await client.query('COMMIT');
    await logAudit(req.user.id, 'REJECT_LOAN_REQUEST', 'loan_request', request.id, request, updated.rows[0], req.ip, req.headers['user-agent']);
    res.json({ success: true, data: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
}

function calculateInterest(loan) {
  const principal = new Decimal(loan.principal_amount || loan.amount || 0);
  try {
    return loanCalculator.calculateInterest(
      principal,
      loan.interest_rate || 0,
      loan.loan_duration || 30,
      loan.interest_type || 'flat',
      loan.payment_frequency || 'monthly'
    );
  } catch (_) {
    return principal.mul(new Decimal(loan.interest_rate || 0).div(100));
  }
}

async function getOutstandingSummary(user) {
  const scope = branchScope(user);
  const result = await query(
    `SELECT l.id, l.principal_amount, l.principal_amount AS amount, l.interest_rate,
            l.interest_type, l.loan_duration, l.payment_frequency,
            COALESCE(SUM(p.amount) FILTER (
              WHERE COALESCE(p.is_reversed, false) = false
                AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
            ), 0) AS total_paid
     FROM loans l
     JOIN borrowers b ON b.id = l.borrower_id
     LEFT JOIN payments p ON p.loan_id = l.id
     WHERE l.status IN ('active', 'overdue')${scope.clause}
     GROUP BY l.id`,
    scope.params
  );

  let totalOutstanding = new Decimal(0);
  for (const loan of result.rows) {
    const principal = new Decimal(loan.principal_amount || loan.amount || 0);
    const repayment = principal.plus(calculateInterest(loan));
    totalOutstanding = totalOutstanding.plus(Decimal.max(0, repayment.minus(new Decimal(loan.total_paid || 0))));
  }
  return totalOutstanding;
}

async function getAccountantDashboard(req, res, next) {
  try {
    let branchId = req.user.branch_id || null;
    if (!branchId) {
      const branchResult = await query(
        `SELECT branch_id FROM user_branches
         WHERE user_id = $1
         ORDER BY created_at ASC
         LIMIT 1`,
        [req.user.id]
      );
      branchId = branchResult.rows[0]?.branch_id || null;
    }

    if (!branchId) {
      return res.json({
        success: true,
        data: {
          summary: {
            total_payments_received: '0.00',
            total_collected: '0.00',
            pending_verification_count: 0,
            verified_count: 0,
            rejected_count: 0,
            total_outstanding_balance: '0.00',
            expected_interest: '0.00',
            branch_capital_usd: 0,
            branch_capital_khr: 0,
            active_co_count: 0,
            pending_loan_requests: 0,
            paid_loans: 0,
            total_borrowers: 0,
            overdue_loans: 0,
            overdue_usd: 0,
            overdue_khr: 0
          },
          recent_transactions: [],
          pending_verification_queue: [],
          monthly_collection_overview: [],
          monthly_loans: [],
          branch: {},
          overdue_loans: []
        }
      });
    }

    const scopeUser = { ...req.user, branch_id: branchId };
    const scope = branchScope(scopeUser);
    const [
      paymentStats,
      outstandingRows,
      monthlyRows,
      recentRows,
      pendingRows,
      overdueRows,
      overdueCount,
      branchStats,
      monthlyLoanRows
    ] = await Promise.all([
      query(
        `SELECT
           COALESCE(SUM(p.amount) FILTER (
             WHERE COALESCE(p.is_reversed, false) = false
               AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
           ), 0) AS total_received,
           COALESCE(COUNT(*) FILTER (WHERE p.status = 'PENDING_VERIFICATION'), 0) AS pending_count,
           COALESCE(COUNT(*) FILTER (
             WHERE p.status = 'VERIFIED'
                OR COALESCE(p.status, 'approved') IN ('approved', 'confirmed')
           ), 0) AS verified_count,
           COALESCE(COUNT(*) FILTER (
             WHERE p.status = 'REJECTED' OR p.status = 'rejected'
           ), 0) AS rejected_count
         FROM payments p
         JOIN loans l ON l.id = p.loan_id
         JOIN borrowers b ON b.id = l.borrower_id
         WHERE COALESCE(p.is_reversed, false) = false${scope.clause}`,
        scope.params
      ),
      query(
        `SELECT l.id, l.principal_amount AS amount, l.interest_rate,
                l.interest_type, l.loan_duration, l.payment_frequency,
                COALESCE(SUM(p.amount) FILTER (
                  WHERE COALESCE(p.is_reversed, false) = false
                    AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
                ), 0) AS total_paid
         FROM loans l
         JOIN borrowers b ON b.id = l.borrower_id
         LEFT JOIN payments p ON p.loan_id = l.id
         WHERE l.status IN ('active', 'overdue')${scope.clause}
         GROUP BY l.id`,
        scope.params
      ),
      query(
        `SELECT TO_CHAR(DATE_TRUNC('month', p.payment_date), 'YYYY-MM') AS month,
                COUNT(*) AS payment_count,
                COALESCE(SUM(p.amount), 0) AS total_amount,
                p.currency_id, c.code AS currency_code, c.symbol AS currency_symbol
         FROM payments p
         JOIN loans l ON l.id = p.loan_id
         JOIN borrowers b ON b.id = l.borrower_id
         LEFT JOIN currencies c ON c.id = p.currency_id
         WHERE COALESCE(p.is_reversed, false) = false
           AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
           AND p.payment_date >= CURRENT_DATE - INTERVAL '12 months'
           ${scope.clause}
         GROUP BY 1, p.currency_id, c.code, c.symbol
         ORDER BY 1`,
        scope.params
      ),
      query(
        `SELECT p.id, p.payment_id, p.amount, p.payment_date, p.status,
                p.payment_method, p.reference_number,
                  COALESCE(NULLIF(p.proof_image,''), NULLIF(p.receipt_image,'')) AS proof_url,
                l.loan_id AS loan_code,
                b.full_name AS borrower_name,
                c.code AS currency_code, c.symbol AS currency_symbol
         FROM payments p
         JOIN loans l ON l.id = p.loan_id
         JOIN borrowers b ON b.id = l.borrower_id
         LEFT JOIN currencies c ON c.id = p.currency_id
         WHERE COALESCE(p.is_reversed, false) = false
           AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
           ${scope.clause}
         ORDER BY p.payment_date DESC, p.created_at DESC
         LIMIT 10`,
        scope.params
      ),
      query(
        `SELECT p.id, p.payment_id, p.amount, p.payment_date, p.status,
                p.payment_method, p.reference_number,
                COALESCE(NULLIF(p.proof_image,''), NULLIF(p.receipt_image,'')) AS proof_url,
                l.loan_id AS loan_code,
                b.full_name AS borrower_name,
                c.code AS currency_code, c.symbol AS currency_symbol
         FROM payments p
         JOIN loans l ON l.id = p.loan_id
         JOIN borrowers b ON b.id = l.borrower_id
         LEFT JOIN currencies c ON c.id = p.currency_id
         WHERE p.status = 'PENDING_VERIFICATION'
           ${scope.clause}
         ORDER BY p.created_at ASC
         LIMIT 20`,
        scope.params
      ),
      query(
        `SELECT l.id, l.loan_id AS loan_code,
                b.full_name AS borrower_name, b.phone_number,
                l.principal_amount AS amount, l.due_date, l.status,
                c.code AS currency_code, c.symbol AS currency_symbol
         FROM loans l
         JOIN borrowers b ON b.id = l.borrower_id
         LEFT JOIN currencies c ON c.id = l.currency_id
         WHERE l.status = 'overdue'
           ${scope.clause}
         ORDER BY l.due_date ASC
         LIMIT 20`,
        scope.params
      ),
      query(
        `SELECT COALESCE(COUNT(*), 0) AS overdue_count,
                COALESCE(SUM(l.principal_amount) FILTER (
                  WHERE c.code = 'USD'
                ), 0) AS overdue_usd,
                COALESCE(SUM(l.principal_amount) FILTER (
                  WHERE c.code = 'KHR'
                ), 0) AS overdue_khr
         FROM loans l
         JOIN borrowers b ON b.id = l.borrower_id
         LEFT JOIN currencies c ON c.id = l.currency_id
         WHERE l.status = 'overdue'
           ${scope.clause}`,
        scope.params
      ),
      query(
        `SELECT b.code, b.name, b.province_km, b.province_en,
                COALESCE(b.capital_limit_usd, 0) AS capital_limit_usd,
                COALESCE(b.capital_limit_khr, 0) AS capital_limit_khr,
                (SELECT COALESCE(COUNT(*), 0) FROM users u
                 WHERE u.branch_id = b.id AND u.role = 'co'
                   AND COALESCE(u.is_active, true) = true) AS active_co_count,
                (SELECT COALESCE(COUNT(*), 0) FROM loan_requests lr
                 WHERE lr.branch_id = b.id
                   AND LOWER(lr.status) IN ('pending', 'pending_accountant_review', 'pending_co_review')) AS pending_request_count,
                (SELECT COALESCE(COUNT(*), 0) FROM loans l
                 WHERE l.branch_id = b.id AND l.status = 'paid') AS paid_loans,
                (SELECT COALESCE(COUNT(*), 0) FROM borrowers br
                 WHERE br.branch_id = b.id) AS total_borrowers
         FROM branches b
         WHERE b.id = $1::uuid`,
        [branchId]
      ),
      query(
        `SELECT TO_CHAR(DATE_TRUNC('month', l.created_at), 'YYYY-MM') AS month,
                COALESCE(COUNT(*), 0) AS loan_count,
                COALESCE(SUM(l.principal_amount), 0) AS total_amount,
                l.currency_id, c.code AS currency_code, c.symbol AS currency_symbol
         FROM loans l
         JOIN borrowers b ON b.id = l.borrower_id
         LEFT JOIN currencies c ON c.id = l.currency_id
         WHERE l.created_at >= CURRENT_DATE - INTERVAL '12 months'
           ${scope.clause}
         GROUP BY 1, l.currency_id, c.code, c.symbol
         ORDER BY 1`,
        scope.params
      )
    ]);

    let totalOutstanding = new Decimal(0);
    let expectedInterest = new Decimal(0);
    for (const loan of outstandingRows.rows) {
      const principal = new Decimal(loan.amount || 0);
      const repayment = principal.plus(calculateInterest(loan));
      expectedInterest = expectedInterest.plus(
        Decimal.max(0, repayment.minus(principal))
      );
      totalOutstanding = totalOutstanding.plus(
        Decimal.max(0, repayment.minus(new Decimal(loan.total_paid || 0)))
      );
    }

    const stats = paymentStats.rows[0] || {};
    const overdueStats = overdueCount.rows[0] || {};
    const branch = branchStats.rows[0] || {};
    res.json({
      success: true,
      data: {
        summary: {
          total_payments_received: new Decimal(stats.total_received || 0).toFixed(2),
          total_collected: new Decimal(stats.total_received || 0).toFixed(2),
          pending_verification_count: parseInt(stats.pending_count, 10) || 0,
          verified_count: parseInt(stats.verified_count, 10) || 0,
          rejected_count: parseInt(stats.rejected_count, 10) || 0,
          total_outstanding_balance: totalOutstanding.toFixed(2),
          expected_interest: expectedInterest.toFixed(2),
          branch_capital_usd: branch.capital_limit_usd || 0,
          branch_capital_khr: branch.capital_limit_khr || 0,
          active_co_count: parseInt(branch.active_co_count, 10) || 0,
          pending_loan_requests: parseInt(branch.pending_request_count, 10) || 0,
          paid_loans: parseInt(branch.paid_loans, 10) || 0,
          total_borrowers: parseInt(branch.total_borrowers, 10) || 0,
          overdue_loans: parseInt(overdueStats.overdue_count, 10) || 0,
          overdue_usd: overdueStats.overdue_usd || 0,
          overdue_khr: overdueStats.overdue_khr || 0
        },
        recent_transactions: recentRows.rows || [],
        pending_verification_queue: pendingRows.rows || [],
        monthly_collection_overview: monthlyRows.rows || [],
        monthly_loans: monthlyLoanRows.rows || [],
        branch: branch || {},
        overdue_loans: overdueRows.rows || []
      }
    });
  } catch (err) {
    console.error(err);
    next(err);
  }
}

async function getAccountantPayments(req, res, next) {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim();
    const allowedStatuses = ['PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'approved', 'confirmed', 'rejected'];
    if (status && !allowedStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid payment status filter' });
    }

    const scope = branchScope(req.user);
    const params = [...scope.params];
    let paramIndex = params.length + 1;
    let filters = '';
    if (search) {
      filters += ` AND (b.full_name ILIKE $${paramIndex} OR l.loan_id ILIKE $${paramIndex} OR p.payment_id ILIKE $${paramIndex})`;
      params.push(`%${search}%`);
      paramIndex++;
    }
    if (status) {
      filters += ` AND p.status = $${paramIndex}`;
      params.push(status);
      paramIndex++;
    }
    if (req.query.start_date) {
      filters += ` AND p.payment_date >= $${paramIndex}`;
      params.push(req.query.start_date);
      paramIndex++;
    }
    if (req.query.end_date) {
      filters += ` AND p.payment_date <= $${paramIndex}`;
      params.push(req.query.end_date);
      paramIndex++;
    }

    const base = `
      FROM payments p
      JOIN loans l ON l.id = p.loan_id
      JOIN borrowers b ON b.id = l.borrower_id
      LEFT JOIN branches br ON br.id = COALESCE(l.branch_id, b.branch_id)
      WHERE COALESCE(p.is_reversed, false) = false
        ${scope.clause}${filters}
    `;
    const countResult = await query(`SELECT COUNT(*) ${base}`, params);
    const dataParams = [...params, limit, offset];
    const dataResult = await query(
      `SELECT p.id, p.payment_id, p.amount, p.currency_id, p.payment_date,
              p.payment_method, p.reference_number, p.notes, p.status,
              p.rejection_reason, p.verified_by, p.verified_at,
              COALESCE(NULLIF(p.proof_image,''), NULLIF(p.receipt_image,'')) AS proof_url,
              l.loan_id AS loan_code,
              b.full_name AS borrower_name, br.name AS branch_name,
              c.code AS currency_code, c.symbol AS currency_symbol,
              u.full_name AS verified_by_name
       FROM payments p
       JOIN loans l ON l.id = p.loan_id
       JOIN borrowers b ON b.id = l.borrower_id
       LEFT JOIN branches br ON br.id = COALESCE(l.branch_id, b.branch_id)
       LEFT JOIN currencies c ON c.id = p.currency_id
       LEFT JOIN users u ON u.id = p.verified_by
       WHERE COALESCE(p.is_reversed, false) = false
         ${scope.clause}${filters}
       ORDER BY p.created_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      dataParams
    );

    const total = parseInt(countResult.rows[0].count, 10);
    res.json({
      success: true,
      data: dataResult.rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    next(error);
  }
}

async function lockPaymentForAccountant(client, paymentId, user) {
  const paymentResult = await client.query(
    `SELECT p.*, l.branch_id AS loan_branch_id, b.branch_id AS borrower_branch_id
     FROM payments p
     JOIN loans l ON l.id = p.loan_id
     JOIN borrowers b ON b.id = l.borrower_id
     WHERE p.id::text = $1::text OR p.payment_id = $1
     FOR UPDATE OF p`,
    [paymentId]
  );
  if (!paymentResult.rows.length) {
    return { error: { status: 404, code: 'PAYMENT_NOT_FOUND', message: 'Payment not found' } };
  }
  const payment = paymentResult.rows[0];
  if (!isAdmin(user)) {
    const branchId = payment.loan_branch_id || payment.borrower_branch_id;
    if (!branchId) {
      return { error: { status: 403, code: 'FORBIDDEN', message: 'Payment branch is not assigned to this Accountant' } };
    }
    if (branchId !== user.branch_id) {
      return { error: { status: 403, code: 'FORBIDDEN', message: 'Payment belongs to another branch' } };
    }
  }
  const loanResult = await client.query('SELECT * FROM loans WHERE id = $1 FOR UPDATE', [payment.loan_id]);
  if (!loanResult.rows.length) {
    return { error: { status: 404, code: 'LOAN_NOT_FOUND', message: 'Loan not found' } };
  }
  return { payment, loan: loanResult.rows[0] };
}

async function approveAccountantPayment(req, res, next) {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const review = await lockPaymentForAccountant(client, req.params.id, req.user);
    if (review.error) {
      await client.query('ROLLBACK');
      return res.status(review.error.status).json({ success: false, ...review.error });
    }
    const { payment, loan } = review;
    if (payment.status !== 'PENDING_VERIFICATION') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        code: 'INVALID_PAYMENT_STATUS',
        message: 'Payment has already been verified or is not pending verification'
      });
    }

    const updated = await client.query(
      `UPDATE payments
       SET status = 'VERIFIED', verified_by = $1, verified_at = NOW(),
           rejection_reason = NULL, updated_at = NOW()
       WHERE id = $2 AND status = 'PENDING_VERIFICATION'
       RETURNING *`,
      [req.user.id, payment.id]
    );
    if (!updated.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Payment changed while being verified' });
    }
    await allocatePaymentToSchedule(client, loan.id, new Decimal(payment.amount), payment.payment_date);
    await updateLoanStatus(client, loan.id);
    await client.query(
      `INSERT INTO payment_verification_logs
         (payment_id, action, performed_by, reason, previous_status, new_status)
       VALUES ($1, 'APPROVED', $2, NULL, $3, 'VERIFIED')`,
      [payment.id, req.user.id, payment.status]
    );
    await client.query('COMMIT');
    await logAudit(req.user.id, 'APPROVE_PAYMENT', 'payment', payment.id, payment, updated.rows[0], req.ip, req.headers['user-agent']);
    res.json({ success: true, message: 'Payment verified', data: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
}

async function rejectAccountantPayment(req, res, next) {
  const reason = String(req.body.reason || req.body.rejection_reason || '').trim();
  if (!reason) {
    return res.status(400).json({ success: false, code: 'REJECTION_REASON_REQUIRED', message: 'A rejection reason is required' });
  }
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const review = await lockPaymentForAccountant(client, req.params.id, req.user);
    if (review.error) {
      await client.query('ROLLBACK');
      return res.status(review.error.status).json({ success: false, ...review.error });
    }
    const { payment } = review;
    if (payment.status !== 'PENDING_VERIFICATION') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        code: 'INVALID_PAYMENT_STATUS',
        message: 'Payment has already been verified or is not pending verification'
      });
    }
    const updated = await client.query(
      `UPDATE payments
       SET status = 'REJECTED', verified_by = $1, verified_at = NOW(),
           rejection_reason = $2, updated_at = NOW()
       WHERE id = $3 AND status = 'PENDING_VERIFICATION'
       RETURNING *`,
      [req.user.id, reason, payment.id]
    );
    if (!updated.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Payment changed while being rejected' });
    }
    await client.query(
      `INSERT INTO payment_verification_logs
         (payment_id, action, performed_by, reason, previous_status, new_status)
       VALUES ($1, 'REJECTED', $2, $3, $4, 'REJECTED')`,
      [payment.id, req.user.id, reason, payment.status]
    );
    await client.query('COMMIT');
    await logAudit(req.user.id, 'REJECT_PAYMENT', 'payment', payment.id, payment, updated.rows[0], req.ip, req.headers['user-agent']);
    res.json({ success: true, message: 'Payment rejected', data: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
}

async function getAccountantLoans(req, res, next) {
  try {
    const scope = branchScope(req.user);
    const loansResult = await query(
      `SELECT l.*, b.full_name AS borrower_name, b.phone_number AS borrower_phone,
              br.name AS branch_name, c.code AS currency_code, c.symbol AS currency_symbol
       FROM loans l
       JOIN borrowers b ON b.id = l.borrower_id
       LEFT JOIN branches br ON br.id = COALESCE(l.branch_id, b.branch_id)
       LEFT JOIN currencies c ON c.id = l.currency_id
       WHERE 1=1${scope.clause}
       ORDER BY l.created_at DESC`,
      scope.params
    );

    const loans = await Promise.all(loansResult.rows.map(async loan => {
      const [scheduleResult, paymentsResult] = await Promise.all([
        query(
          `SELECT * FROM payment_schedules WHERE loan_id = $1 ORDER BY payment_date, installment_number`,
          [loan.id]
        ),
        query(
          `SELECT id, payment_id, amount, payment_date, status
           FROM payments
           WHERE loan_id = $1 AND COALESCE(is_reversed, false) = false
             AND COALESCE(status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
           ORDER BY payment_date DESC`,
          [loan.id]
        )
      ]);
      const principal = new Decimal(loan.principal_amount || loan.amount || 0);
      const interest = calculateInterest(loan);
      const totalRepayment = principal.plus(interest);
      const totalPaid = paymentsResult.rows.reduce((sum, payment) => sum.plus(payment.amount || 0), new Decimal(0));
      const outstanding = Decimal.max(0, totalRepayment.minus(totalPaid));
      return {
        ...loan,
        principal_amount: principal.toFixed(2),
        interest_amount: interest.toFixed(2),
        total_repayment: totalRepayment.toFixed(2),
        total_paid: totalPaid.toFixed(2),
        outstanding_balance: outstanding.toFixed(2),
        completed: outstanding.isZero() || loan.status === 'paid',
        overdue: loan.status === 'overdue',
        schedule: scheduleResult.rows,
        payments: paymentsResult.rows
      };
    }));
    res.json({ success: true, data: loans });
  } catch (error) {
    next(error);
  }
}

async function buildFinancialReport(req, period) {
  const scope = branchScope(req.user);
  let startDate;
  let endDate;
  let label;
  if (period === 'daily') {
    const date = moment(req.query.date || undefined);
    if (!date.isValid()) throw new Error('Invalid report date');
    startDate = date.startOf('day').format('YYYY-MM-DD');
    endDate = date.endOf('day').format('YYYY-MM-DD');
    label = startDate;
  } else {
    const month = req.query.month
      ? moment(req.query.month, 'YYYY-MM', true)
      : moment();
    if (!month.isValid()) throw new Error('Invalid report month');
    startDate = month.startOf('month').format('YYYY-MM-DD');
    endDate = month.endOf('month').format('YYYY-MM-DD');
    label = month.format('YYYY-MM');
  }

  const params = [...scope.params, startDate, endDate];
  const paramIndex = params.length - 1;
  const paymentResult = await query(
    `SELECT p.amount, l.principal_amount, l.principal_amount AS amount, l.interest_rate,
            l.interest_type, l.loan_duration, l.payment_frequency
     FROM payments p
     JOIN loans l ON l.id = p.loan_id
     JOIN borrowers b ON b.id = l.borrower_id
     WHERE COALESCE(p.is_reversed, false) = false
       AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
       AND p.payment_date >= $${paramIndex} AND p.payment_date <= $${paramIndex + 1}
       ${scope.clause}`,
    params
  );

  let principalCollected = new Decimal(0);
  let interestCollected = new Decimal(0);
  let totalReceived = new Decimal(0);
  for (const payment of paymentResult.rows) {
    const amount = new Decimal(payment.amount || 0);
    const principal = new Decimal(payment.principal_amount || payment.amount || 0);
    const interest = calculateInterest(payment);
    const totalRepayment = principal.plus(interest);
    const interestPortion = totalRepayment.isZero()
      ? new Decimal(0)
      : interest.mul(amount).div(totalRepayment);
    interestCollected = interestCollected.plus(interestPortion);
    principalCollected = principalCollected.plus(amount.minus(interestPortion));
    totalReceived = totalReceived.plus(amount);
  }

  const outstanding = await getOutstandingSummary(req.user);
  const overdueResult = await query(
    `SELECT COUNT(*) AS overdue_count
     FROM loans l
     JOIN borrowers b ON b.id = l.borrower_id
     WHERE l.status = 'overdue'${scope.clause}`,
    scope.params
  );

  return {
    period,
    label,
    start_date: startDate,
    end_date: endDate,
    principal_collected: principalCollected.toFixed(2),
    interest_collected: interestCollected.toFixed(2),
    total_received: totalReceived.toFixed(2),
    outstanding_balance: outstanding.toFixed(2),
    overdue_loans: parseInt(overdueResult.rows[0].overdue_count, 10)
  };
}

async function getDailyReport(req, res, next) {
  try {
    res.json({ success: true, data: await buildFinancialReport(req, 'daily') });
  } catch (error) {
    next(error);
  }
}

async function getMonthlyReport(req, res, next) {
  try {
    res.json({ success: true, data: await buildFinancialReport(req, 'monthly') });
  } catch (error) {
    next(error);
  }
}

async function listAccountants(req, res, next) {
  try {
    const result = await query(
      `SELECT u.id, u.username, u.email, u.full_name, u.role, u.employee_id,
              u.profile_picture, u.avatar_url, u.phone, u.phone_number, u.province,
              u.branch_id, u.position, u.is_active, u.status, u.created_at, u.updated_at,
              CASE WHEN b.id IS NULL THEN NULL ELSE json_build_object(
                'id', b.id,
                'code', b.code,
                'name', b.name,
                'province_km', b.province_km,
                'province_en', b.province_en
              ) END AS branch
       FROM users u
       LEFT JOIN branches b ON b.id = u.branch_id
       WHERE u.role = 'accountant'
       ORDER BY u.created_at DESC`
    );
    res.json({ success: true, data: result.rows });
  } catch (error) {
    next(error);
  }
}

async function listBranches(req, res, next) {
  try {
    const result = await query(
      `SELECT id, code, name, province_km, province_en
       FROM branches
       WHERE is_active = true
       ORDER BY province_en`
    );
    res.json({ success: true, data: result.rows });
  } catch (error) {
    next(error);
  }
}

async function getAccountantProfile(req, res, next) {
    const accountId = req.params.id || req.user.id;
    const role = String(req.user.role || '').toLowerCase();
    if (role === 'accountant' && accountId !== req.user.id) {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        message: 'Accountants can only view their own profile'
      });
    }
    if (!['owner', 'admin', 'accountant'].includes(role)) {
      return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Insufficient permissions' });
    }
    try {
      const result = await query(
        `SELECT u.id, u.username, u.email, u.full_name, u.role, u.employee_id,
                u.profile_picture, u.avatar_url, u.phone, u.phone_number,
                u.province, u.branch_id, u.position, u.is_active, u.status,
                u.created_at, u.updated_at, u.last_login,
                b.code AS branch_code, b.name AS branch_name,
                b.province_km, b.province_en,
                b.capital_limit_usd, b.capital_limit_khr,
                (SELECT COUNT(*) FROM users co
                 WHERE co.branch_id = u.branch_id
                   AND LOWER(co.role) IN ('co', 'credit_officer')) AS total_credit_officers,
                (SELECT COUNT(*) FROM borrowers br
                 WHERE br.branch_id = u.branch_id) AS total_borrowers,
                (SELECT COUNT(*) FROM loans l
                 WHERE l.branch_id = u.branch_id) AS total_loans,
                (SELECT COUNT(*) FROM loans l
                 WHERE l.branch_id = u.branch_id
                   AND LOWER(l.status) = 'active') AS active_loans,
                (SELECT COUNT(*) FROM loan_requests lr
                 WHERE lr.branch_id = u.branch_id
                   AND LOWER(lr.status) IN ('pending', 'pending_accountant_review', 'pending_co_review')) AS pending_loan_requests
         FROM users u
         LEFT JOIN branches b ON b.id = u.branch_id
         WHERE u.id = $1 AND u.role = 'accountant'`,
        [accountId]
      );
      if (!result.rows.length) {
        return res.status(404).json({ success: false, message: 'Accountant not found' });
      }
      const row = result.rows[0];
      const profile = {
        ...row,
        branch: row.branch_id ? {
          id: row.branch_id,
          code: row.branch_code,
          name: row.branch_name,
          province_km: row.province_km,
          province_en: row.province_en,
          capital_limit_usd: row.capital_limit_usd,
          capital_limit_khr: row.capital_limit_khr
        } : null,
        stats: {
          total_credit_officers: parseInt(row.total_credit_officers, 10) || 0,
          total_borrowers: parseInt(row.total_borrowers, 10) || 0,
          total_loans: parseInt(row.total_loans, 10) || 0,
          active_loans: parseInt(row.active_loans, 10) || 0,
          pending_loan_requests: parseInt(row.pending_loan_requests, 10) || 0
        }
      };
      delete profile.total_credit_officers;
      delete profile.total_borrowers;
      delete profile.total_loans;
      delete profile.active_loans;
      delete profile.pending_loan_requests;
      res.json({ success: true, data: profile });
    } catch (error) {
      next(error);
    }
}

async function updateAccountantSelfProfile(req, res, next) {
    const body = req.body || {};
    const hasPhone = Object.prototype.hasOwnProperty.call(body, 'phone')
      || Object.prototype.hasOwnProperty.call(body, 'phone_number');
    const hasProfilePicture = Object.prototype.hasOwnProperty.call(body, 'profile_picture');
    const hasAvatarUrl = Object.prototype.hasOwnProperty.call(body, 'avatar_url');
    if (!hasPhone && !hasProfilePicture && !hasAvatarUrl) {
      return res.status(400).json({ success: false, message: 'No profile fields provided' });
    }
    try {
      const result = await query(
        `UPDATE users SET
           phone = CASE WHEN $1 THEN NULLIF(BTRIM($2::text), '') ELSE phone END,
           phone_number = CASE WHEN $1 THEN NULLIF(BTRIM($2::text), '') ELSE phone_number END,
           profile_picture = CASE WHEN $3 THEN NULLIF(BTRIM($4::text), '') ELSE profile_picture END,
           avatar_url = CASE WHEN $5 THEN NULLIF(BTRIM($6::text), '') ELSE avatar_url END,
           updated_at = NOW()
         WHERE id = $7 AND role = 'accountant'
         RETURNING id, full_name, email, role, employee_id, phone, phone_number,
                   profile_picture, avatar_url, branch_id, position, is_active`,
        [
          hasPhone,
          hasPhone ? String(body.phone ?? body.phone_number ?? '') : '',
          hasProfilePicture,
          hasProfilePicture ? String(body.profile_picture ?? '') : '',
          hasAvatarUrl,
          hasAvatarUrl ? String(body.avatar_url ?? '') : '',
          req.user.id
        ]
      );
      if (!result.rows.length) {
        return res.status(404).json({ success: false, message: 'Accountant not found' });
      }
      res.json({ success: true, data: result.rows[0] });
    } catch (error) {
      next(error);
    }
}

  async function getAccountantBranches(req, res, next) {
    try {
      const result = await query(
        `SELECT b.id, b.code, b.name, b.province_km, b.province_en,
                b.capital_limit_usd, b.capital_limit_khr
         FROM branches b
         WHERE b.id = $1 AND b.is_active = true
         ORDER BY b.province_en`,
        [req.user.branch_id]
      );
      res.json({ success: true, data: result.rows });
    } catch (error) {
      next(error);
    }
  }

  async function getAccountantCos(req, res, next) {
    try {
      const result = await query(
        `SELECT u.id, u.full_name, u.email, u.phone, u.phone_number,
                u.province, u.branch_id, u.is_active
         FROM users u
         WHERE u.branch_id = $1
           AND LOWER(u.role) IN ('co', 'staff', 'credit_officer')
           AND COALESCE(u.is_active, true) = true
         ORDER BY u.full_name`,
        [req.user.branch_id]
      );
      res.json({ success: true, data: result.rows });
    } catch (error) {
      next(error);
    }
  }

  async function getAccountantCapitalRequests(req, res, next) {
    try {
      const result = await query(
        `SELECT cr.*, b.name AS branch_name, b.province_en,
                target.full_name AS target_co_name,
                requester.full_name AS requested_by_name,
                decider.full_name AS decided_by_name
         FROM capital_requests cr
         LEFT JOIN branches b ON b.id = cr.branch_id
         LEFT JOIN users target ON target.id = cr.target_co_id
         LEFT JOIN users requester ON requester.id = cr.requested_by
         LEFT JOIN users decider ON decider.id = cr.decided_by
         WHERE cr.accountant_id = $1 OR cr.requested_by = $1
         ORDER BY cr.created_at DESC
         LIMIT 100`,
        [req.user.id]
      );
      res.json({ success: true, data: result.rows });
    } catch (error) {
      next(error);
    }
  }

  async function createAccountantCapitalRequest(req, res, next) {
    const branchId = String(req.body.branch_id || '').trim();
    const targetCoId = String(req.body.target_co_id || '').trim() || null;
    const amountUsd = Number(req.body.amount_usd) || 0;
    const amountKhr = Number(req.body.amount_khr) || 0;
    const purpose = String(req.body.purpose || '').trim();
    if (!branchId || (amountUsd <= 0 && amountKhr <= 0) || !purpose) {
      return res.status(400).json({
        success: false,
        message: 'Branch, purpose, and a positive USD or KHR amount are required'
      });
    }
    const client = await getClient();
    try {
      await client.query('BEGIN');
      if (branchId !== req.user.branch_id) {
        await client.query('ROLLBACK');
        return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Branch is not assigned to this Accountant' });
      }
      if (targetCoId) {
        const coResult = await client.query(
          `SELECT id FROM users
           WHERE id = $1 AND branch_id = $2
             AND LOWER(role) IN ('co', 'staff', 'credit_officer')
             AND COALESCE(is_active, true) = true`,
          [targetCoId, branchId]
        );
        if (!coResult.rows.length) {
          await client.query('ROLLBACK');
          return res.status(400).json({ success: false, message: 'Target CO is not active in this branch' });
        }
      }
      const result = await client.query(
        `INSERT INTO capital_requests
           (co_id, accountant_id, requested_by, requested_by_role,
            branch_id, target_co_id, amount_usd, amount_khr, purpose)
         VALUES ($1,$1,$1,'accountant',$2,$3,$4,$5,$6)
         RETURNING *`,
        [req.user.id, branchId, targetCoId, amountUsd, amountKhr, purpose]
      );
      await client.query('COMMIT');
      await logAudit(req.user.id, 'REQUEST_CAPITAL', 'capital_request', result.rows[0].id, null, result.rows[0], req.ip, req.headers['user-agent']);
      res.status(201).json({ success: true, data: result.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  }

  async function getAdminCapitalRequests(req, res, next) {
    try {
      const result = await query(
        `SELECT cr.*, b.name AS branch_name, b.province_en,
                target.full_name AS target_co_name,
                requester.full_name AS requested_by_name,
                decider.full_name AS decided_by_name
         FROM capital_requests cr
         LEFT JOIN branches b ON b.id = cr.branch_id
         LEFT JOIN users target ON target.id = cr.target_co_id
         LEFT JOIN users requester ON requester.id = cr.requested_by
         LEFT JOIN users decider ON decider.id = cr.decided_by
         ORDER BY cr.created_at DESC
         LIMIT 200`
      );
      res.json({ success: true, data: result.rows });
    } catch (error) {
      next(error);
    }
  }

  async function decideAdminCapitalRequest(req, res, decision, next) {
    const reason = String(req.body.reason || req.body.reject_reason || '').trim();
    if (decision === 'rejected' && !reason) {
      return res.status(400).json({ success: false, code: 'REJECTION_REASON_REQUIRED', message: 'A rejection reason is required' });
    }
    const client = await getClient();
    try {
      await client.query('BEGIN');
      const requestResult = await client.query(
        'SELECT * FROM capital_requests WHERE id = $1 FOR UPDATE',
        [req.params.id]
      );
      if (!requestResult.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Capital request not found' });
      }
      const request = requestResult.rows[0];
      if (request.status !== 'pending') {
        await client.query('ROLLBACK');
        return res.status(409).json({ success: false, message: 'Capital request already processed' });
      }
      if (decision === 'approved') {
        const targetCoId = request.target_co_id
          || (request.requested_by_role === 'co' ? request.co_id : null);
        if (targetCoId) {
          await client.query(
            `UPDATE users SET
               capital_limit_usd = COALESCE(capital_limit_usd, 0) + $1,
               capital_limit_khr = COALESCE(capital_limit_khr, 0) + $2,
               updated_at = NOW()
             WHERE id = $3`,
            [Number(request.amount_usd) || 0, Number(request.amount_khr) || 0, targetCoId]
          );
        }
        if (request.branch_id) {
          await client.query(
            `UPDATE branches SET
               capital_limit_usd = COALESCE(capital_limit_usd, 0) + $1,
               capital_limit_khr = COALESCE(capital_limit_khr, 0) + $2,
               updated_at = NOW()
             WHERE id = $3`,
            [Number(request.amount_usd) || 0, Number(request.amount_khr) || 0, request.branch_id]
          );
        }
      }
      const updated = await client.query(
        `UPDATE capital_requests
         SET status = $1,
             reject_reason = $2,
             decided_by = $3,
             decided_at = NOW()
         WHERE id = $4
         RETURNING *`,
        [decision, decision === 'rejected' ? reason : null, req.user.id, request.id]
      );
      await client.query('COMMIT');
      await logAudit(req.user.id, decision === 'approved' ? 'APPROVE_CAPITAL_REQUEST' : 'REJECT_CAPITAL_REQUEST', 'capital_request', request.id, request, updated.rows[0], req.ip, req.headers['user-agent']);
      res.json({ success: true, data: updated.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      next(error);
    } finally {
      client.release();
    }
  }

  async function approveAdminCapitalRequest(req, res, next) {
    await decideAdminCapitalRequest(req, res, 'approved', next);
  }

  async function rejectAdminCapitalRequest(req, res, next) {
    await decideAdminCapitalRequest(req, res, 'rejected', next);
  }

async function validateBranch(client, branchId) {
  if (!branchId) throw new Error('Exactly one branch is required');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(branchId)) {
    throw new Error('Branch is unavailable');
  }
  const result = await client.query(
    `SELECT id, province_km, province_en
     FROM branches
     WHERE id = $1::uuid AND is_active = true`,
    [branchId]
  );
  if (!result.rows.length) throw new Error('Branch is unavailable');
  return result.rows[0];
}

async function createAccountant(req, res, next) {
  const body = req.body || {};
  const email = String(body.email || '').trim().toLowerCase();
  const fullName = String(body.full_name || body.fullName || '').trim();
  const password = String(body.password || '');
  const employeeId = String(body.employee_id || body.employeeId || '').trim();
  const branchId = getBranchId(body);
  if (!email || !fullName || !employeeId || !branchId) {
    return res.status(400).json({
      success: false,
      message: 'Full name, email, employee ID, and at least one branch are required'
    });
  }
  if (password.length < 6) {
    return res.status(400).json({
      success: false,
      code: 'PASSWORD_TOO_SHORT',
      message: 'Password must be at least 6 characters'
    });
  }
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const branch = await validateBranch(client, branchId);
    const duplicate = await client.query(
      `SELECT id FROM users
       WHERE LOWER(email) = $1 OR employee_id = $2 OR LOWER(username) = LOWER($3)`,
      [email, employeeId, email.split('@')[0]]
    );
    if (duplicate.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Email, employee ID, or username already exists' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const id = uuidv4();
    const username = `${email.split('@')[0].replace(/[^a-z0-9._-]/gi, '').slice(0, 35)}_${uuidv4().slice(0, 8)}`;
    const isActive = body.is_active !== false;
    const result = await client.query(
      `INSERT INTO users
         (id, username, email, password_hash, full_name, role, employee_id,
          profile_picture, phone, phone_number, province, branch_id, position,
          is_active, status)
       VALUES ($1,$2,$3,$4,$5,'accountant',$6,$7,$8,$8,$9,$10,$11,$12,$13)
       RETURNING id, username, email, full_name, role, employee_id, phone,
                 province, branch_id, position, is_active, status`,
      [
        id,
        username,
        email,
        passwordHash,
        fullName,
        employeeId,
        body.profile_picture || null,
        body.phone || null,
        branch.province_en,
        branchId,
        body.position || null,
        isActive,
        isActive ? 'ACTIVE' : 'INACTIVE'
      ]
    );
    await client.query(
      'INSERT INTO user_branches (user_id, branch_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [id, branchId]
    );
    await client.query('COMMIT');
    await logAudit(req.user.id, 'CREATE_ACCOUNTANT', 'user', id, null, result.rows[0], req.ip, req.headers['user-agent']);
    res.status(201).json({ success: true, data: result.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.message === 'Exactly one branch is required'
      || error.message === 'Branch is unavailable') {
      return res.status(400).json({ success: false, message: error.message });
    }
    next(error);
  } finally {
    client.release();
  }
}

async function updateAccountant(req, res, next) {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT * FROM users WHERE id = $1 AND role = 'accountant'`,
      [req.params.id]
    );
    if (!current.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Accountant not found' });
    }
    const old = current.rows[0];
    const body = req.body || {};
    const email = String(body.email ?? old.email).trim().toLowerCase();
    const employeeId = String(body.employee_id ?? old.employee_id ?? '').trim();
    const duplicate = await client.query(
      `SELECT id FROM users
       WHERE id != $1 AND (LOWER(email) = $2 OR employee_id = $3)`,
      [old.id, email, employeeId]
    );
    if (duplicate.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Email or employee ID already exists' });
    }
    const isActive = body.is_active === undefined ? old.is_active : body.is_active !== false;
    const branchId = getBranchId(body);
    if (!branchId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Exactly one branch is required' });
    }
    const branch = await validateBranch(client, branchId);
    const updated = await client.query(
      `UPDATE users SET
         full_name = $1, email = $2, employee_id = $3,
         profile_picture = $4, phone = $5, phone_number = $5,
         province = $6, branch_id = $7, position = $8,
         is_active = $9, status = $10, updated_at = NOW()
       WHERE id = $11
       RETURNING id, username, email, full_name, role, employee_id,
                 profile_picture, phone, province, branch_id, position,
                 is_active, status`,
      [
        body.full_name ?? old.full_name,
        email,
        employeeId || null,
        body.profile_picture ?? old.profile_picture,
        body.phone ?? old.phone,
        branch.province_en,
        branchId,
        body.position ?? old.position,
        isActive,
        isActive ? 'ACTIVE' : 'INACTIVE',
        old.id
      ]
    );
    await client.query('DELETE FROM user_branches WHERE user_id = $1', [old.id]);
    await client.query(
      'INSERT INTO user_branches (user_id, branch_id) VALUES ($1,$2)',
      [old.id, branchId]
    );
    await client.query('COMMIT');
    await logAudit(req.user.id, 'UPDATE_ACCOUNTANT', 'user', old.id, old, updated.rows[0], req.ip, req.headers['user-agent']);
    res.json({ success: true, data: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.message === 'Exactly one branch is required'
      || error.message === 'Branch is unavailable') {
      return res.status(400).json({ success: false, message: error.message });
    }
    next(error);
  } finally {
    client.release();
  }
}

async function resetAccountantPassword(req, res, next) {
  const password = String(req.body.password || req.body.new_password || '');
  if (password.length < 6) {
    return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    const result = await query(
      `UPDATE users SET password_hash = $1, updated_at = NOW()
       WHERE id = $2 AND role = 'accountant'
       RETURNING id`,
      [hash, req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'Accountant not found' });
    await logAudit(req.user.id, 'RESET_ACCOUNTANT_PASSWORD', 'user', req.params.id, null, null, req.ip, req.headers['user-agent']);
    res.json({ success: true, message: 'Password reset successfully' });
  } catch (error) {
    next(error);
  }
}

async function setAccountantStatus(req, res, next) {
  const isActive = req.body.is_active !== false;
  try {
    const result = await query(
      `UPDATE users SET is_active = $1, status = $2, updated_at = NOW()
       WHERE id = $3 AND role = 'accountant'
       RETURNING id, is_active, status`,
      [isActive, isActive ? 'ACTIVE' : 'INACTIVE', req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'Accountant not found' });
    await logAudit(req.user.id, 'UPDATE_ACCOUNTANT_STATUS', 'user', req.params.id, null, result.rows[0], req.ip, req.headers['user-agent']);
    res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  getAccountantLoanRequests,
  approveAccountantLoanRequest,
  rejectAccountantLoanRequest,
  getAccountantDashboard,
  getAccountantProfile,
  updateAccountantSelfProfile,
  getAccountantPayments,
  approveAccountantPayment,
  rejectAccountantPayment,
  getAccountantLoans,
  getDailyReport,
  getMonthlyReport,
  listAccountants,
  listBranches,
  getAccountantBranches,
  getAccountantCos,
  getAccountantCapitalRequests,
  createAccountantCapitalRequest,
  getAdminCapitalRequests,
  approveAdminCapitalRequest,
  rejectAdminCapitalRequest,
  createAccountant,
  updateAccountant,
  resetAccountantPassword,
  setAccountantStatus
};
