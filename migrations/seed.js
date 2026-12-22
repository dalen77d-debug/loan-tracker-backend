const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/database');
const Decimal = require('decimal.js');


async function seedDatabase() {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Check if data already exists
    const userCheck = await client.query('SELECT COUNT(*) FROM users');
    if (parseInt(userCheck.rows[0].count) > 0) {
      console.log('Database already seeded, skipping...');
      await client.query('ROLLBACK');
      return;
    }

    // Hash password for default users
    const passwordHash = await bcrypt.hash('admin123', 10);

    // Insert admin user
    const adminId = uuidv4();
    await client.query(
      `INSERT INTO users (id, username, email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [adminId, 'admin', 'menghongkhon180@gmail.com', passwordHash, 'Admin User', 'admin']
    );

    // Insert staff user
    const staffId = uuidv4();
    await client.query(
      `INSERT INTO users (id, username, email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [staffId, 'staff', 'staff@loantracker.com', passwordHash, 'Staff User', 'staff']
    );

    // Insert borrowers
    const borrowers = [
      { name: 'សុខ សុខា', phone: '012 345 678', email: 'sok.sokha@example.com', address: 'ភ្នំពេញ', national_id: '123456789', notes: 'កម្មករឯកជន' },
      { name: 'ចាន់ សុភាព', phone: '015 987 654', email: 'chan.sopheap@example.com', address: 'សៀមរាប', national_id: '987654321', notes: 'អ្នកជំនាញកសិកម្ម' },
      { name: 'លី មានចៅ', phone: '016 456 789', email: 'ly.meanchey@example.com', address: 'បន្ទាយមានជ័យ', national_id: '456789123', notes: 'អ្នកដឹកជញ្ជូន' },
      { name: 'John Smith', phone: '017 321 654', email: 'john.smith@example.com', address: 'Phnom Penh', national_id: '321654987', notes: 'Business owner' },
      { name: 'Maria Garcia', phone: '018 654 321', email: 'maria.garcia@example.com', address: 'Siem Reap', national_id: '654987321', notes: 'Teacher' },
    ];

    const borrowerIds = [];
    for (const borrower of borrowers) {
      const id = uuidv4();
      borrowerIds.push(id);
      await client.query(
        `INSERT INTO borrowers (id, full_name, phone_number, email, address, national_id, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [id, borrower.name, borrower.phone, borrower.email, borrower.address, borrower.national_id, borrower.notes, adminId]
      );
    }

    // Get currency IDs
    const usdResult = await client.query("SELECT id FROM currencies WHERE code = 'USD'");
    const khrResult = await client.query("SELECT id FROM currencies WHERE code = 'KHR'");
    const usdId = usdResult.rows[0].id;
    const khrId = khrResult.rows[0].id;

    // Insert loans with different configurations
    const loansData = [
      {
        loan_id: 'LN-2024001',
        borrower_id: borrowerIds[0],
        principal: new Decimal('5000.00'),
        currency_id: usdId,
        interest_rate: new Decimal('12.00'),
        interest_type: 'reducing',
        start_date: '2024-01-15',
        due_date: '2025-01-15',
        duration: 365,
        frequency: 'monthly',
        status: 'active',
        notes: 'Business expansion loan',
      },
      {
        loan_id: 'LN-2024002',
        borrower_id: borrowerIds[1],
        principal: new Decimal('20000000.00'),
        currency_id: khrId,
        interest_rate: new Decimal('18.00'),
        interest_type: 'flat',
        start_date: '2024-03-01',
        due_date: '2024-09-01',
        duration: 184,
        frequency: 'monthly',
        status: 'active',
        notes: 'Agricultural equipment loan',
      },
      {
        loan_id: 'LN-2024003',
        borrower_id: borrowerIds[2],
        principal: new Decimal('10000.00'),
        currency_id: usdId,
        interest_rate: new Decimal('15.00'),
        interest_type: 'reducing',
        start_date: '2023-06-01',
        due_date: '2024-06-01',
        duration: 365,
        frequency: 'monthly',
        status: 'paid',
        notes: 'Home renovation - fully paid',
      },
      {
        loan_id: 'LN-2024004',
        borrower_id: borrowerIds[3],
        principal: new Decimal('3000.00'),
        currency_id: usdId,
        interest_rate: new Decimal('10.00'),
        interest_type: 'none',
        start_date: '2024-05-01',
        due_date: '2024-11-01',
        duration: 184,
        frequency: 'monthly',
        status: 'active',
        notes: 'Personal loan - no interest',
      },
      {
        loan_id: 'LN-2024005',
        borrower_id: borrowerIds[4],
        principal: new Decimal('8000.00'),
        currency_id: usdId,
        interest_rate: new Decimal('14.00'),
        interest_type: 'reducing',
        start_date: '2024-02-01',
        due_date: '2024-08-01',
        duration: 182,
        frequency: 'monthly',
        status: 'overdue',
        notes: 'Overdue loan - needs attention',
      },
    ];

    const loanIds = [];
    for (const loan of loansData) {
      const id = uuidv4();
      loanIds.push({ id, ...loan });

      // Calculate total interest and repayment
      let totalInterest = new Decimal(0);
      if (loan.interest_type === 'flat') {
        totalInterest = loan.principal.mul(loan.interest_rate).div(100).mul(loan.duration).div(365);
      } else if (loan.interest_type === 'reducing') {
        // Approximate for reducing balance
        totalInterest = loan.principal.mul(loan.interest_rate).div(100).mul(loan.duration).div(365).div(2);
      }
      const totalRepayment = loan.principal.plus(totalInterest);

      await client.query(
        `INSERT INTO loans (id, loan_id, borrower_id, principal_amount, currency_id, interest_rate, interest_type,
         loan_start_date, due_date, loan_duration, payment_frequency, status, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [id, loan.loan_id, loan.borrower_id, loan.principal.toFixed(2), loan.currency_id,
         loan.interest_rate.toFixed(2), loan.interest_type, loan.start_date, loan.due_date,
         loan.duration, loan.frequency, loan.status, loan.notes, adminId]
      );

      // Generate payment schedule
      await generatePaymentSchedule(client, id, loan, totalRepayment);
    }

    // Insert some payments for existing loans
    // Loan 1 (active) - 3 payments made
    await insertPayment(client, loanIds[0].id, new Decimal('500.00'), usdId, '2024-02-15', 'cash', 'REF001', 'Monthly payment', adminId);
    await insertPayment(client, loanIds[0].id, new Decimal('500.00'), usdId, '2024-03-15', 'bank_transfer', 'REF002', 'Monthly payment', adminId);
    await insertPayment(client, loanIds[0].id, new Decimal('500.00'), usdId, '2024-04-15', 'aba', 'REF003', 'Monthly payment', adminId);

    // Loan 2 (active) - 2 payments made
    await insertPayment(client, loanIds[1].id, new Decimal('4000000.00'), khrId, '2024-04-01', 'cash', 'REF004', 'Monthly payment', adminId);
    await insertPayment(client, loanIds[1].id, new Decimal('4000000.00'), khrId, '2024-05-01', 'bank_transfer', 'REF005', 'Monthly payment', adminId);

    // Loan 3 (paid) - fully paid
    await insertPayment(client, loanIds[2].id, new Decimal('10000.00'), usdId, '2024-05-15', 'bank_transfer', 'REF006', 'Full payment', adminId);

    // Loan 4 (active) - 1 payment made
    await insertPayment(client, loanIds[3].id, new Decimal('500.00'), usdId, '2024-06-01', 'cash', 'REF007', 'Monthly payment', adminId);

    // Loan 5 (overdue) - 1 payment made, 2 overdue
    await insertPayment(client, loanIds[4].id, new Decimal('1000.00'), usdId, '2024-03-01', 'cash', 'REF008', 'Monthly payment', adminId);

    // Insert reminders
    await client.query(
      `INSERT INTO reminders (loan_id, reminder_type, reminder_date, is_sent)
       VALUES ($1, $2, $3, $4)`,
      [loanIds[4].id, 'overdue', '2024-07-01', true]
    );

    await client.query(
      `INSERT INTO reminders (loan_id, reminder_type, reminder_date, is_sent)
       VALUES ($1, $2, $3, $4)`,
      [loanIds[0].id, 'upcoming', '2024-05-12', false]
    );

    // Insert audit logs
    await client.query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, new_data)
       VALUES ($1, $2, $3, $4, $5)`,
      [adminId, 'CREATE', 'user', adminId, JSON.stringify({ username: 'admin', role: 'admin' })]
    );

    await client.query('COMMIT');
    console.log('Database seeded successfully!');
    console.log('Default login credentials:');
    console.log('  Admin: menghongkhon180@gmail.com / admin123');
    console.log('  Staff: staff / admin123');

  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Seeding failed:', error);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

async function generatePaymentSchedule(client, loanId, loan, totalRepayment) {
  const { v4: uuidv4 } = require('uuid');
  const Decimal = require('decimal.js');

  let numInstallments = 0;
  let intervalDays = 0;

  switch (loan.frequency) {
    case 'daily':
      numInstallments = loan.duration;
      intervalDays = 1;
      break;
    case 'weekly':
      numInstallments = Math.ceil(loan.duration / 7);
      intervalDays = 7;
      break;
    case 'monthly':
      numInstallments = Math.ceil(loan.duration / 30);
      intervalDays = 30;
      break;
    case 'one-time':
      numInstallments = 1;
      intervalDays = loan.duration;
      break;
  }

  const principalPerInstallment = new Decimal(loan.principal).div(numInstallments);
  let interestPerInstallment = new Decimal(0);

  if (loan.interest_type === 'flat') {
    const totalInterest = new Decimal(loan.principal).mul(loan.interest_rate).div(100).mul(loan.duration).div(365);
    interestPerInstallment = totalInterest.div(numInstallments);
  } else if (loan.interest_type === 'reducing') {
    // For reducing balance, interest decreases each period
    // We'll calculate it per installment
  }

  let currentDate = new Date(loan.start_date);

  for (let i = 1; i <= numInstallments; i++) {
    currentDate.setDate(currentDate.getDate() + intervalDays);
    const paymentDate = currentDate.toISOString().split('T')[0];

    let interestAmt = new Decimal(0);
    if (loan.interest_type === 'reducing') {
      // Remaining principal * rate * days / 365
      const remainingPrincipal = new Decimal(loan.principal).minus(principalPerInstallment.mul(i - 1));
      interestAmt = remainingPrincipal.mul(loan.interest_rate).div(100).mul(intervalDays).div(365);
    } else if (loan.interest_type === 'flat') {
      interestAmt = interestPerInstallment;
    }

    const totalAmt = principalPerInstallment.plus(interestAmt);
    const scheduleId = uuidv4();

    await client.query(
      `INSERT INTO payment_schedules (id, loan_id, installment_number, payment_date, principal_amount, interest_amount, total_amount, remaining_amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [scheduleId, loanId, i, paymentDate,
       principalPerInstallment.toFixed(2), interestAmt.toFixed(2),
       totalAmt.toFixed(2), totalAmt.toFixed(2)]
    );
  }
}

async function insertPayment(client, loanId, amount, currencyId, date, method, reference, notes, userId) {
  const { v4: uuidv4 } = require('uuid');
  const paymentId = `PAY-${Date.now()}-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
  const id = uuidv4();

  await client.query(
    `INSERT INTO payments (id, payment_id, loan_id, amount, currency_id, payment_date, payment_method, reference_number, notes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [id, paymentId, loanId, amount.toFixed(2), currencyId, date, method, reference, notes, userId]
  );

  // Update payment schedule
  await client.query(
    `UPDATE payment_schedules
     SET paid_amount = paid_amount + $1,
         remaining_amount = GREATEST(remaining_amount - $1, 0),
         status = CASE
           WHEN paid_amount + $1 >= total_amount THEN 'paid'
           WHEN paid_amount + $1 > 0 THEN 'partially_paid'
           ELSE status
         END
     WHERE loan_id = $2 AND status IN ('pending', 'due_soon', 'overdue', 'partially_paid')
     ORDER BY installment_number
     LIMIT 1`,
    [amount.toFixed(2), loanId]
  );
}

seedDatabase();