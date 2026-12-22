const { pool } = require('../config/database');
const loanCalculator = require('./loanCalculator');


const REMINDER_TYPE = 'reminder_3d';


function formatAmount(amount, currency) {
  const value = Number(amount) || 0;
  return currency === 'KHR' ? String(Math.round(value)) : value.toFixed(2);
}

function buildReminderMessages(row, amountDue) {
  const paymentDate = new Date(row.payment_date).toISOString().slice(0, 10);
  const amount = formatAmount(amountDue, row.currency);
  return {
    title_km: 'រំលឹក៖ ដល់ថ្ងៃបង់ប្រាក់/ការប្រាក់ក្នុងរយៈពេល ៣ ថ្ងៃទៀត',
    message_km: `សួស្តី ${row.borrower_name}, កម្ចីលេខ ${row.loan_code} របស់អ្នកនឹងដល់ថ្ងៃបង់ប្រាក់ (ដើម + ការប្រាក់: ${amount} ${row.currency}) នៅថ្ងៃទី ${paymentDate}។ សូមត្រៀមបង់ប្រាក់ចូលគណនីធនាគាររបស់ Owner និងភ្ជាប់វិក្កយបត្រតាមប្រព័ន្ធ។`,
    title_en: 'Reminder: Interest/Repayment Due in 3 Days',
    message_en: `Hi ${row.borrower_name}, your loan ${row.loan_code} has a payment (principal + interest: ${amount} ${row.currency}) due on ${paymentDate}. Please prepare to pay to the Owner's bank account and upload your receipt.`
  };
}

async function generateUpcomingRepaymentReminders(userId = null) {
  const result = await pool.query(
    `WITH due_payments AS (
       SELECT l.id AS loan_id, b.id AS borrower_id, b.full_name AS borrower_name,
              l.loan_id AS loan_code, COALESCE(c.code, 'USD') AS currency,
              ps.payment_date, SUM(ps.remaining_amount)::numeric AS amount_due,
              NULL::numeric AS principal_amount, NULL::numeric AS interest_rate,
              NULL::varchar AS interest_type, NULL::integer AS loan_duration,
              NULL::varchar AS payment_frequency
       FROM loans l
       JOIN borrowers b ON b.id = l.borrower_id
       JOIN payment_schedules ps ON ps.loan_id = l.id
       LEFT JOIN currencies c ON c.id = l.currency_id
       WHERE l.status = 'active'
         AND ps.status IN ('pending', 'unpaid', 'scheduled', 'due_soon', 'partially_paid')
         AND ps.remaining_amount > 0
         AND ps.payment_date = CURRENT_DATE + INTERVAL '3 days'
       GROUP BY l.id, b.id, b.full_name, l.loan_id, c.code, ps.payment_date

       UNION ALL

       SELECT l.id AS loan_id, b.id AS borrower_id, b.full_name AS borrower_name,
              l.loan_id AS loan_code, COALESCE(c.code, 'USD') AS currency,
              l.due_date AS payment_date, NULL::numeric AS amount_due,
              l.principal_amount, l.interest_rate, l.interest_type,
              l.loan_duration, l.payment_frequency
       FROM loans l
       JOIN borrowers b ON b.id = l.borrower_id
       LEFT JOIN currencies c ON c.id = l.currency_id
       WHERE l.status = 'active'
         AND l.due_date = CURRENT_DATE + INTERVAL '3 days'
         AND NOT EXISTS (
           SELECT 1
           FROM payment_schedules ps
           WHERE ps.loan_id = l.id
             AND ps.payment_date = l.due_date
             AND ps.status IN ('pending', 'unpaid', 'scheduled', 'due_soon', 'partially_paid')
             AND ps.remaining_amount > 0
         )
     )
     SELECT due_payments.*,
            customer.id AS user_id,
            COALESCE(due_payments.amount_due, 0)::numeric AS scheduled_amount,
            COALESCE((
              SELECT SUM(p.amount)
              FROM payments p
              WHERE p.loan_id = due_payments.loan_id
                AND COALESCE(p.is_reversed, false) = false
                AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
            ), 0)::numeric AS total_paid
     FROM due_payments
     JOIN borrowers b ON b.id = due_payments.borrower_id
     JOIN LATERAL (
       SELECT u.id
       FROM users u
       WHERE LOWER(u.role) IN ('customer', 'borrower')
         AND (
           u.id = b.user_id
           OR u.borrower_id = b.id
           OR (COALESCE(b.email, '') <> '' AND LOWER(u.email) = LOWER(b.email))
         )
       ORDER BY CASE
         WHEN u.id = b.user_id THEN 0
         WHEN u.borrower_id = b.id THEN 1
         ELSE 2
       END
       LIMIT 1
     ) customer ON true
     WHERE ($1::uuid IS NULL OR customer.id = $1)`,
    [userId]
  );

  let insertedCount = 0;
  for (const row of result.rows) {
    let amountDue = Number(row.scheduled_amount);
    if (row.amount_due === null) {
      const interest = loanCalculator.calculateInterest(
        row.principal_amount,
        row.interest_rate,
        row.loan_duration,
        row.interest_type,
        row.payment_frequency
      );
      amountDue = Math.max(0, Number(row.principal_amount) + interest.toNumber() - Number(row.total_paid));
    }
    if (amountDue <= 0) continue;

    const messages = buildReminderMessages(row, amountDue);
    const inserted = await pool.query(
      `INSERT INTO notifications
         (user_id, borrower_id, loan_id, payment_date, reminder_type,
          title_km, message_km, title_en, message_en, category,
          entity_type, entity_id, target_path)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'reminder', 'loan', $3, 'customer-portal.html#repayment-schedule')
       ON CONFLICT (user_id, loan_id, payment_date, reminder_type) DO NOTHING
       RETURNING id`,
      [
        row.user_id,
        row.borrower_id,
        row.loan_id,
        row.payment_date,
        REMINDER_TYPE,
        messages.title_km,
        messages.message_km,
        messages.title_en,
        messages.message_en
      ]
    );
    insertedCount += inserted.rowCount;
  }

  return insertedCount;
}

module.exports = { generateUpcomingRepaymentReminders, REMINDER_TYPE };
