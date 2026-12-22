const { query, getClient } = require('../config/database');
const { logAudit } = require('../utils/audit');


/**
 * GET /api/settings - Get all settings
 */
exports.getAllSettings = async (req, res, next) => {
  try {
    const result = await query('SELECT key, value, description FROM settings ORDER BY key');
    const settings = {};
    result.rows.forEach(row => {
      settings[row.key] = row.value;
    });

    res.json({
      success: true,
      data: settings
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Unable to load exchange rates'
    });
  }
};

/**
 * GET /api/settings/:key - Get single setting
 */
exports.getSetting = async (req, res, next) => {
  try {
    const { key } = req.params;
    const result = await query('SELECT key, value, description FROM settings WHERE key = $1', [key]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Setting not found',
        code: 'SETTING_NOT_FOUND'
      });
    }

    res.json({
      success: true,
      data: result.rows[0]
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/settings/:key - Update setting (admin only)
 */
exports.updateSetting = async (req, res, next) => {
  try {
    const { key } = req.params;
    const { value } = req.body;

    // Get current setting
    const currentResult = await query('SELECT * FROM settings WHERE key = $1', [key]);
    if (currentResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Setting not found',
        code: 'SETTING_NOT_FOUND'
      });
    }
    const currentSetting = currentResult.rows[0];

    const result = await query(
      `UPDATE settings SET value = $1, updated_by = $2, updated_at = NOW()
       WHERE key = $3 RETURNING *`,
      [JSON.stringify(value), req.user.id, key]
    );

    // Log audit
    await logAudit(req.user.id, 'UPDATE', 'setting', null, currentSetting, result.rows[0], req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Setting updated successfully',
      data: result.rows[0]
    });
  } catch (error) {
    next(error);
  }
};

exports.updateOwnerPaymentInstructions = async (req, res, next) => {
  const fields = {
    owner_bank_name: String(req.body.owner_bank_name || '').trim(),
    owner_bank_account_name: String(req.body.owner_bank_account_name || '').trim(),
    owner_bank_account_number: String(req.body.owner_bank_account_number || '').trim(),
    owner_bank_qr: String(req.body.owner_bank_qr || '').trim()
  };
  if (fields.owner_bank_name.length > 120 || fields.owner_bank_account_name.length > 255 || fields.owner_bank_account_number.length > 120) {
    return res.status(400).json({ success: false, message: 'Bank details exceed the allowed length' });
  }
  if (
    fields.owner_bank_qr
    && (
      fields.owner_bank_qr.length > 2.1 * 1024 * 1024
      || !/^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(fields.owner_bank_qr)
    )
  ) {
    return res.status(400).json({ success: false, message: 'QR code must be a PNG, JPEG, or WebP image under 10 MB' });
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const updated = {};
    const auditEntries = [];
    for (const [key, value] of Object.entries(fields)) {
      const current = await client.query('SELECT * FROM settings WHERE key = $1 FOR UPDATE', [key]);
      if (!current.rows.length) {
        throw new Error(`Missing payment setting: ${key}`);
      }
      const result = await client.query(
        `UPDATE settings SET value = $1, updated_by = $2, updated_at = NOW()
         WHERE key = $3 RETURNING key, value`,
        [JSON.stringify(value), req.user.id, key]
      );
      updated[key] = result.rows[0].value;
      auditEntries.push({ oldValue: current.rows[0], newValue: result.rows[0] });
    }
    await client.query('COMMIT');
    await Promise.all(auditEntries.map(entry =>
      logAudit(req.user.id, 'UPDATE', 'setting', null, entry.oldValue, entry.newValue, req.ip, req.headers['user-agent'])
    ));
    res.json({ success: true, message: 'Owner payment instructions updated', data: updated });
  } catch (error) {
    await client.query('ROLLBACK');
    next(error);
  } finally {
    client.release();
  }
};

/**
 * GET /api/currencies - Get all currencies
 */
exports.getCurrencies = async (req, res, next) => {
  try {
    const result = await query('SELECT * FROM currencies ORDER BY code');
    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/currencies/exchange-rates - Get exchange rates
 */
exports.getExchangeRates = async (req, res, next) => {
  try {
    const result = await query(
      `SELECT
        er.id, er.rate, er.effective_date,
        fc.code as from_currency, fc.symbol as from_symbol,
        tc.code as to_currency, tc.symbol as to_symbol
       FROM exchange_rates er
       JOIN currencies fc ON er.from_currency_id = fc.id
       JOIN currencies tc ON er.to_currency_id = tc.id
       ORDER BY er.effective_date DESC`
    );

    res.json({
      success: true,
      data: result.rows
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Unable to load exchange rates'
    });
  }
};

/**
 * POST /api/currencies/exchange-rates - Add/update exchange rate (admin only)
 */
exports.updateExchangeRate = async (req, res, next) => {
  try {
    const { from_currency_id, to_currency_id, rate, effective_date } = req.body;

    const result = await query(
      `INSERT INTO exchange_rates (from_currency_id, to_currency_id, rate, effective_date, created_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (from_currency_id, to_currency_id, effective_date)
       DO UPDATE SET rate = EXCLUDED.rate, created_by = EXCLUDED.created_by
       RETURNING *`,
      [from_currency_id, to_currency_id, rate, effective_date || new Date().toISOString().split('T')[0], req.user.id]
    );

    await logAudit(req.user.id, 'CREATE', 'exchange_rate', result.rows[0].id, null, result.rows[0], req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Exchange rate updated successfully',
      data: result.rows[0]
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/reminders - Get reminders
 */
exports.getReminders = async (req, res, next) => {
  try {
    const { sent, type } = req.query;

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (sent !== undefined) {
      whereClause += ` AND r.is_sent = $${paramIndex}`;
      params.push(sent === 'true');
      paramIndex++;
    }

    if (type) {
      whereClause += ` AND r.reminder_type = $${paramIndex}`;
      params.push(type);
      paramIndex++;
    }

    const result = await query(
      `SELECT
        r.*,
        l.loan_id,
        b.full_name as borrower_name,
        b.phone_number,
        c.code as currency_code
       FROM reminders r
       JOIN loans l ON r.loan_id = l.id
       JOIN borrowers b ON l.borrower_id = b.id
       JOIN currencies c ON l.currency_id = c.id
       ${whereClause}
       ORDER BY r.reminder_date ASC`,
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
 * POST /api/reminders/generate - Generate reminders for upcoming/overdue payments
 */
exports.generateReminders = async (req, res, next) => {
  try {
    const { query: dbQuery } = require('../config/database');

    // Get reminder days setting
    const settingsResult = await query("SELECT value FROM settings WHERE key = 'reminder_days_before'");
    const daysBefore = settingsResult.rows.length > 0 ? parseInt(settingsResult.rows[0].value) : 3;

    // Generate upcoming reminders
    const upcomingResult = await query(
      `INSERT INTO reminders (loan_id, payment_schedule_id, reminder_type, reminder_date)
       SELECT
         ps.loan_id,
         ps.id,
         'upcoming',
         ps.payment_date - INTERVAL '${daysBefore} days'
       FROM payment_schedules ps
       JOIN loans l ON ps.loan_id = l.id
       WHERE ps.payment_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '${daysBefore} days'
       AND ps.remaining_amount > 0
       AND l.status IN ('active', 'overdue')
       AND NOT EXISTS (
         SELECT 1 FROM reminders r
         WHERE r.payment_schedule_id = ps.id AND r.reminder_type = 'upcoming'
       )
       RETURNING id`
    );

    // Generate overdue reminders
    const overdueResult = await query(
      `INSERT INTO reminders (loan_id, payment_schedule_id, reminder_type, reminder_date)
       SELECT
         ps.loan_id,
         ps.id,
         'overdue',
         CURRENT_DATE
       FROM payment_schedules ps
       JOIN loans l ON ps.loan_id = l.id
       WHERE ps.status = 'overdue' AND ps.remaining_amount > 0
       AND NOT EXISTS (
         SELECT 1 FROM reminders r
         WHERE r.payment_schedule_id = ps.id AND r.reminder_type = 'overdue' AND r.reminder_date = CURRENT_DATE
       )
       RETURNING id`
    );

    res.json({
      success: true,
      message: `Generated ${upcomingResult.rowCount} upcoming and ${overdueResult.rowCount} overdue reminders`,
      data: {
        upcoming: upcomingResult.rowCount,
        overdue: overdueResult.rowCount
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/audit-logs - Get audit logs (admin only)
 */
exports.getAuditLogs = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 50;
    const offset = (page - 1) * limit;
    const entityType = req.query.entity_type || '';
    const userId = req.query.user_id || '';

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (entityType) {
      whereClause += ` AND a.entity_type = $${paramIndex}`;
      params.push(entityType);
      paramIndex++;
    }

    if (userId) {
      whereClause += ` AND a.user_id = $${paramIndex}`;
      params.push(userId);
      paramIndex++;
    }

    const countResult = await query(`SELECT COUNT(*) FROM audit_logs a ${whereClause}`, params);
    const total = parseInt(countResult.rows[0].count);

    const result = await query(
      `SELECT
        a.*,
        u.full_name as user_name,
        u.username
       FROM audit_logs a
       LEFT JOIN users u ON a.user_id = u.id
       ${whereClause}
       ORDER BY a.created_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...params, limit, offset]
    );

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