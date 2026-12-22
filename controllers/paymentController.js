const { v4: uuidv4 } = require('uuid');
const { query, getClient } = require('../config/database');
const { logAudit } = require('../utils/audit');
const loanCalculator = require('../services/loanCalculator');
const IdGenerator = require('../services/idGenerator');
const Decimal = require('decimal.js');
const moment = require('moment');
const { CO_ROLES, OWNER_ROLES, getTransitionError } = require('../services/makerCheckerWorkflow');
const { notifyUsers, getBorrowerUserIds } = require('../services/notificationService');


const isOwner = (user) => ['owner', 'admin'].includes((user || {}).role);
const isAccountant = (user) => String((user || {}).role || '').toLowerCase() === 'accountant';

/**
 * GET /api/payments - Get all payments with filters
 */
exports.getAllPayments = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const offset = (page - 1) * limit;
    const search = req.query.search || '';
    const loanId = req.query.loan_id || '';
    const borrowerId = req.query.borrower_id || '';
    const startDate = req.query.start_date || '';
    const endDate = req.query.end_date || '';
    const paymentMethod = req.query.payment_method || '';

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (isAccountant(req.user)) {
      whereClause += ` AND l.branch_id = $${paramIndex}::uuid`;
      params.push(req.user.branch_id);
      paramIndex++;
    } else if (!isOwner(req.user)) {
      whereClause += ` AND COALESCE(l.co_id, l.created_by) = $${paramIndex}`;
      params.push(req.user.id);
      paramIndex++;
    }

    if (search) {
      whereClause += ` AND (p.payment_id ILIKE $${paramIndex} OR b.full_name ILIKE $${paramIndex} OR p.reference_number ILIKE $${paramIndex})`;
      params.push(`%${search}%`);
      paramIndex++;
    }

    if (loanId) {
      whereClause += ` AND p.loan_id = $${paramIndex}`;
      params.push(loanId);
      paramIndex++;
    }

    if (borrowerId) {
      whereClause += ` AND l.borrower_id = $${paramIndex}`;
      params.push(borrowerId);
      paramIndex++;
    }

    if (startDate) {
      whereClause += ` AND p.payment_date >= $${paramIndex}`;
      params.push(startDate);
      paramIndex++;
    }

    if (endDate) {
      whereClause += ` AND p.payment_date <= $${paramIndex}`;
      params.push(endDate);
      paramIndex++;
    }

    if (paymentMethod) {
      whereClause += ` AND p.payment_method = $${paramIndex}`;
      params.push(paymentMethod);
      paramIndex++;
    }

    const countQuery = `
      SELECT COUNT(*) FROM payments p
      JOIN loans l ON p.loan_id = l.id
      JOIN borrowers b ON l.borrower_id = b.id
      ${whereClause}
    `;
    const countResult = await query(countQuery, params);
    const total = parseInt(countResult.rows[0].count);

    const dataQuery = `
      SELECT
        p.*,
        p.payment_id AS receipt_number,
        COALESCE(NULLIF(p.proof_image, ''), NULLIF(p.receipt_image, '')) AS receipt_url,
        l.loan_id as loan_number,
        b.full_name as borrower_name,
        b.full_name as customer_name,
        b.phone_number as borrower_phone,
        c.code as currency_code,
        c.symbol as currency_symbol,
        u.full_name as recorded_by_name
      FROM payments p
      JOIN loans l ON p.loan_id = l.id
      JOIN borrowers b ON l.borrower_id = b.id
      JOIN currencies c ON p.currency_id = c.id
      LEFT JOIN users u ON p.created_by = u.id
      ${whereClause}
      ORDER BY p.payment_date DESC, p.created_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    params.push(limit, offset);

    const result = await query(dataQuery, params);

    res.json({
      success: true,
      data: result.rows,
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
};

/**
 * GET /api/payments/:id - Get single payment
 */
exports.getPaymentById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const params = [id];
    const coFilter = isOwner(req.user)
      ? ''
      : isAccountant(req.user)
        ? ' AND l.branch_id = $2::uuid'
        : ' AND COALESCE(l.co_id, l.created_by) = $2';
    if (!isOwner(req.user)) params.push(isAccountant(req.user) ? req.user.branch_id : req.user.id);
    const result = await query(
      `SELECT
        p.*,
        l.loan_id as loan_number,
        l.principal_amount,
        l.interest_rate,
        l.interest_type,
        b.full_name as borrower_name,
        b.phone_number as borrower_phone,
        b.address as borrower_address,
        c.code as currency_code,
        c.symbol as currency_symbol,
        u.full_name as recorded_by_name
       FROM payments p
       JOIN loans l ON p.loan_id = l.id
       JOIN borrowers b ON l.borrower_id = b.id
       JOIN currencies c ON p.currency_id = c.id
       LEFT JOIN users u ON p.created_by = u.id
       WHERE p.id = $1${coFilter}`,
      params
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Payment not found',
        code: 'PAYMENT_NOT_FOUND'
      });
    }

    // Get loan totals
    const loanId = result.rows[0].loan_id;
    const totalsResult = await query(
      `SELECT COALESCE(SUM(amount), 0) as total_paid
       FROM payments
       WHERE loan_id = $1 AND COALESCE(is_reversed, false) = false
         AND COALESCE(status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')`,
      [loanId]
    );

    const payment = result.rows[0];
    payment.total_paid_on_loan = totalsResult.rows[0].total_paid;

    res.json({
      success: true,
      data: payment
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/payments - Record new payment
 */
exports.createPayment = async (req, res, next) => {
  const role = String((req.user || {}).role || '').toLowerCase();
  const canRecord = isOwner(req.user) || CO_ROLES.includes(role);
  if (!canRecord) {
    return res.status(403).json({
      success: false,
      message: 'Only an Owner or Credit Officer can submit a payment',
      code: 'FORBIDDEN'
    });
  }
  const proofImage = String(req.body.proof_image || req.body.receipt_url || '').trim();
  if (
    proofImage.length > 2.1 * 1024 * 1024
    || !/^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(proofImage)
  ) {
    return res.status(400).json({
      success: false,
      message: 'A valid payment receipt image under 10 MB is required',
      code: 'RECEIPT_REQUIRED'
    });
  }
  const client = await getClient();

  try {
    await client.query('BEGIN');

    const {
      loan_id,
      amount,
      currency_id,
      payment_date,
      payment_method = 'cash',
      reference_number,
      notes
    } = req.body;

    // Get loan details
    const loanResult = await client.query(
      `SELECT l.*, c.code as currency_code
       FROM loans l
       JOIN currencies c ON l.currency_id = c.id
       WHERE l.id = $1`,
      [loan_id]
    );

    if (loanResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        message: 'Loan not found',
        code: 'LOAN_NOT_FOUND'
      });
    }

    const loan = loanResult.rows[0];
    if (!isOwner(req.user) && (loan.co_id || loan.created_by) !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Access denied to another CO loan', code: 'FORBIDDEN' });
    }

    // Check if loan is archived or fully paid
    if (loan.status === 'archived') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Cannot record payment for archived loan',
        code: 'LOAN_ARCHIVED'
      });
    }

    if (loan.status === 'paid') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Loan is already fully paid',
        code: 'LOAN_PAID'
      });
    }

    // Calculate total repayment and remaining balance
    const principal = new Decimal(loan.principal_amount);
    const interestAmount = loanCalculator.calculateInterest(
      principal,
      loan.interest_rate,
      loan.loan_duration,
      loan.interest_type,
      loan.payment_frequency
    );
    const totalRepayment = principal.plus(interestAmount);

    const paymentsResult = await client.query(
      `SELECT COALESCE(SUM(amount), 0) as total_paid
       FROM payments
       WHERE loan_id = $1 AND COALESCE(is_reversed, false) = false
         AND COALESCE(status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')`,
      [loan_id]
    );
    const totalPaid = new Decimal(paymentsResult.rows[0].total_paid);
    const remainingBalance = totalRepayment.minus(totalPaid);
    const paymentAmount = new Decimal(amount);

    // Check overpayment policy
    const settingsResult = await client.query("SELECT value FROM settings WHERE key = 'overpayment_allowed'");
    const overpaymentAllowed = settingsResult.rows.length > 0 ? settingsResult.rows[0].value : false;

    if (!overpaymentAllowed && paymentAmount.gt(remainingBalance)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: `Payment amount exceeds remaining balance (${remainingBalance.toFixed(2)} ${loan.currency_code})`,
        code: 'OVERPAYMENT_NOT_ALLOWED',
        remaining_balance: remainingBalance.toFixed(2)
      });
    }

    // Generate payment ID
    let paymentId;
    let attempts = 0;
    do {
      paymentId = IdGenerator.generatePaymentId();
      const checkResult = await client.query('SELECT id FROM payments WHERE payment_id = $1', [paymentId]);
      if (checkResult.rows.length === 0) break;
      attempts++;
    } while (attempts < 10);

    const id = uuidv4();
    const status = isOwner(req.user) ? 'pending_owner_verification' : 'PENDING_VERIFICATION';
    const result = await client.query(
      `INSERT INTO payments
        (id, payment_id, loan_id, amount, currency_id, payment_date, payment_method,
         reference_number, notes, proof_image, receipt_image, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11, $12)
       RETURNING *`,
      [id, paymentId, loan_id, amount, currency_id, payment_date, payment_method, reference_number || null, notes || null, proofImage, status, req.user.id]
    );

    const payment = result.rows[0];
    const newTotalPaid = totalPaid;
    const newRemaining = remainingBalance;

    await client.query('COMMIT');

    // Log audit
    await logAudit(req.user.id, 'CREATE', 'payment', id, null, payment, req.ip, req.headers['user-agent']);

    // Get borrower info for response
    const borrowerResult = await query(
      'SELECT full_name, phone_number FROM borrowers WHERE id = $1',
      [loan.borrower_id]
    );

    payment.borrower_name = borrowerResult.rows[0]?.full_name;
    payment.remaining_balance = newRemaining.toFixed(2);
    payment.total_paid = newTotalPaid.toFixed(2);
    payment.loan_status = loan.status;

    res.status(201).json({
      success: true,
      message: isOwner(req.user)
        ? 'Payment recorded and awaiting Owner verification'
        : 'Payment recorded and awaiting Accountant verification',
      data: payment
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
};

/**
 * PATCH /api/payments/:id/approve - Approve customer-submitted proof and apply it once.
 */
exports.approvePayment = async (req, res, next) => {
  if (!CO_ROLES.includes(String((req.user || {}).role || '').toLowerCase())) {
    return res.status(403).json({ success: false, message: 'Credit Officer access required', code: 'FORBIDDEN' });
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const review = await lockPaymentForReview(client, req.params.id, req.user);
    if (review.error) {
      await client.query('ROLLBACK');
      return res.status(review.error.status).json({
        success: false,
        message: review.error.message,
        code: review.error.code
      });
    }

    const { payment, loan } = review;
    const workflowError = getTransitionError('payment', 'approve', payment.status, req.user.role);
    if (workflowError) {
      await client.query('ROLLBACK');
      return res.status(workflowError.status).json({ success: false, ...workflowError });
    }
    if (['archived', 'cancelled'].includes(loan.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Cannot approve a payment for this loan', code: 'LOAN_UNAVAILABLE' });
    }

    const settledResult = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_paid
       FROM payments
       WHERE loan_id = $1 AND COALESCE(is_reversed, false) = false
         AND COALESCE(status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')`,
      [loan.id]
    );
    const principal = new Decimal(loan.principal_amount);
    const interest = loanCalculator.calculateInterest(
      principal,
      loan.interest_rate,
      loan.loan_duration,
      loan.interest_type,
      loan.payment_frequency
    );
    const remaining = principal.plus(interest).minus(new Decimal(settledResult.rows[0].total_paid));
    const paymentAmount = new Decimal(payment.amount);
    const settingsResult = await client.query("SELECT value FROM settings WHERE key = 'overpayment_allowed'");
    const overpaymentSetting = settingsResult.rows[0]?.value;
    const overpaymentAllowed = overpaymentSetting === true || String(overpaymentSetting).toLowerCase() === 'true';
    if (paymentAmount.gt(remaining) && !overpaymentAllowed) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: `Payment amount exceeds remaining balance (${Decimal.max(remaining, 0).toFixed(2)})`,
        code: 'OVERPAYMENT_NOT_ALLOWED'
      });
    }

    const updatedResult = await client.query(
      `UPDATE payments
       SET status = 'approved', approved_by = $1, approved_at = NOW(),
           rejected_by = NULL, rejected_at = NULL, reject_reason = NULL, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [req.user.id, payment.id]
    );
    await allocatePaymentToSchedule(client, loan.id, paymentAmount, payment.payment_date);
    await updateLoanStatus(client, loan.id);

    const afterResult = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_paid
       FROM payments
       WHERE loan_id = $1 AND COALESCE(is_reversed, false) = false
         AND COALESCE(status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')`,
      [loan.id]
    );
    const remainingBalance = principal.plus(interest).minus(new Decimal(afterResult.rows[0].total_paid));
    const loanStatusResult = await client.query('SELECT status FROM loans WHERE id = $1', [loan.id]);
    const borrowerIds = await getBorrowerUserIds(client, loan.borrower_id);
    await notifyUsers(client, borrowerIds, {
      category: 'payment',
      titleKm: 'ការទូទាត់ត្រូវបានបញ្ជាក់',
      messageKm: `ការទូទាត់ ${payment.payment_id} ត្រូវបានអនុម័ត។`,
      titleEn: 'Payment confirmed',
      messageEn: `Payment ${payment.payment_id} has been approved.`,
      borrowerId: loan.borrower_id,
      loanId: loan.id,
      entityType: 'payment',
      entityId: payment.id,
      targetPath: 'customer-portal.html#payment-receipts'
    });
    await client.query('COMMIT');

    const updatedPayment = updatedResult.rows[0];
    updatedPayment.remaining_balance = Decimal.max(remainingBalance, 0).toFixed(2);
    updatedPayment.loan_status = loanStatusResult.rows[0]?.status || loan.status;
    await logAudit(req.user.id, 'APPROVE', 'payment', payment.id, payment, updatedPayment, req.ip, req.headers['user-agent']);
    return res.json({
      success: true,
      message: 'Payment approved',
      payment: updatedPayment,
      data: updatedPayment
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
};

/**
 * PATCH /api/payments/:id/verify - Owner confirms the transfer reached the official account.
 */
exports.verifyPayment = async (req, res, next) => {
  if (!OWNER_ROLES.includes(String((req.user || {}).role || '').toLowerCase())) {
    return res.status(403).json({ success: false, message: 'Owner access required', code: 'FORBIDDEN' });
  }
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const review = await lockPaymentForReview(client, req.params.id, req.user);
    if (review.error) {
      await client.query('ROLLBACK');
      return res.status(review.error.status).json({
        success: false,
        message: review.error.message,
        code: review.error.code
      });
    }
    const workflowError = getTransitionError('payment', 'verify', review.payment.status, req.user.role);
    if (workflowError) {
      await client.query('ROLLBACK');
      return res.status(workflowError.status).json({ success: false, ...workflowError });
    }
    const result = await client.query(
      `UPDATE payments
       SET status = 'owner_verified', owner_verified_by = $1, owner_verified_at = NOW(),
           rejected_by = NULL, rejected_at = NULL, reject_reason = NULL, updated_at = NOW()
       WHERE id = $2 AND status = 'pending_owner_verification'
       RETURNING *`,
      [req.user.id, review.payment.id]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Payment changed while being verified' });
    }
    await notifyUsers(client, [review.payment.loan_co_id || review.payment.loan_created_by], {
      category: 'payment',
      titleKm: 'បង្កាន់ដៃត្រូវបាន Owner ផ្ទៀងផ្ទាត់',
      messageKm: `បង្កាន់ដៃ ${review.payment.payment_id} ត្រូវបានផ្ទៀងផ្ទាត់ ហើយរង់ចាំ CO អនុម័ត។`,
      titleEn: 'Receipt verified by Owner',
      messageEn: `Receipt ${review.payment.payment_id} is verified and awaiting CO approval.`,
      borrowerId: review.loan.borrower_id,
      loanId: review.loan.id,
      entityType: 'payment',
      entityId: review.payment.id,
      targetPath: `payments.html?loan_id=${encodeURIComponent(review.loan.id)}`
    });
    await client.query('COMMIT');
    await logAudit(req.user.id, 'VERIFY', 'payment', review.payment.id, review.payment, result.rows[0], req.ip, req.headers['user-agent']);
    return res.json({
      success: true,
      message: 'Payment verified by Owner; awaiting CO approval',
      payment: result.rows[0],
      data: result.rows[0]
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
};

/**
 * PATCH /api/payments/:id/reject - Reject customer-submitted proof without applying it.
 */
exports.rejectPayment = async (req, res, next) => {
  const body = req.body || {};
  const reason = String(body.reason || body.reject_reason || '').trim();
  if (reason.length > 500) {
    return res.status(400).json({ success: false, message: 'Rejection reason must be 500 characters or fewer', code: 'INVALID_REJECT_REASON' });
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const review = await lockPaymentForReview(client, req.params.id, req.user);
    if (review.error) {
      await client.query('ROLLBACK');
      return res.status(review.error.status).json({
        success: false,
        message: review.error.message,
        code: review.error.code
      });
    }
    const workflowError = getTransitionError('payment', 'reject', review.payment.status, req.user.role);
    if (workflowError) {
      await client.query('ROLLBACK');
      return res.status(workflowError.status).json({ success: false, ...workflowError });
    }

    const updatedResult = await client.query(
      `UPDATE payments
       SET status = 'rejected', rejected_by = $1, rejected_at = NOW(), reject_reason = $2, updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [req.user.id, reason || null, review.payment.id]
    );
    const borrowerIds = await getBorrowerUserIds(client, review.loan.borrower_id);
    await notifyUsers(client, borrowerIds, {
      category: 'payment',
      titleKm: 'បង្កាន់ដៃទូទាត់ត្រូវបានបដិសេធ',
      messageKm: `បង្កាន់ដៃ ${review.payment.payment_id} ត្រូវបានបដិសេធ${reason ? `៖ ${reason}` : '។'}`,
      titleEn: 'Payment receipt rejected',
      messageEn: `Receipt ${review.payment.payment_id} was rejected${reason ? `: ${reason}` : '.'}`,
      borrowerId: review.loan.borrower_id,
      loanId: review.loan.id,
      entityType: 'payment',
      entityId: review.payment.id,
      targetPath: 'customer-portal.html#payment-receipts'
    });
    await client.query('COMMIT');
    await logAudit(req.user.id, 'REJECT', 'payment', review.payment.id, review.payment, updatedResult.rows[0], req.ip, req.headers['user-agent']);
    return res.json({
      success: true,
      message: 'Payment rejected',
      payment: updatedResult.rows[0],
      data: updatedResult.rows[0]
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
};

/**
 * PUT /api/payments/:id - Update payment (creates audit trail)
 */
exports.updatePayment = async (req, res, next) => {
  const client = await getClient();

  try {
    await client.query('BEGIN');

    const { id } = req.params;
    const { amount, payment_date, payment_method, reference_number, notes } = req.body;

    // Get current payment
    const currentResult = await client.query(
      `SELECT p.*, l.co_id AS loan_co_id, l.created_by AS loan_created_by
       FROM payments p
       JOIN loans l ON l.id = p.loan_id
       WHERE p.id = $1`,
      [id]
    );
    if (currentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        message: 'Payment not found',
        code: 'PAYMENT_NOT_FOUND'
      });
    }
    const currentPayment = currentResult.rows[0];
    if (!isOwner(req.user) && (currentPayment.loan_co_id || currentPayment.loan_created_by) !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Access denied to another CO payment', code: 'FORBIDDEN' });
    }

    if (currentPayment.is_reversed) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Cannot update a reversed payment',
        code: 'PAYMENT_REVERSED'
      });
    }
    if (!['approved', 'confirmed', 'VERIFIED'].includes(currentPayment.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Only approved payments can be updated',
        code: 'PAYMENT_NOT_APPROVED'
      });
    }
    const amountChanged = amount !== undefined && amount !== null
      && !new Decimal(amount).eq(new Decimal(currentPayment.amount));
    const dateChanged = payment_date !== undefined && payment_date !== null
      && String(payment_date).slice(0, 10) !== String(currentPayment.payment_date).slice(0, 10);
    if (amountChanged || dateChanged) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        message: 'Approved payment amount and date are immutable; reverse it and submit a new receipt for verification',
        code: 'PAYMENT_REQUIRES_NEW_RECEIPT'
      });
    }

    const result = await client.query(
      `UPDATE payments SET
        payment_method = COALESCE($1, payment_method),
        reference_number = $2,
        notes = $3,
        updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [payment_method || null, reference_number || null, notes || null, id]
    );

    const updatedPayment = result.rows[0];

    await client.query('COMMIT');

    // Log audit
    await logAudit(req.user.id, 'UPDATE', 'payment', id, currentPayment, updatedPayment, req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Payment updated successfully',
      data: updatedPayment
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
};

/**
 * POST /api/payments/:id/reverse - Reverse a payment
 */
exports.reversePayment = async (req, res, next) => {
  const client = await getClient();

  try {
    await client.query('BEGIN');

    const { id } = req.params;

    const paymentResult = await client.query(
      `SELECT p.*, l.branch_id
       FROM payments p
       JOIN loans l ON l.id = p.loan_id
       WHERE p.id = $1`,
      [id]
    );
    if (paymentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        message: 'Payment not found',
        code: 'PAYMENT_NOT_FOUND'
      });
    }

    const payment = paymentResult.rows[0];
    if (isAccountant(req.user) && payment.branch_id !== req.user.branch_id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Payment belongs to another branch', code: 'FORBIDDEN' });
    }

    if (payment.is_reversed) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Payment already reversed',
        code: 'ALREADY_REVERSED'
      });
    }
    if (!['approved', 'confirmed', 'VERIFIED'].includes(payment.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Only approved payments can be reversed',
        code: 'PAYMENT_NOT_APPROVED'
      });
    }

    // Mark as reversed
    await client.query(
      `UPDATE payments SET is_reversed = true, reversed_by = $1, reversed_at = NOW(), updated_at = NOW()
       WHERE id = $2`,
      [req.user.id, id]
    );

    // Reverse schedule allocation
    await reversePaymentFromSchedule(client, payment.loan_id, payment.amount, payment.payment_date);

    // Update loan status
    await updateLoanStatus(client, payment.loan_id);

    await client.query('COMMIT');

    // Log audit
    await logAudit(req.user.id, 'REVERSE', 'payment', id, payment, { is_reversed: true }, req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Payment reversed successfully'
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
};

/**
 * DELETE /api/payments/:id - Delete payment (admin only, hard delete)
 */
exports.deletePayment = async (req, res, next) => {
  const client = await getClient();

  try {
    await client.query('BEGIN');

    const { id } = req.params;

    const paymentResult = await client.query(
      `SELECT p.*, l.branch_id
       FROM payments p
       JOIN loans l ON l.id = p.loan_id
       WHERE p.id = $1`,
      [id]
    );
    if (paymentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        success: false,
        message: 'Payment not found',
        code: 'PAYMENT_NOT_FOUND'
      });
    }

    const payment = paymentResult.rows[0];
    if (isAccountant(req.user) && payment.branch_id !== req.user.branch_id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Payment belongs to another branch', code: 'FORBIDDEN' });
    }

    if (!payment.is_reversed && ['approved', 'confirmed', 'VERIFIED'].includes(payment.status)) {
      await reversePaymentFromSchedule(client, payment.loan_id, payment.amount, payment.payment_date);
      await updateLoanStatus(client, payment.loan_id);
    }

    await client.query('DELETE FROM payments WHERE id = $1', [id]);

    await client.query('COMMIT');

    // Log audit
    await logAudit(req.user.id, 'DELETE', 'payment', id, payment, null, req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Payment deleted successfully'
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
};

/**
 * Helper: Lock a payment and its loan, and verify that the reviewer owns the loan.
 */
async function lockPaymentForReview(client, paymentId, user) {
  const paymentResult = await client.query(
    `SELECT p.*, l.co_id AS loan_co_id, l.created_by AS loan_created_by
     FROM payments p
     JOIN loans l ON l.id = p.loan_id
     WHERE p.id::text = $1::text OR p.payment_id = $1
     FOR UPDATE OF p`,
    [paymentId]
  );
  if (paymentResult.rows.length === 0) {
    return { error: { status: 404, code: 'PAYMENT_NOT_FOUND', message: 'Payment not found' } };
  }

  const payment = paymentResult.rows[0];
  if (!isOwner(user) && String(payment.loan_co_id || payment.loan_created_by) !== String(user.id)) {
    return { error: { status: 403, code: 'FORBIDDEN', message: 'Access denied to another CO payment' } };
  }
  const loanResult = await client.query('SELECT * FROM loans WHERE id = $1 FOR UPDATE', [payment.loan_id]);
  if (loanResult.rows.length === 0) {
    return { error: { status: 404, code: 'LOAN_NOT_FOUND', message: 'Loan not found' } };
  }
  return { payment, loan: loanResult.rows[0] };
}

/**
 * Helper: Allocate payment to schedule installments
 */
async function allocatePaymentToSchedule(client, loanId, paymentAmount, paymentDate) {
  let remainingPayment = new Decimal(paymentAmount);

  // Get schedules in order
  const scheduleResult = await client.query(
    `SELECT * FROM payment_schedules
     WHERE loan_id = $1 AND remaining_amount > 0
     ORDER BY payment_date ASC, installment_number ASC`,
    [loanId]
  );

  for (const installment of scheduleResult.rows) {
    if (remainingPayment.isZero()) break;

    const remaining = new Decimal(installment.remaining_amount);
    const allocation = Decimal.min(remainingPayment, remaining);
    const newPaid = new Decimal(installment.paid_amount).plus(allocation);
    const newRemaining = new Decimal(installment.total_amount).minus(newPaid);

    let status;
    if (newRemaining.isZero()) {
      status = 'paid';
    } else if (newPaid.gt(0)) {
      status = 'partially_paid';
    } else {
      status = installment.status;
    }

    await client.query(
      `UPDATE payment_schedules SET paid_amount = $1, remaining_amount = $2, status = $3, updated_at = NOW()
       WHERE id = $4`,
      [newPaid.toFixed(2), newRemaining.toFixed(2), status, installment.id]
    );

    remainingPayment = remainingPayment.minus(allocation);
  }

  // If overpayment (when allowed), it will be unallocated (stored in payments but not in schedule)
  // This is acceptable when overpayment_allowed is true
}

/**
 * Helper: Reverse payment allocation from schedule
 */
async function reversePaymentFromSchedule(client, loanId, amount, paymentDate) {
  let remainingToReverse = new Decimal(amount);

  // Get paid installments in reverse order (most recent first)
  const scheduleResult = await client.query(
    `SELECT * FROM payment_schedules
     WHERE loan_id = $1 AND paid_amount > 0
     ORDER BY installment_number DESC`,
    [loanId]
  );

  for (const installment of scheduleResult.rows) {
    if (remainingToReverse.isZero()) break;

    const paid = new Decimal(installment.paid_amount);
    const reversal = Decimal.min(remainingToReverse, paid);
    const newPaid = paid.minus(reversal);
    const newRemaining = new Decimal(installment.total_amount).minus(newPaid);

    let status;
    const today = moment();
    const instDate = moment(installment.payment_date);

    if (newRemaining.isZero()) {
      status = 'paid';
    } else if (newPaid.gt(0)) {
      status = 'partially_paid';
    } else if (instDate.isBefore(today, 'day')) {
      status = 'overdue';
    } else if (instDate.diff(today, 'days') <= 3) {
      status = 'due_soon';
    } else {
      status = 'pending';
    }

    await client.query(
      `UPDATE payment_schedules SET paid_amount = $1, remaining_amount = $2, status = $3, updated_at = NOW()
       WHERE id = $4`,
      [newPaid.toFixed(2), newRemaining.toFixed(2), status, installment.id]
    );

    remainingToReverse = remainingToReverse.minus(reversal);
  }
}

/**
 * Helper: Update loan status based on payments and schedule
 */
async function updateLoanStatus(client, loanId) {
  const loanResult = await client.query('SELECT * FROM loans WHERE id = $1', [loanId]);
  if (loanResult.rows.length === 0) return;

  const loan = loanResult.rows[0];
  if (loan.status === 'archived') return;

  const principal = new Decimal(loan.principal_amount);
  const interestAmount = loanCalculator.calculateInterest(
    principal,
    loan.interest_rate,
    loan.loan_duration,
    loan.interest_type,
    loan.payment_frequency
  );
  const totalRepayment = principal.plus(interestAmount);

  const paymentsResult = await client.query(
    `SELECT COALESCE(SUM(amount), 0) as total_paid
     FROM payments
     WHERE loan_id = $1 AND COALESCE(is_reversed, false) = false
       AND COALESCE(status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')`,
    [loanId]
  );
  const totalPaid = new Decimal(paymentsResult.rows[0].total_paid);
  const remaining = totalRepayment.minus(totalPaid);

  let newStatus;
  if (remaining.lte(0)) {
    newStatus = 'paid';
  } else {
    // Check for overdue installments
    const overdueResult = await client.query(
      `SELECT COUNT(*) as count FROM payment_schedules
       WHERE loan_id = $1 AND status = 'overdue' AND remaining_amount > 0`,
      [loanId]
    );
    newStatus = parseInt(overdueResult.rows[0].count) > 0 ? 'overdue' : 'active';
  }

  if (newStatus !== loan.status) {
    await client.query('UPDATE loans SET status = $1, updated_at = NOW() WHERE id = $2', [newStatus, loanId]);
  }
}

exports.allocatePaymentToSchedule = allocatePaymentToSchedule;
exports.updateLoanStatus = updateLoanStatus;