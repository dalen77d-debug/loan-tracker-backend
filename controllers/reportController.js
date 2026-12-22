const { query } = require('../config/database');
const loanCalculator = require('../services/loanCalculator');
const Decimal = require('decimal.js');
const moment = require('moment');

const isOwner = (user) => ['owner', 'admin'].includes((user || {}).role);


/**
 * GET /api/reports/dashboard - Dashboard statistics
 */
exports.getDashboardStats = async (req, res, next) => {
  try {
    const { period = 'month', start_date, end_date, currency_id } = req.query;
    const ownerView = isOwner(req.user);
    const coParam = ownerView ? [] : [req.user.id];
    const loanCoCond = ownerView ? '' : ' AND COALESCE(l.co_id, l.created_by) = $2';
    const loanOnlyCoCond = ownerView ? '' : ' AND COALESCE(co_id, created_by) = $2';

    const now = moment();
    let startDate, endDate;
    switch (period) {
      case 'today':
        startDate = now.clone().startOf('day').format('YYYY-MM-DD');
        endDate = now.clone().endOf('day').format('YYYY-MM-DD');
        break;
      case 'week':
        startDate = now.clone().startOf('week').format('YYYY-MM-DD');
        endDate = now.clone().endOf('week').format('YYYY-MM-DD');
        break;
      case 'year':
        startDate = now.clone().startOf('year').format('YYYY-MM-DD');
        endDate = now.clone().endOf('year').format('YYYY-MM-DD');
        break;
      case 'custom':
        startDate = start_date || now.clone().startOf('month').format('YYYY-MM-DD');
        endDate = end_date || now.clone().endOf('month').format('YYYY-MM-DD');
        break;
      default:
        startDate = now.clone().startOf('month').format('YYYY-MM-DD');
        endDate = now.clone().endOf('month').format('YYYY-MM-DD');
    }

    const currenciesResult = await query('SELECT * FROM currencies WHERE COALESCE(is_active, true) = true ORDER BY code');
    const currencies = currenciesResult.rows;

    const stats = {
      period: { start: startDate, end: endDate },
      by_currency: [],
      totals: { total_loans: 0, active_loans: 0, paid_loans: 0, overdue_loans: 0 }
    };

    for (const currency of currencies) {
      if (currency_id && currency.id !== currency_id) continue;

      const loansResult = await query(
        `SELECT
          COUNT(*) as total_loans,
          COUNT(*) FILTER (WHERE status = 'active') as active_loans,
          COUNT(*) FILTER (WHERE status = 'paid') as paid_loans,
          COUNT(*) FILTER (WHERE status = 'overdue') as overdue_loans,
          COALESCE(SUM(COALESCE(principal_amount, amount)), 0) as total_lent
        FROM loans WHERE (currency_id = $1 OR UPPER(COALESCE(currency, '')) = $2)${ownerView ? '' : ' AND COALESCE(co_id, created_by) = $3'}`,
        ownerView ? [currency.id, currency.code] : [currency.id, currency.code, req.user.id]
      );
      const loanStats = loansResult.rows[0];

      const payParams = ownerView ? [currency.id, startDate, endDate] : [currency.id, startDate, endDate, req.user.id];
      const paymentsResult = await query(
        `SELECT COALESCE(SUM(p.amount), 0) as total_received
         FROM payments p
         JOIN loans l ON p.loan_id = l.id
         WHERE l.currency_id = $1 AND COALESCE(p.is_reversed, false) = false
         AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
         AND p.payment_date >= $2 AND p.payment_date <= $3${ownerView ? '' : ' AND COALESCE(l.co_id, l.created_by) = $4'}`,
        payParams
      );

      const allPaymentsResult = await query(
        `SELECT COALESCE(SUM(p.amount), 0) as total_received_all
         FROM payments p
         JOIN loans l ON p.loan_id = l.id
         WHERE l.currency_id = $1 AND COALESCE(p.is_reversed, false) = false
         AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')${loanCoCond}`,
        [currency.id, ...coParam]
      );

      const activeLoansResult = await query(
        `SELECT COALESCE(principal_amount, amount) AS principal_amount, interest_rate,
                COALESCE(interest_type, 'simple') AS interest_type,
                COALESCE(loan_duration, 30) AS loan_duration,
                COALESCE(payment_frequency, 'monthly') AS payment_frequency
         FROM loans WHERE currency_id = $1 AND status IN ('active', 'overdue')${loanOnlyCoCond}`,
        [currency.id, ...coParam]
      );

      let totalOutstanding = new Decimal(0);
      let totalInterestExpected = new Decimal(0);
      for (const loan of activeLoansResult.rows) {
        const principal = new Decimal(loan.principal_amount || 0);
        let interest = new Decimal(0);
        try {
          interest = loanCalculator.calculateInterest(
            principal,
            loan.interest_rate || 0,
            loan.loan_duration || 30,
            loan.interest_type || 'simple',
            loan.payment_frequency || 'monthly'
          );
        } catch (_) {
          interest = principal.mul(new Decimal(loan.interest_rate || 0).div(100));
        }
        totalInterestExpected = totalInterestExpected.plus(interest);
        totalOutstanding = totalOutstanding.plus(principal).plus(interest);
      }

      const totalPaidAll = new Decimal(allPaymentsResult.rows[0].total_received_all || 0);
      totalOutstanding = Decimal.max(0, totalOutstanding.minus(totalPaidAll));

      stats.by_currency.push({
        currency_code: currency.code,
        currency_symbol: currency.symbol,
        currency_id: currency.id,
        total_loans: parseInt(loanStats.total_loans, 10),
        active_loans: parseInt(loanStats.active_loans, 10),
        paid_loans: parseInt(loanStats.paid_loans, 10),
        overdue_loans: parseInt(loanStats.overdue_loans, 10),
        total_lent: new Decimal(loanStats.total_lent || 0).toFixed(2),
        total_received: paymentsResult.rows[0].total_received,
        total_received_all: allPaymentsResult.rows[0].total_received_all,
        outstanding_balance: totalOutstanding.toFixed(2),
        interest_expected: totalInterestExpected.toFixed(2)
      });

      stats.totals.total_loans += parseInt(loanStats.total_loans, 10);
      stats.totals.active_loans += parseInt(loanStats.active_loans, 10);
      stats.totals.paid_loans += parseInt(loanStats.paid_loans, 10);
      stats.totals.overdue_loans += parseInt(loanStats.overdue_loans, 10);
    }

    const monthlyStatsResult = await query(
      `SELECT
        TO_CHAR(DATE_TRUNC('month', COALESCE(loan_start_date, created_at::date)), 'YYYY-MM') as month,
        currency_id,
        COUNT(*) as loan_count,
        COALESCE(SUM(COALESCE(principal_amount, amount)), 0) as total_amount
       FROM loans
       WHERE COALESCE(loan_start_date, created_at::date) >= CURRENT_DATE - INTERVAL '12 months'
       ${ownerView ? '' : 'AND COALESCE(co_id, created_by) = $1'}
       GROUP BY 1, currency_id
       ORDER BY month ASC`,
      coParam
    );

    const monthlyPaymentsResult = await query(
      `SELECT
        TO_CHAR(DATE_TRUNC('month', p.payment_date), 'YYYY-MM') as month,
        l.currency_id,
        COUNT(*) as payment_count,
        COALESCE(SUM(p.amount), 0) as total_amount
       FROM payments p
       JOIN loans l ON p.loan_id = l.id
       WHERE p.payment_date >= CURRENT_DATE - INTERVAL '12 months' AND COALESCE(p.is_reversed, false) = false
         AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
       ${ownerView ? '' : 'AND COALESCE(l.co_id, l.created_by) = $1'}
       GROUP BY 1, l.currency_id
       ORDER BY month ASC`,
      coParam
    );

    const recentTransactionsResult = await query(
      `SELECT
        p.id, p.payment_id, p.amount, p.payment_date, p.payment_method,
        COALESCE(l.loan_id, l.loan_code) as loan_id, b.full_name as borrower_name,
        c.code as currency_code, c.symbol as currency_symbol
       FROM payments p
       JOIN loans l ON p.loan_id = l.id
       JOIN borrowers b ON l.borrower_id = b.id
       LEFT JOIN currencies c ON p.currency_id = c.id
       WHERE COALESCE(p.is_reversed, false) = false
         AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
       ${ownerView ? '' : 'AND COALESCE(l.co_id, l.created_by) = $1'}
       ORDER BY p.payment_date DESC, p.created_at DESC
       LIMIT 10`,
      coParam
    );

    let upcomingRows = [];
    let overdueRows = [];
    try {
      const upcomingResult = await query(
        `SELECT
          ps.id, ps.installment_number, ps.payment_date, ps.total_amount, ps.remaining_amount, ps.status,
          COALESCE(l.loan_id, l.loan_code) as loan_id, l.id as loan_db_id, b.full_name as borrower_name, b.phone_number,
          c.code as currency_code, c.symbol as currency_symbol
         FROM payment_schedules ps
         JOIN loans l ON ps.loan_id = l.id
         JOIN borrowers b ON l.borrower_id = b.id
         LEFT JOIN currencies c ON l.currency_id = c.id
         WHERE ps.payment_date >= CURRENT_DATE
         AND ps.payment_date <= CURRENT_DATE + INTERVAL '7 days'
         AND ps.remaining_amount > 0
         AND l.status IN ('active', 'overdue')
         ${ownerView ? '' : 'AND COALESCE(l.co_id, l.created_by) = $1'}
         ORDER BY ps.payment_date ASC
         LIMIT 10`,
        coParam
      );
      upcomingRows = upcomingResult.rows;

      const overdueResult = await query(
        `SELECT
          ps.id, ps.installment_number, ps.payment_date, ps.total_amount, ps.remaining_amount,
          COALESCE(l.loan_id, l.loan_code) as loan_id, l.id as loan_db_id, b.full_name as borrower_name, b.phone_number,
          c.code as currency_code, c.symbol as currency_symbol,
          CURRENT_DATE - ps.payment_date as days_overdue
         FROM payment_schedules ps
         JOIN loans l ON ps.loan_id = l.id
         JOIN borrowers b ON l.borrower_id = b.id
         LEFT JOIN currencies c ON l.currency_id = c.id
         WHERE ps.status = 'overdue' AND ps.remaining_amount > 0
         ${ownerView ? '' : 'AND COALESCE(l.co_id, l.created_by) = $1'}
         ORDER BY ps.payment_date ASC
         LIMIT 10`,
        coParam
      );
      overdueRows = overdueResult.rows;
    } catch (_) {}

    res.json({
      success: true,
      data: {
        ...stats,
        monthly_loans: monthlyStatsResult.rows,
        monthly_payments: monthlyPaymentsResult.rows,
        recent_transactions: recentTransactionsResult.rows,
        upcoming_deadlines: upcomingRows,
        overdue_payments: overdueRows
      }
    });
  } catch (error) {
    const period = req.query.period || 'month';
    const now = moment();
    return res.status(200).json({
      success: true,
      data: {
        period: { start: now.clone().startOf('month').format('YYYY-MM-DD'), end: now.clone().endOf('month').format('YYYY-MM-DD') },
        by_currency: [],
        totals: { total_loans: 0, active_loans: 0, paid_loans: 0, overdue_loans: 0 },
        monthly_loans: [],
        monthly_payments: [],
        recent_transactions: [],
        upcoming_deadlines: [],
        overdue_payments: []
      },
      warning: error.message
    });
  }
};

/**
 * GET /api/reports/loans - Loans report
 */
exports.getLoansReport = async (req, res, next) => {
  try {
    const { start_date, end_date, currency_id, status } = req.query;

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (start_date) {
      whereClause += ` AND l.loan_start_date >= $${paramIndex}`;
      params.push(start_date);
      paramIndex++;
    }
    if (end_date) {
      whereClause += ` AND l.loan_start_date <= $${paramIndex}`;
      params.push(end_date);
      paramIndex++;
    }
    if (currency_id) {
      whereClause += ` AND l.currency_id = $${paramIndex}`;
      params.push(currency_id);
      paramIndex++;
    }
    if (status) {
      whereClause += ` AND l.status = $${paramIndex}`;
      params.push(status);
      paramIndex++;
    }
    if (!isOwner(req.user)) {
      whereClause += ` AND COALESCE(l.co_id, l.created_by) = $${paramIndex}`;
      params.push(req.user.id);
    }

    const result = await query(
      `SELECT
        l.loan_id,
        b.full_name as borrower_name,
        b.phone_number,
        l.principal_amount,
        c.code as currency_code,
        c.symbol as currency_symbol,
        l.interest_rate,
        l.interest_type,
        l.loan_start_date,
        l.due_date,
        l.status,
        COALESCE(SUM(p.amount) FILTER (
          WHERE COALESCE(p.is_reversed, false) = false
            AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
        ), 0) as total_paid
       FROM loans l
       JOIN borrowers b ON l.borrower_id = b.id
       JOIN currencies c ON l.currency_id = c.id
       LEFT JOIN payments p ON l.id = p.loan_id
       ${whereClause}
       GROUP BY l.id, b.full_name, b.phone_number, c.code, c.symbol
       ORDER BY l.loan_start_date DESC`,
      params
    );

    // Add calculated fields
    const loans = result.rows.map(loan => {
      const principal = new Decimal(loan.principal_amount);
      const totalPaid = new Decimal(loan.total_paid);
      const interest = loanCalculator.calculateInterest(principal, loan.interest_rate, moment(loan.due_date).diff(moment(loan.loan_start_date), 'days'), loan.interest_type, 'monthly');
      const totalRepayment = principal.plus(interest);
      const remaining = totalRepayment.minus(totalPaid);

      return {
        ...loan,
        interest_amount: interest.toFixed(2),
        total_repayment: totalRepayment.toFixed(2),
        remaining_balance: remaining.toFixed(2)
      };
    });

    res.json({
      success: true,
      data: loans
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/payments - Payments report
 */
exports.getPaymentsReport = async (req, res, next) => {
  try {
    const { start_date, end_date, currency_id, payment_method } = req.query;

    let whereClause = 'WHERE p.is_reversed = false';
    const params = [];
    let paramIndex = 1;

    if (start_date) {
      whereClause += ` AND p.payment_date >= $${paramIndex}`;
      params.push(start_date);
      paramIndex++;
    }
    if (end_date) {
      whereClause += ` AND p.payment_date <= $${paramIndex}`;
      params.push(end_date);
      paramIndex++;
    }
    if (currency_id) {
      whereClause += ` AND p.currency_id = $${paramIndex}`;
      params.push(currency_id);
      paramIndex++;
    }
    if (payment_method) {
      whereClause += ` AND p.payment_method = $${paramIndex}`;
      params.push(payment_method);
      paramIndex++;
    }
    if (!isOwner(req.user)) {
      whereClause += ` AND COALESCE(l.co_id, l.created_by) = $${paramIndex}`;
      params.push(req.user.id);
    }

    const result = await query(
      `SELECT
        p.payment_id,
        p.payment_date,
        p.amount,
        c.code as currency_code,
        c.symbol as currency_symbol,
        p.payment_method,
        p.reference_number,
        l.loan_id,
        b.full_name as borrower_name
       FROM payments p
       JOIN loans l ON p.loan_id = l.id
       JOIN borrowers b ON l.borrower_id = b.id
       JOIN currencies c ON p.currency_id = c.id
       ${whereClause}
       ORDER BY p.payment_date DESC`,
      params
    );

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/overdue - Overdue loans report
 */
exports.getOverdueReport = async (req, res, next) => {
  try {
    const params = [];
    const coFilter = isOwner(req.user) ? '' : ' AND COALESCE(l.co_id, l.created_by) = $1';
    if (!isOwner(req.user)) params.push(req.user.id);
    const result = await query(
      `SELECT
        l.loan_id,
        b.full_name as borrower_name,
        b.phone_number,
        l.principal_amount,
        c.code as currency_code,
        c.symbol as currency_symbol,
        l.loan_start_date,
        l.due_date,
        COALESCE(SUM(p.amount) FILTER (
          WHERE COALESCE(p.is_reversed, false) = false
            AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
        ), 0) as total_paid,
        COUNT(ps.id) FILTER (WHERE ps.status = 'overdue') as overdue_installments,
        COALESCE(SUM(ps.remaining_amount) FILTER (WHERE ps.status = 'overdue'), 0) as overdue_amount,
        MIN(ps.payment_date) FILTER (WHERE ps.status = 'overdue') as first_overdue_date
       FROM loans l
       JOIN borrowers b ON l.borrower_id = b.id
       JOIN currencies c ON l.currency_id = c.id
       LEFT JOIN payments p ON l.id = p.loan_id
       LEFT JOIN payment_schedules ps ON l.id = ps.loan_id
       WHERE l.status = 'overdue'${coFilter}
       GROUP BY l.id, b.full_name, b.phone_number, c.code, c.symbol
       ORDER BY first_overdue_date ASC`,
      params
    );

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/outstanding - Outstanding balance report
 */
exports.getOutstandingReport = async (req, res, next) => {
  try {
    const { currency_id } = req.query;

    let whereClause = `WHERE l.status IN ('active', 'overdue')`;
    const params = [];

    if (currency_id) {
      whereClause += ` AND l.currency_id = $${params.length + 1}`;
      params.push(currency_id);
    }
    if (!isOwner(req.user)) {
      whereClause += ` AND COALESCE(l.co_id, l.created_by) = $${params.length + 1}`;
      params.push(req.user.id);
    }

    const result = await query(
      `SELECT
        l.loan_id,
        b.full_name as borrower_name,
        b.phone_number,
        l.principal_amount,
        l.interest_rate,
        l.interest_type,
        l.loan_duration,
        l.payment_frequency,
        c.code as currency_code,
        c.symbol as currency_symbol,
        COALESCE(SUM(p.amount) FILTER (
          WHERE COALESCE(p.is_reversed, false) = false
            AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
        ), 0) as total_paid
       FROM loans l
       JOIN borrowers b ON l.borrower_id = b.id
       JOIN currencies c ON l.currency_id = c.id
       LEFT JOIN payments p ON l.id = p.loan_id
       ${whereClause}
       GROUP BY l.id, b.full_name, b.phone_number, c.code, c.symbol
       ORDER BY l.due_date ASC`,
      params
    );

    const loans = result.rows.map(loan => {
      const principal = new Decimal(loan.principal_amount);
      const totalPaid = new Decimal(loan.total_paid);
      const interest = loanCalculator.calculateInterest(principal, loan.interest_rate, loan.loan_duration, loan.interest_type, loan.payment_frequency);
      const totalRepayment = principal.plus(interest);
      const remaining = totalRepayment.minus(totalPaid);

      return {
        ...loan,
        interest_amount: interest.toFixed(2),
        total_repayment: totalRepayment.toFixed(2),
        outstanding_balance: remaining.toFixed(2)
      };
    });

    res.json({
      success: true,
      data: loans
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/interest-income - Interest income report
 */
exports.getInterestIncomeReport = async (req, res, next) => {
  try {
    const { start_date, end_date, currency_id } = req.query;

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (start_date) {
      whereClause += ` AND l.loan_start_date >= $${paramIndex}`;
      params.push(start_date);
      paramIndex++;
    }
    if (end_date) {
      whereClause += ` AND l.loan_start_date <= $${paramIndex}`;
      params.push(end_date);
      paramIndex++;
    }
    if (currency_id) {
      whereClause += ` AND l.currency_id = $${paramIndex}`;
      params.push(currency_id);
      paramIndex++;
    }
    if (!isOwner(req.user)) {
      whereClause += ` AND COALESCE(l.co_id, l.created_by) = $${paramIndex}`;
      params.push(req.user.id);
    }

    const result = await query(
      `SELECT
        l.loan_id,
        b.full_name as borrower_name,
        l.principal_amount,
        l.interest_rate,
        l.interest_type,
        l.loan_duration,
        l.payment_frequency,
        l.loan_start_date,
        c.code as currency_code,
        c.symbol as currency_symbol,
        COALESCE(SUM(p.amount) FILTER (
          WHERE COALESCE(p.is_reversed, false) = false
            AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
        ), 0) as total_paid
       FROM loans l
       JOIN borrowers b ON l.borrower_id = b.id
       JOIN currencies c ON l.currency_id = c.id
       LEFT JOIN payments p ON l.id = p.loan_id
       ${whereClause}
       GROUP BY l.id, b.full_name, c.code, c.symbol
       ORDER BY l.loan_start_date DESC`,
      params
    );

    const loans = result.rows.map(loan => {
      const principal = new Decimal(loan.principal_amount);
      const interest = loanCalculator.calculateInterest(principal, loan.interest_rate, loan.loan_duration, loan.interest_type, loan.payment_frequency);

      // Interest income is proportional to payments made
      const totalPaid = new Decimal(loan.total_paid);
      const totalRepayment = principal.plus(interest);
      const interestIncome = totalPaid.isZero() ? new Decimal(0) : interest.mul(totalPaid).div(totalRepayment);

      return {
        ...loan,
        total_interest: interest.toFixed(2),
        interest_income: interestIncome.toFixed(2)
      };
    });

    res.json({
      success: true,
      data: loans
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reports/borrowers - Borrower report
 */
exports.getBorrowersReport = async (req, res, next) => {
  try {
    const ownerView = isOwner(req.user);
    const params = ownerView ? [] : [req.user.id];
    const result = await query(
      `SELECT
        b.id,
        b.full_name,
        b.phone_number,
        b.email,
        b.created_at,
        COUNT(DISTINCT l.id) as total_loans,
        COUNT(DISTINCT l.id) FILTER (WHERE l.status = 'active') as active_loans,
        COUNT(DISTINCT l.id) FILTER (WHERE l.status = 'paid') as paid_loans,
        COUNT(DISTINCT l.id) FILTER (WHERE l.status = 'overdue') as overdue_loans,
        COALESCE(SUM(p.amount) FILTER (
          WHERE COALESCE(p.is_reversed, false) = false
            AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
        ), 0) as total_paid
       FROM borrowers b
       LEFT JOIN loans l ON b.id = l.borrower_id${ownerView ? '' : ' AND COALESCE(l.co_id, l.created_by) = $1'}
       LEFT JOIN payments p ON l.id = p.loan_id
       ${ownerView ? '' : 'WHERE COALESCE(b.co_id, b.created_by) = $1'}
       GROUP BY b.id
       ORDER BY b.full_name ASC`,
      params
    );

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    next(error);
  }
};

