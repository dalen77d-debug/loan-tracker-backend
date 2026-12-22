const express = require('express');
const router = express.Router();
const { pool } = require('../config/database');
const { authenticate } = require('../middleware/auth');
const { CO_ROLES, getTransitionError } = require('../services/makerCheckerWorkflow');
const loanCalculator = require('../services/loanCalculator');
const { v4: uuidv4 } = require('uuid');
const { notifyUsers, getOwnerUserIds } = require('../services/notificationService');

router.use(authenticate);

const staffRoles = ['owner', 'admin', 'accountant', ...CO_ROLES];

function ensureStaff(req, res) {
  if (!staffRoles.includes(req.user.role)) {
    res.status(403).json({ success: false, message: 'Staff access required' });
    return false;
  }
  return true;
}

function isOwner(user) {
  return ['owner', 'admin'].includes(user.role);
}

function dateOnly(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const match = String(value || '').match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

function isValidDate(value) {
  const normalized = dateOnly(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return false;
  const date = new Date(`${normalized}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === normalized;
}

async function findAccessibleRequest(client, id, user, forUpdate = false) {
  const result = await client.query(
    `SELECT lr.*, u.full_name AS customer_name, u.email AS customer_email,
            u.phone_number AS customer_phone
     FROM loan_requests lr
     JOIN users u ON u.id = lr.user_id
     WHERE lr.id::text = $1
       AND (
         $2::boolean
         OR lr.assigned_co_id = $3::uuid
         OR lr.assigned_to = $3::uuid
         OR (lr.assigned_co_id IS NULL AND lr.assigned_to IS NULL)
         OR ($4::boolean AND lr.branch_id = $5::uuid)
       )
     LIMIT 1 ${forUpdate ? 'FOR UPDATE OF lr' : ''}`,
    [String(id), isOwner(user), user.id, user.role === 'accountant', user.branch_id]
  );
  return result.rows[0] || null;
}

router.get('/', async (req, res) => {
  if (!ensureStaff(req, res)) return;

  try {
    const params = [];
    let scope = '';
    if (req.user.role === 'accountant') {
      params.push(req.user.branch_id);
      scope = 'WHERE lr.branch_id = $1::uuid';
    } else if (!isOwner(req.user)) {
      params.push(req.user.id);
      scope = 'WHERE (lr.assigned_co_id = $1::uuid OR lr.assigned_to = $1::uuid OR (lr.assigned_co_id IS NULL AND lr.assigned_to IS NULL))';
    }

    const result = await pool.query(
      `SELECT lr.id, lr.request_id, lr.user_id, lr.borrower_id,
      lr.assigned_to,
              COALESCE(lr.full_name, u.full_name) AS customer_name,
              u.email AS customer_email,
              COALESCE(lr.phone_number, u.phone_number) AS customer_phone,
              COALESCE(lr.amount, lr.requested_amount) AS amount,
              lr.currency, lr.term_months, lr.purpose, lr.notes,
              lr.assigned_co_id, co.full_name AS assigned_co_name,
              co.employee_id AS assigned_co_employee_id,
              lr.reason, lr.borrow_date, lr.repayment_date, lr.customer_province,
              lr.customer_district, lr.tier_level,
              lr.id_card_number, lr.id_card_doc, lr.birth_certificate_doc,
              lr.collateral_type, lr.collateral_doc, lr.guarantor_name,
              lr.guarantor_phone, lr.guarantor_id_card_number,
              lr.guarantor_id_card_doc, lr.disbursement_method,
              lr.borrower_bank_account, lr.borrower_bank_qr,
              lr.meeting_location, lr.meeting_note,
              lr.status, lr.reject_reason, lr.reviewed_by, lr.reviewed_at,
              lr.created_at
       FROM loan_requests lr
       JOIN users u ON u.id = lr.user_id
       LEFT JOIN users co ON co.id = lr.assigned_co_id
       ${scope}
       ORDER BY lr.created_at DESC`,
      params
    );
    res.json({ success: true, data: result.rows, requests: result.rows });
  } catch (err) {
    console.error('GET /api/loan-requests error:', err);
    res.status(500).json({ success: false, message: 'Unable to load loan requests' });
  }
});

router.get('/payoff-requests', async (req, res) => {
  if (!ensureStaff(req, res)) return;
  try {
    const params = [];
    let scope = '';
    if (req.user.role === 'accountant') {
      params.push(req.user.branch_id);
      scope = 'WHERE COALESCE(l.branch_id, b.branch_id) = $1::uuid';
    } else if (!isOwner(req.user)) {
      params.push(req.user.id);
      scope = 'WHERE l.co_id = $1::uuid';
    }
    const result = await pool.query(
      `SELECT p.id, p.request_type, p.selected_date, p.calculated_amount,
              p.status, p.rejection_reason, p.created_at,
              p.payment_status, p.payment_proof, p.transaction_ref,
              p.payment_note, p.payment_submitted_at, p.payment_confirmed_at,
              p.payment_id,
              l.id AS loan_id, l.loan_id AS loan_code,
              b.full_name AS borrower_name,
              u.full_name AS customer_name
       FROM customer_payoff_requests p
       JOIN loans l ON l.id = p.loan_id
       JOIN borrowers b ON b.id = p.borrower_id
       JOIN users u ON u.id = p.customer_id
       ${scope}
       ORDER BY p.created_at DESC`,
      params
    );
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('GET /api/loan-requests/payoff-requests error:', err);
    res.status(500).json({ success: false, message: err.message || 'Unable to load payoff requests' });
  }
});

async function reviewPayoffRequest(req, res, decision) {
  if (!ensureStaff(req, res)) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const requestResult = await client.query(
      `SELECT p.*, l.co_id, l.branch_id, b.branch_id AS borrower_branch_id
       FROM customer_payoff_requests p
       JOIN loans l ON l.id = p.loan_id
       JOIN borrowers b ON b.id = p.borrower_id
       WHERE p.id = $1::uuid
       FOR UPDATE OF p`,
      [req.params.id]
    );
    const request = requestResult.rows[0];
    if (!request) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Payoff request not found' });
    }
    const hasAccess = isOwner(req.user)
      || (req.user.role === 'accountant'
        && (request.branch_id || request.borrower_branch_id) === req.user.branch_id)
      || (['co', 'staff', 'credit_officer'].includes(req.user.role) && request.co_id === req.user.id);
    if (!hasAccess) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Access denied' });
    }
    if (request.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Request has already been reviewed' });
    }

    const rejectionReason = decision === 'rejected'
      ? String(req.body.reason || '').trim()
      : null;
    const updateResult = await client.query(
      `UPDATE customer_payoff_requests
       SET status = $1, reviewed_by = $2, reviewed_at = NOW(),
           rejection_reason = $3, updated_at = NOW()
       WHERE id = $4 AND status = 'pending'
       RETURNING *`,
      [decision, req.user.id, rejectionReason, request.id]
    );
    if (!updateResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Request changed while being reviewed' });
    }

    await notifyUsers(client, [request.customer_id], {
      category: 'loan',
      titleKm: decision === 'approved' ? 'សំណើបង់ផ្ដាច់ត្រូវបានអនុម័ត' : 'សំណើបង់ផ្ដាច់ត្រូវបានបដិសេធ',
      messageKm: decision === 'approved'
        ? 'សំណើបង់ផ្ដាច់របស់អ្នកត្រូវបានអនុម័ត។'
        : `សំណើបង់ផ្ដាច់របស់អ្នកត្រូវបានបដិសេធ៖ ${rejectionReason || 'មិនមានមូលហេតុ'}`,
      titleEn: decision === 'approved' ? 'Payoff request approved' : 'Payoff request rejected',
      messageEn: decision === 'approved'
        ? 'Your payoff request was approved.'
        : `Your payoff request was rejected: ${rejectionReason || 'No reason provided'}`,
      borrowerId: request.borrower_id,
      loanId: request.loan_id,
      entityType: 'payoff_request',
      entityId: request.id,
      targetPath: 'customer-portal.html#overview'
    });
    await client.query('COMMIT');
    res.json({ success: true, data: updateResult.rows[0] });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    console.error('POST /api/loan-requests/payoff-requests review error:', err);
    res.status(500).json({ success: false, message: err.message || 'Unable to review payoff request' });
  } finally {
    client.release();
  }
}

router.post('/payoff-requests/:id/approve', (req, res) => reviewPayoffRequest(req, res, 'approved'));
router.post('/payoff-requests/:id/reject', (req, res) => reviewPayoffRequest(req, res, 'rejected'));

// CO / Accountant / Owner confirms customer payoff payment proof
router.post('/payoff-requests/:id/confirm-payment', async (req, res) => {
  if (!ensureStaff(req, res)) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const requestResult = await client.query(
      `SELECT p.*, l.loan_id AS loan_code, l.co_id, l.branch_id, l.currency_id,
              l.principal_amount, l.interest_rate, l.status AS loan_status,
              b.branch_id AS borrower_branch_id
       FROM customer_payoff_requests p
       JOIN loans l ON l.id = p.loan_id
       JOIN borrowers b ON b.id = p.borrower_id
       WHERE p.id = $1::uuid
       FOR UPDATE OF p`,
      [req.params.id]
    );
    const request = requestResult.rows[0];
    if (!request) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Payoff request not found' });
    }

    const hasAccess = isOwner(req.user)
      || (req.user.role === 'accountant'
        && (request.branch_id || request.borrower_branch_id) === req.user.branch_id)
      || (['co', 'staff', 'credit_officer'].includes(req.user.role) && request.co_id === req.user.id);
    if (!hasAccess) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Access denied' });
    }
    if (request.status !== 'approved') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Payoff request must be approved first' });
    }
    if (request.payment_status === 'confirmed') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Payment has already been confirmed' });
    }
    if (request.payment_status !== 'pending_verification') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Customer has not submitted payment proof yet' });
    }

    let currencyId = request.currency_id;
    if (!currencyId) {
      const curRes = await client.query("SELECT id FROM currencies WHERE code = 'USD' LIMIT 1");
      currencyId = curRes.rows[0]?.id;
    }

    const isEarlyPayoff = request.request_type === 'early_payoff';
    const paymentCode = 'PAY-' + Date.now().toString(36).toUpperCase() + '-' + Math.floor(100 + Math.random() * 900);
    const methodLabel = isEarlyPayoff ? 'Early Payoff (KHQR/Bank)' : 'Interest-Only (KHQR/Bank)';
    const paymentNote = request.payment_note || (isEarlyPayoff ? 'Confirmed early payoff payment' : 'Confirmed interest-only payment');

    const insertedPayment = await client.query(
      `INSERT INTO payments
         (payment_id, loan_id, amount, currency_id, payment_date,
          payment_method, payment_method_label, reference_number, transaction_ref,
          notes, note, proof_image, receipt_image, status,
          approved_by, approved_at, verified_by, verified_at, created_by)
       VALUES
         ($1, $2, $3, $4, CURRENT_DATE,
          'bank_transfer', $5, $6, $6,
          $7, $7, $8, $8, 'approved',
          $9, NOW(), $9, NOW(), $9)
       RETURNING id, payment_id, amount, payment_date, status`,
      [
        paymentCode,
        request.loan_id,
        Number(request.calculated_amount),
        currencyId,
        methodLabel,
        request.transaction_ref || null,
        paymentNote,
        request.payment_proof || null,
        req.user.id
      ]
    );
    const payment = insertedPayment.rows[0];

    if (isEarlyPayoff) {
      await client.query(
        `UPDATE payment_schedules
         SET paid_amount = total_amount,
             remaining_amount = 0,
             status = 'paid',
             updated_at = NOW()
         WHERE loan_id = $1::uuid AND status <> 'paid'`,
        [request.loan_id]
      );
      await client.query(
        `UPDATE loans
         SET status = 'paid',
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [request.loan_id]
      );
      // Automatically cancel any other open pending/approved payoff or interest-only requests for this loan
      await client.query(
        `UPDATE customer_payoff_requests
         SET status = 'cancelled',
             updated_at = NOW()
         WHERE loan_id = $1::uuid
           AND id <> $2::uuid
           AND status IN ('pending', 'approved')
           AND COALESCE(payment_status, '') <> 'confirmed'`,
        [request.loan_id, request.id]
      );
    } else {
      // Regenerate remaining unpaid schedule as interest-only monthly payments
      // with full remaining principal + final month interest due on the last month.
      const schedRes = await client.query(
        `SELECT id, installment_number, principal_amount, interest_amount,
                total_amount, paid_amount, remaining_amount
         FROM payment_schedules
         WHERE loan_id = $1::uuid AND status <> 'paid'
         ORDER BY installment_number ASC`,
        [request.loan_id]
      );
      const unpaidRows = schedRes.rows;
      if (unpaidRows.length > 0) {
        const remainingPrincipal = Math.round(
          unpaidRows.reduce((sum, r) => {
            const p = Number(r.principal_amount || 0);
            const paid = Number(r.paid_amount || 0);
            return sum + Math.max(0, p - Math.min(paid, p));
          }, 0) * 100
        ) / 100;
        const principalBase = remainingPrincipal > 0 ? remainingPrincipal : Number(request.principal_amount || 0);
        const monthlyRate = Number(request.interest_rate || 0) / 100;
        const monthlyInterest = Math.round(principalBase * monthlyRate * 100) / 100;

        for (let i = 0; i < unpaidRows.length; i++) {
          const isLast = i === unpaidRows.length - 1;
          const newPrincipal = isLast ? principalBase : 0;
          const newInterest = monthlyInterest;
          const newTotal = Math.round((newPrincipal + newInterest) * 100) / 100;
          await client.query(
            `UPDATE payment_schedules
             SET principal_amount = $1,
                 interest_amount = $2,
                 total_amount = $3,
                 paid_amount = 0,
                 remaining_amount = $3,
                 status = 'pending',
                 updated_at = NOW()
             WHERE id = $4::uuid`,
            [newPrincipal, newInterest, newTotal, unpaidRows[i].id]
          );
        }
      }
    }

    const updatedReq = await client.query(
      `UPDATE customer_payoff_requests
       SET payment_status = 'confirmed',
           payment_confirmed_by = $1::uuid,
           payment_confirmed_at = NOW(),
           payment_id = $2::uuid,
           updated_at = NOW()
       WHERE id = $3::uuid
       RETURNING *`,
      [req.user.id, payment.id, request.id]
    );

    await notifyUsers(client, [request.customer_id], {
      category: 'payment',
      titleKm: isEarlyPayoff ? 'ការបង់ផ្ដាច់ត្រូវបានបញ្ជាក់!' : 'ការបង់តែការប្រាក់ត្រូវបានបញ្ជាក់!',
      messageKm: isEarlyPayoff
        ? `កម្ចី ${request.loan_code} របស់អ្នកត្រូវបានបង់ផ្ដាច់រួចរាល់ ($${Number(request.calculated_amount).toFixed(2)})។`
        : `កម្ចី ${request.loan_code}៖ ការបង់ប្រាក់ $${Number(request.calculated_amount).toFixed(2)} ត្រូវបានបញ្ជាក់ ហើយតារាងបង់ប្រាក់ត្រូវបានកែប្រែ។`,
      titleEn: isEarlyPayoff ? 'Early Payoff Confirmed!' : 'Interest-Only Payment Confirmed!',
      messageEn: isEarlyPayoff
        ? `Your loan ${request.loan_code} has been marked as paid off ($${Number(request.calculated_amount).toFixed(2)}).`
        : `Your interest-only payment of $${Number(request.calculated_amount).toFixed(2)} for loan ${request.loan_code} was confirmed and the schedule was updated.`,
      borrowerId: request.borrower_id,
      loanId: request.loan_id,
      entityType: 'payoff_request',
      entityId: request.id,
      targetPath: 'customer-portal.html#overview'
    });

    await client.query('COMMIT');
    res.json({
      success: true,
      message: isEarlyPayoff ? 'Early payoff confirmed and loan marked paid off' : 'Interest-only payment confirmed and schedule updated',
      data: updatedReq.rows[0],
      payment
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('POST /api/loan-requests/payoff-requests/:id/confirm-payment error:', err);
    res.status(500).json({ success: false, message: err.message || 'Unable to confirm payment' });
  } finally {
    client.release();
  }
});

router.get('/:id', async (req, res) => {
  if (!ensureStaff(req, res)) return;
  try {
    const request = await findAccessibleRequest(pool, req.params.id, req.user);
    if (!request) return res.status(404).json({ success: false, message: 'Loan request not found or not accessible' });
    res.json({ success: true, data: request });
  } catch (err) {
    console.error('GET /api/loan-requests/:id error:', err);
    res.status(500).json({ success: false, message: 'Unable to load loan request details' });
  }
});

async function forwardLoanRequest(req, res) {
  if (!ensureStaff(req, res)) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const request = await findAccessibleRequest(client, req.params.id, req.user, true);
    if (!request) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Loan request not found or not accessible' });
    }
    if ((request.assigned_co_id || request.assigned_to) && (request.assigned_co_id || request.assigned_to) !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Only the assigned CO can forward this request' });
    }
    const workflowError = getTransitionError('loanRequest', 'forward', request.status, req.user.role);
    if (workflowError) {
      await client.query('ROLLBACK');
      return res.status(workflowError.status).json({ success: false, ...workflowError });
    }
    const result = await client.query(
      `UPDATE loan_requests
       SET status = 'pending_owner_approval',
           assigned_co_id = COALESCE(assigned_co_id, $1),
           assigned_to = COALESCE(assigned_to, $1),
           forwarded_by = $1, forwarded_at = NOW(), updated_at = NOW()
       WHERE id = $2 AND status = 'pending_co_review'
       RETURNING *`,
      [req.user.id, request.id]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Request changed while being forwarded' });
    }
    const ownerIds = await getOwnerUserIds(client);
    const notification = {
      category: 'loan_request',
      titleKm: 'សំណើកម្ចីត្រូវបានបញ្ជូនទៅ Owner',
      messageKm: `សំណើ ${request.request_id} ត្រូវបានបញ្ជូនទៅ Owner ដើម្បីពិនិត្យ។`,
      titleEn: 'Loan request forwarded to Owner',
      messageEn: `Request ${request.request_id} was forwarded to the Owner for review.`,
      borrowerId: request.borrower_id,
      entityType: 'loan_request',
      entityId: request.id
    };
    await notifyUsers(client, ownerIds, { ...notification, targetPath: 'loans.html#requests' });
    await notifyUsers(client, [request.user_id], { ...notification, targetPath: 'customer-portal.html#overview' });
    await client.query('COMMIT');
    return res.json({ success: true, request: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/loan-requests/:id/forward error:', err);
    return res.status(500).json({ success: false, message: 'Unable to forward loan request' });
  } finally {
    client.release();
  }
}

router.post('/:id/forward', forwardLoanRequest);
router.patch('/:id/forward-owner', forwardLoanRequest);

async function approveLoanRequest(req, res) {
  if (!ensureStaff(req, res)) return;
  if (isOwner(req.user)) {
    return res.status(403).json({
      success: false,
      code: 'FORBIDDEN',
      message: 'Admin/Owner cannot approve customer loan requests'
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const request = await findAccessibleRequest(client, req.params.id, req.user, true);
    if (!request) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Loan request not found or not accessible' });
    }
    const workflowError = getTransitionError('loanRequest', 'approve', request.status, req.user.role);
    if (workflowError) {
      await client.query('ROLLBACK');
      return res.status(workflowError.status).json({ success: false, ...workflowError });
    }
    const result = await client.query(
      `UPDATE loan_requests
       SET status = 'owner_approved', owner_decision_by = $1, owner_decision_at = NOW(),
           reviewed_by = $1, reviewed_at = NOW(), updated_at = NOW()
       WHERE id = $2 AND status = 'pending_owner_approval'
       RETURNING *`,
      [req.user.id, request.id]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Request changed while being approved' });
    }
    const coId = request.assigned_co_id || request.assigned_to;
    const notification = {
      category: 'loan_request',
      titleKm: 'សំណើកម្ចីត្រូវបានអនុម័ត',
      messageKm: `សំណើ ${request.request_id} ត្រូវបានអនុម័តដោយ Owner ហើយរង់ចាំ CO បញ្ចេញប្រាក់។`,
      titleEn: 'Loan request approved',
      messageEn: `Request ${request.request_id} was approved by the Owner and is awaiting disbursement.`,
      borrowerId: request.borrower_id,
      entityType: 'loan_request',
      entityId: request.id
    };
    await notifyUsers(client, [coId], { ...notification, targetPath: 'loans.html#requests' });
    await notifyUsers(client, [request.user_id], { ...notification, targetPath: 'customer-portal.html#overview' });
    await client.query('COMMIT');
    return res.json({ success: true, request: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/loan-requests/:id/approve error:', err);
    return res.status(500).json({ success: false, message: 'Unable to approve loan request' });
  } finally {
    client.release();
  }
}

router.post('/:id/approve', approveLoanRequest);
router.patch('/:id/owner-approve', approveLoanRequest);

router.post('/:id/disburse', async (req, res) => {
  if (!ensureStaff(req, res)) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const request = await findAccessibleRequest(client, req.params.id, req.user, true);
    if (!request) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Loan request not found or not accessible' });
    }
    const workflowError = getTransitionError('loanRequest', 'disburse', request.status, req.user.role);
    if (workflowError) {
      await client.query('ROLLBACK');
      return res.status(workflowError.status).json({ success: false, ...workflowError });
    }
    const assignedCoId = request.assigned_co_id || request.assigned_to;
    if (assignedCoId !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Only the assigned CO can disburse this request' });
    }

    const interestRate = Number(req.body.interest_rate ?? 3);
    if (!Number.isFinite(interestRate) || interestRate < 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Interest rate must be 0 or greater' });
    }

    const startDate = dateOnly(req.body.start_date || request.borrow_date || new Date());
    const termMonths = Number(request.term_months);
    if (!Number.isFinite(termMonths) || termMonths <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Loan term must be greater than 0 months' });
    }
    const dueDate = dateOnly(req.body.due_date || request.repayment_date || (() => {
      const date = new Date(`${startDate}T00:00:00`);
      date.setMonth(date.getMonth() + termMonths);
      return date.toISOString().slice(0, 10);
    })());
    if (!isValidDate(startDate) || !isValidDate(dueDate) || dueDate <= startDate) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Repayment due date must be after the borrow date' });
    }

    let borrower;
    const existingBorrower = await client.query(
      `SELECT b.* FROM borrowers b
       WHERE b.id = $1
          OR (
            COALESCE($2, '') <> ''
            AND LOWER(COALESCE(b.email, '')) = LOWER($2)
            AND NOT EXISTS (
              SELECT 1 FROM users u
              WHERE LOWER(COALESCE(u.email, '')) = LOWER(b.email)
                AND u.role IN ('owner', 'admin')
            )
          )
       ORDER BY CASE WHEN b.id = $1 THEN 0 ELSE 1 END
       LIMIT 1`,
      [request.borrower_id || null, request.customer_email || '']
    );

    if (existingBorrower.rows.length) {
      borrower = existingBorrower.rows[0];
      await client.query(
        `UPDATE borrowers
         SET full_name = COALESCE(NULLIF(full_name, ''), $1),
             phone_number = COALESCE(NULLIF(phone_number, ''), $2),
             email = COALESCE(NULLIF(email, ''), $3),
             co_id = $4,
             updated_at = NOW()
         WHERE id = $5
         RETURNING *`,
        [request.full_name || request.customer_name, request.phone_number || request.customer_phone, request.customer_email, assignedCoId, borrower.id]
      );
    } else {
      const createdBorrower = await client.query(
        `INSERT INTO borrowers (full_name, phone_number, email, co_id, created_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [
          request.full_name || request.customer_name,
          request.phone_number || request.customer_phone,
          request.customer_email,
          assignedCoId,
          req.user.id
        ]
      );
      borrower = createdBorrower.rows[0];
    }

    await client.query(
      'UPDATE users SET borrower_id = $1 WHERE id = $2',
      [borrower.id, request.user_id]
    );
    const borrowerUserColumn = await client.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'borrowers' AND column_name = 'user_id'`
    );
    if (borrowerUserColumn.rows.length) {
      await client.query(
        'UPDATE borrowers SET user_id = $1 WHERE id = $2 AND user_id IS NULL',
        [request.user_id, borrower.id]
      );
    }

    const currency = String(request.currency || 'USD').toUpperCase();
    const amount = Number(request.amount ?? request.requested_amount);
    const currencyResult = await client.query(
      'SELECT id FROM currencies WHERE code = $1 LIMIT 1',
      [currency]
    );
    const currencyId = currencyResult.rows[0]?.id;
    if (!currencyId) throw new Error(`Currency ${currency} is not configured`);

    const loanCode = 'LN-' + Math.floor(100000 + Math.random() * 900000);
    const loanId = uuidv4();
    const loanDuration = termMonths * 30;
    const loanResult = await client.query(
      `INSERT INTO loans (
         id, loan_id, loan_code, borrower_id, principal_amount, amount, currency_id,
         interest_rate, interest_type, loan_start_date, due_date,
         loan_duration, payment_frequency, status, notes,
         created_by, co_id, approved_by, approved_at, branch_id
       )
       VALUES (
         $1,$2,$2,$3,$4,$4,$5,$6,'flat',$7,$8,$9,'monthly','active',$10,$11,$12,$13,NOW(),$14
       )
       RETURNING *`,
      [
        loanId,
        loanCode,
        borrower.id,
        amount,
        currencyId,
        interestRate,
        startDate,
        dueDate,
        loanDuration,
        request.notes || request.purpose,
        req.user.id,
        assignedCoId,
        req.user.id,
        borrower.branch_id || null
      ]
    );
    const schedule = loanCalculator.generateSchedule(
      amount,
      interestRate,
      'flat',
      startDate,
      dueDate,
      loanDuration,
      'monthly'
    );
    for (const installment of schedule) {
      await client.query(
        `INSERT INTO payment_schedules
          (id, loan_id, installment_number, payment_date, principal_amount, interest_amount,
           total_amount, remaining_amount, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          uuidv4(),
          loanResult.rows[0].id,
          installment.installment_number,
          installment.payment_date,
          installment.principal_amount.toFixed(2),
          installment.interest_amount.toFixed(2),
          installment.total_amount.toFixed(2),
          installment.remaining_amount.toFixed(2),
          installment.status
        ]
      );
    }

    const requestResult = await client.query(
      `UPDATE loan_requests
       SET status = 'disbursed', assigned_co_id = $1, disbursed_by = $2,
           disbursed_at = NOW(), updated_at = NOW()
       WHERE id = $3 AND status IN ('owner_approved', 'accountant_approved')
       RETURNING *`,
      [assignedCoId, req.user.id, request.id]
    );
    if (!requestResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Request changed while being disbursed' });
    }

    await notifyUsers(client, [request.user_id], {
      category: 'loan',
      titleKm: 'ប្រាក់កម្ចីត្រូវបានបញ្ចេញ',
      messageKm: `កម្ចី ${loanCode} របស់អ្នកត្រូវបានបញ្ចេញដោយជោគជ័យ។`,
      titleEn: 'Loan disbursed',
      messageEn: `Your loan ${loanCode} has been disbursed.`,
      borrowerId: borrower.id,
      loanId: loanResult.rows[0].id,
      entityType: 'loan',
      entityId: loanResult.rows[0].id,
      targetPath: 'customer-portal.html#overview'
    });
    await client.query('COMMIT');
    res.json({ success: true, message: 'Loan disbursed', loan: loanResult.rows[0], request: requestResult.rows[0] });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('POST /api/loan-requests/:id/disburse rollback error:', rollbackError);
    }
    console.error('POST /api/loan-requests/:id/disburse error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: err.message || 'Unable to disburse loan request' });
    }
  } finally {
    client.release();
  }
});

async function rejectLoanRequest(req, res) {
  if (!ensureStaff(req, res)) return;
  if (isOwner(req.user)) {
    return res.status(403).json({
      success: false,
      code: 'FORBIDDEN',
      message: 'Admin/Owner cannot reject customer loan requests'
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const request = await findAccessibleRequest(client, req.params.id, req.user, true);
    if (!request) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Loan request not found or not accessible' });
    }
    if (
      request.status === 'pending_co_review'
      && (request.assigned_co_id || request.assigned_to)
      && (request.assigned_co_id || request.assigned_to) !== req.user.id
    ) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Only the assigned CO can reject this request' });
    }
    const workflowError = getTransitionError('loanRequest', 'reject', request.status, req.user.role);
    if (workflowError) {
      await client.query('ROLLBACK');
      return res.status(workflowError.status).json({ success: false, ...workflowError });
    }

    const result = await client.query(
      `UPDATE loan_requests
       SET status = 'rejected', reject_reason = $1,
           owner_decision_by = CASE WHEN $2 THEN $3 ELSE owner_decision_by END,
           owner_decision_at = CASE WHEN $2 THEN NOW() ELSE owner_decision_at END,
           reviewed_by = $3, reviewed_at = NOW(), updated_at = NOW()
       WHERE id = $4 AND status = $5
       RETURNING *`,
      [String(req.body.reason || '').trim(), isOwner(req.user), req.user.id, request.id, request.status]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'Request changed while being rejected' });
    }
    const coId = request.assigned_co_id || request.assigned_to;
    const recipients = [request.user_id];
    if (isOwner(req.user) && coId !== req.user.id) recipients.push(coId);
    const reason = String(req.body.reason || '').trim();
    const notification = {
      category: 'loan_request',
      titleKm: 'សំណើកម្ចីត្រូវបានបដិសេធ',
      messageKm: `សំណើ ${request.request_id} ត្រូវបានបដិសេធ${reason ? `៖ ${reason}` : '។'}`,
      titleEn: 'Loan request rejected',
      messageEn: `Request ${request.request_id} was rejected${reason ? `: ${reason}` : '.'}`,
      borrowerId: request.borrower_id,
      entityType: 'loan_request',
      entityId: request.id
    };
    await notifyUsers(client, [request.user_id], { ...notification, targetPath: 'customer-portal.html#overview' });
    if (isOwner(req.user) && coId !== req.user.id) {
      await notifyUsers(client, [coId], { ...notification, targetPath: 'loans.html#requests' });
    }
    await client.query('COMMIT');
    return res.json({ success: true, request: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /api/loan-requests/:id/reject error:', err);
    return res.status(500).json({ success: false, message: 'Unable to reject loan request' });
  } finally {
    client.release();
  }
}

router.post('/:id/reject', rejectLoanRequest);

module.exports = router;
