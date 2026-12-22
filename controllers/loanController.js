const { v4: uuidv4 } = require('uuid');
const { query, getClient } = require('../config/database');
const { logAudit } = require('../utils/audit');
const loanCalculator = require('../services/loanCalculator');
const IdGenerator = require('../services/idGenerator');
const Decimal = require('decimal.js');
const moment = require('moment');


const isOwner = (user) => ['owner', 'admin'].includes((user || {}).role);

exports.getAllLoans = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const offset = (page - 1) * limit;
    const search = req.query.search || '';
    const status = req.query.status || '';
    const borrowerId = req.query.borrower_id || '';
    const currencyId = req.query.currency_id || '';
    const startDate = req.query.start_date || '';
    const endDate = req.query.end_date || '';
    const sortBy = req.query.sortBy || 'created_at';
    const sortOrder = req.query.sortOrder === 'asc' ? 'ASC' : 'DESC';

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (!isOwner(req.user)) {
      whereClause += ` AND COALESCE(l.co_id, l.created_by) = $${paramIndex}`;
      params.push(req.user.id);
      paramIndex++;
    }

    if (search) {
      whereClause += ` AND (l.loan_id ILIKE $${paramIndex} OR b.full_name ILIKE $${paramIndex} OR b.phone_number ILIKE $${paramIndex})`;
      params.push(`%${search}%`);
      paramIndex++;
    }
    if (status) {
      whereClause += ` AND l.status = $${paramIndex}`;
      params.push(status);
      paramIndex++;
    }
    if (borrowerId) {
      whereClause += ` AND l.borrower_id = $${paramIndex}`;
      params.push(borrowerId);
      paramIndex++;
    }
    if (currencyId) {
      whereClause += ` AND l.currency_id = $${paramIndex}`;
      params.push(currencyId);
      paramIndex++;
    }
    if (startDate) {
      whereClause += ` AND l.loan_start_date >= $${paramIndex}`;
      params.push(startDate);
      paramIndex++;
    }
    if (endDate) {
      whereClause += ` AND l.loan_start_date <= $${paramIndex}`;
      params.push(endDate);
      paramIndex++;
    }

    const allowedSortFields = ['loan_start_date', 'due_date', 'principal_amount', 'created_at'];
    const safeSortBy = allowedSortFields.includes(sortBy) ? sortBy : 'created_at';

    const countResult = await query(`SELECT COUNT(*) FROM loans l JOIN borrowers b ON l.borrower_id = b.id ${whereClause}`, params);
    const total = parseInt(countResult.rows[0].count);

    const dataQuery = `
      SELECT
        l.*,
        b.full_name as borrower_name,
        b.phone_number as borrower_phone,
        c.code as currency_code,
        c.symbol as currency_symbol,
        COALESCE(SUM(p.amount) FILTER (
          WHERE COALESCE(p.is_reversed, false) = false
            AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
        ), 0) as total_paid,
        u.full_name as created_by_name,
        co.full_name as co_name
      FROM loans l
      JOIN borrowers b ON l.borrower_id = b.id
      JOIN currencies c ON l.currency_id = c.id
      LEFT JOIN users u ON l.created_by = u.id
      LEFT JOIN users co ON COALESCE(l.co_id, l.created_by) = co.id
      LEFT JOIN payments p ON l.id = p.loan_id
      ${whereClause}
      GROUP BY l.id, b.full_name, b.phone_number, c.code, c.symbol, u.full_name, co.full_name
      ORDER BY l.${safeSortBy} ${sortOrder}
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    params.push(limit, offset);

    const result = await query(dataQuery, params);
    const loans = result.rows.map(loan => {
      const principal = new Decimal(loan.principal_amount);
      const totalPaid = new Decimal(loan.total_paid || 0);
      const interestAmount = loanCalculator.calculateInterest(principal, loan.interest_rate, loan.loan_duration, loan.interest_type, loan.payment_frequency);
      const totalRepayment = principal.plus(interestAmount);
      const remainingBalance = totalRepayment.minus(totalPaid);
      const progress = totalRepayment.isZero() ? 0 : (totalPaid.div(totalRepayment).mul(100)).toNumber();
      return {
        ...loan,
        total_paid: totalPaid.toFixed(2),
        interest_amount: interestAmount.toFixed(2),
        total_repayment: totalRepayment.toFixed(2),
        remaining_balance: remainingBalance.toFixed(2),
        payment_progress: progress.toFixed(2)
      };
    });

    res.json({ success: true, data: loans, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
  } catch (error) { next(error); }
};

exports.getLoanById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const loanResult = await query(
      `SELECT l.*, b.full_name as borrower_name, b.phone_number as borrower_phone,
        b.email as borrower_email, b.address as borrower_address,
        c.code as currency_code, c.symbol as currency_symbol, u.full_name as created_by_name
       FROM loans l
       JOIN borrowers b ON l.borrower_id = b.id
       JOIN currencies c ON l.currency_id = c.id
       LEFT JOIN users u ON l.created_by = u.id
       WHERE l.id = $1`,
      [id]
    );

    if (loanResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Loan not found', code: 'LOAN_NOT_FOUND' });
    }

    const loan = loanResult.rows[0];
    if (!isOwner(req.user) && (loan.co_id || loan.created_by) !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Access denied to another CO loan', code: 'FORBIDDEN' });
    }

    const scheduleResult = await query(`SELECT * FROM payment_schedules WHERE loan_id = $1 ORDER BY installment_number`, [id]);
    const paymentsResult = await query(
      `SELECT p.*, c.code as currency_code, u.full_name as recorded_by_name
       FROM payments p
       JOIN currencies c ON p.currency_id = c.id
       LEFT JOIN users u ON p.created_by = u.id
       WHERE p.loan_id = $1
       ORDER BY p.payment_date DESC, p.created_at DESC`,
      [id]
    );

    const principal = new Decimal(loan.principal_amount);
    const interestAmount = loanCalculator.calculateInterest(principal, loan.interest_rate, loan.loan_duration, loan.interest_type, loan.payment_frequency);
    const totalRepayment = principal.plus(interestAmount);
    const totalPaid = paymentsResult.rows.filter(p => !p.is_reversed).reduce((sum, p) => sum.plus(p.amount), new Decimal(0));
    const remainingBalance = totalRepayment.minus(totalPaid);
    const progress = totalRepayment.isZero() ? 0 : (totalPaid.div(totalRepayment).mul(100)).toNumber();
    const nextPayment = scheduleResult.rows.find(s => s.status !== 'paid');

    loan.payment_schedule = scheduleResult.rows;
    loan.payment_history = paymentsResult.rows;
    loan.total_paid = totalPaid.toFixed(2);
    loan.interest_amount = interestAmount.toFixed(2);
    loan.total_repayment = totalRepayment.toFixed(2);
    loan.remaining_balance = remainingBalance.toFixed(2);
    loan.payment_progress = progress.toFixed(2);
    loan.next_payment_date = nextPayment ? nextPayment.payment_date : null;
    loan.next_payment_amount = nextPayment ? nextPayment.total_amount : null;

    res.json({ success: true, data: loan });
  } catch (error) { next(error); }
};

exports.createLoan = async (req, res, next) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const {
      borrower_id, principal_amount, currency_id,
      interest_rate = 0, interest_type = 'none',
      loan_start_date, due_date, loan_duration,
      payment_frequency = 'monthly', notes, co_id
    } = req.body;

    const borrowerCheck = await client.query('SELECT id, co_id, created_by FROM borrowers WHERE id = $1', [borrower_id]);
    if (borrowerCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Borrower not found', code: 'BORROWER_NOT_FOUND' });
    }
    if (!isOwner(req.user) && (borrowerCheck.rows[0].co_id || borrowerCheck.rows[0].created_by) !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Access denied to another CO borrower', code: 'FORBIDDEN' });
    }

    const currencyCheck = await client.query('SELECT id, code FROM currencies WHERE id = $1', [currency_id]);
    if (currencyCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Currency not found', code: 'CURRENCY_NOT_FOUND' });
    }
    const currCode = currencyCheck.rows[0].code;
    if (isOwner(req.user) && co_id) {
      const coCheck = await client.query(
        "SELECT id FROM users WHERE id = $1 AND role IN ('co', 'staff') AND is_active = true",
        [co_id]
      );
      if (coCheck.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'Selected CO is not active or does not exist', code: 'INVALID_CO' });
      }
    }
    const assignedCoId = isOwner(req.user) ? (co_id || borrowerCheck.rows[0].co_id || req.user.id) : req.user.id;
    if ((borrowerCheck.rows[0].co_id || borrowerCheck.rows[0].created_by) !== assignedCoId) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        message: 'Assign the borrower to this CO before creating the loan',
        code: 'CO_ASSIGNMENT_MISMATCH'
      });
    }

    // If created by CO, check capital limit and set status = 'pending' for Owner approval
    const initialStatus = isOwner(req.user) ? 'active' : 'pending';
    if (!isOwner(req.user)) {
      const capRes = await client.query(`
        SELECT u.capital_limit_usd, u.capital_limit_khr,
          COALESCE(SUM(l.principal_amount) FILTER (WHERE l.status IN ('active','overdue','pending') AND c.code = 'USD'), 0) AS used_usd,
          COALESCE(SUM(l.principal_amount) FILTER (WHERE l.status IN ('active','overdue','pending') AND c.code = 'KHR'), 0) AS used_khr
        FROM users u
        LEFT JOIN loans l ON COALESCE(l.co_id, l.created_by) = u.id
        LEFT JOIN currencies c ON c.id = l.currency_id
        WHERE u.id = $1
        GROUP BY u.id
      `, [req.user.id]);

      if (capRes.rows.length > 0) {
        const cap = capRes.rows[0];
        const amt = Number(principal_amount);
        if (currCode === 'USD' && Number(cap.capital_limit_usd) > 0 && (Number(cap.used_usd) + amt) > Number(cap.capital_limit_usd)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: `លើសកញ្ចប់ទុន USD (${cap.used_usd} / ${cap.capital_limit_usd})! សូមស្នើសុំបន្ថែមទុនពី Owner ជាមុនសិន។`
          });
        }
        if (currCode === 'KHR' && Number(cap.capital_limit_khr) > 0 && (Number(cap.used_khr) + amt) > Number(cap.capital_limit_khr)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            success: false,
            message: `លើសកញ្ចប់ទុន KHR (${cap.used_khr} / ${cap.capital_limit_khr})! សូមស្នើសុំបន្ថែមទុនពី Owner ជាមុនសិន។`
          });
        }
      }
    }

    let duration = loan_duration;
    if (!duration && loan_start_date && due_date) {
      duration = moment(due_date).diff(moment(loan_start_date), 'days');
    }

    let loanId;
    let attempts = 0;
    do {
      loanId = IdGenerator.generateLoanId();
      const checkResult = await client.query('SELECT id FROM loans WHERE loan_id = $1', [loanId]);
      if (checkResult.rows.length === 0) break;
      attempts++;
    } while (attempts < 10);

    const id = uuidv4();
    const result = await client.query(
      `INSERT INTO loans (id, loan_id, borrower_id, principal_amount, currency_id, interest_rate, interest_type,
       loan_start_date, due_date, loan_duration, payment_frequency, status, notes, created_by, co_id, approved_by, approved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING *`,
      [id, loanId, borrower_id, principal_amount, currency_id, interest_rate, interest_type,
       loan_start_date, due_date, duration, payment_frequency, initialStatus, notes || null,
       req.user.id, assignedCoId, isOwner(req.user) ? req.user.id : null, isOwner(req.user) ? new Date() : null]
    );

    const loan = result.rows[0];
    const schedule = loanCalculator.generateSchedule(principal_amount, interest_rate, interest_type, loan_start_date, due_date, duration, payment_frequency);

    for (const installment of schedule) {
      await client.query(
        `INSERT INTO payment_schedules (id, loan_id, installment_number, payment_date, principal_amount, interest_amount, total_amount, remaining_amount, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [uuidv4(), id, installment.installment_number, installment.payment_date,
         installment.principal_amount.toFixed(2), installment.interest_amount.toFixed(2),
         installment.total_amount.toFixed(2), installment.remaining_amount.toFixed(2), installment.status]
      );
    }

    await client.query('COMMIT');
    await logAudit(req.user.id, 'CREATE', 'loan', id, null, loan, req.ip, req.headers['user-agent']);

    const principal = new Decimal(principal_amount);
    const interestAmount = loanCalculator.calculateInterest(principal, interest_rate, duration, interest_type, payment_frequency);
    const totalRepayment = principal.plus(interestAmount);
    loan.interest_amount = interestAmount.toFixed(2);
    loan.total_repayment = totalRepayment.toFixed(2);
    loan.payment_schedule = schedule.map(s => ({
      ...s,
      principal_amount: s.principal_amount.toFixed(2),
      interest_amount: s.interest_amount.toFixed(2),
      total_amount: s.total_amount.toFixed(2),
      remaining_amount: s.remaining_amount.toFixed(2)
    }));

    res.status(201).json({
      success: true,
      message: initialStatus === 'pending' ? 'បានបញ្ជូនសំណើកម្ចីទៅ Owner រង់ចាំការអនុម័ត!' : 'Loan created successfully',
      data: loan
    });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
};

exports.updateLoan = async (req, res, next) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const { principal_amount, currency_id, interest_rate, interest_type, loan_start_date, due_date, loan_duration, payment_frequency, notes, status } = req.body;

    const currentResult = await client.query('SELECT * FROM loans WHERE id = $1', [id]);
    if (currentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Loan not found', code: 'LOAN_NOT_FOUND' });
    }
    const currentLoan = currentResult.rows[0];

    if (!isOwner(req.user) && (currentLoan.co_id || currentLoan.created_by) !== req.user.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    const paymentsCheck = await client.query('SELECT COUNT(*) as count FROM payments WHERE loan_id = $1 AND is_reversed = false', [id]);
    const hasPayments = parseInt(paymentsCheck.rows[0].count) > 0;

    if (hasPayments && (principal_amount || interest_rate || interest_type || payment_frequency)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Cannot change principal, interest, or payment frequency for loan with existing payments', code: 'LOAN_HAS_PAYMENTS' });
    }

    const safeStatus = isOwner(req.user) ? status : (status === 'active' ? currentLoan.status : status);
    const result = await client.query(
      `UPDATE loans SET
        principal_amount = COALESCE($1, principal_amount),
        currency_id = COALESCE($2, currency_id),
        interest_rate = COALESCE($3, interest_rate),
        interest_type = COALESCE($4, interest_type),
        loan_start_date = COALESCE($5, loan_start_date),
        due_date = COALESCE($6, due_date),
        loan_duration = COALESCE($7, loan_duration),
        payment_frequency = COALESCE($8, payment_frequency),
        notes = $9,
        status = COALESCE($10, status),
        updated_at = NOW()
       WHERE id = $11
       RETURNING *`,
      [principal_amount, currency_id, interest_rate, interest_type, loan_start_date, due_date,
       loan_duration, payment_frequency, notes !== undefined ? notes : currentLoan.notes, safeStatus, id]
    );

    const updatedLoan = result.rows[0];
    if (!hasPayments && (principal_amount || interest_rate || interest_type || loan_start_date || due_date || loan_duration || payment_frequency)) {
      await client.query('DELETE FROM payment_schedules WHERE loan_id = $1', [id]);
      const schedule = loanCalculator.generateSchedule(updatedLoan.principal_amount, updatedLoan.interest_rate, updatedLoan.interest_type, updatedLoan.loan_start_date, updatedLoan.due_date, updatedLoan.loan_duration, updatedLoan.payment_frequency);
      for (const installment of schedule) {
        await client.query(
          `INSERT INTO payment_schedules (id, loan_id, installment_number, payment_date, principal_amount, interest_amount, total_amount, remaining_amount, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [uuidv4(), id, installment.installment_number, installment.payment_date,
           installment.principal_amount.toFixed(2), installment.interest_amount.toFixed(2),
           installment.total_amount.toFixed(2), installment.remaining_amount.toFixed(2), installment.status]
        );
      }
    }

    await client.query('COMMIT');
    await logAudit(req.user.id, 'UPDATE', 'loan', id, currentLoan, updatedLoan, req.ip, req.headers['user-agent']);
    res.json({ success: true, message: 'Loan updated successfully', data: updatedLoan });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally { client.release(); }
};

exports.deleteLoan = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isOwner(req.user)) {
      return res.status(403).json({ success: false, message: 'Only Owner can delete or archive loans' });
    }
    const loanResult = await query('SELECT * FROM loans WHERE id = $1', [id]);
    if (loanResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Loan not found', code: 'LOAN_NOT_FOUND' });
    }
    const loan = loanResult.rows[0];
    const paymentsCheck = await query('SELECT COUNT(*) as count FROM payments WHERE loan_id = $1 AND is_reversed = false', [id]);
    if (parseInt(paymentsCheck.rows[0].count) > 0) {
      await query('UPDATE loans SET status = $1, updated_at = NOW() WHERE id = $2', ['archived', id]);
      await logAudit(req.user.id, 'ARCHIVE', 'loan', id, loan, { status: 'archived' }, req.ip, req.headers['user-agent']);
      return res.json({ success: true, message: 'Loan archived successfully (has payment history)' });
    } else {
      await query('DELETE FROM payment_schedules WHERE loan_id = $1', [id]);
      await query('DELETE FROM loans WHERE id = $1', [id]);
      await logAudit(req.user.id, 'DELETE', 'loan', id, loan, null, req.ip, req.headers['user-agent']);
      return res.json({ success: true, message: 'Loan deleted successfully' });
    }
  } catch (error) { next(error); }
};

exports.getLoansByBorrower = async (req, res, next) => {
  try {
    const { borrowerId } = req.params;
    const params = isOwner(req.user) ? [borrowerId] : [borrowerId, req.user.id];
    const coFilter = isOwner(req.user) ? '' : ' AND COALESCE(l.co_id, l.created_by) = $2';
    const result = await query(
      `SELECT l.*, c.code as currency_code, c.symbol as currency_symbol
       FROM loans l
       JOIN currencies c ON l.currency_id = c.id
       WHERE l.borrower_id = $1 ${coFilter}
       ORDER BY l.created_at DESC`,
      params
    );
    res.json({ success: true, data: result.rows });
  } catch (error) { next(error); }
};
