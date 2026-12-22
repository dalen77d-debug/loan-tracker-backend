const Decimal = require('decimal.js');
const moment = require('moment');

/**
 * Calculate loan details using Decimal.js for precise financial calculations
 */
class LoanCalculator {
  constructor() {
    Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP });
  }
  

  /**
   * Calculate interest amount based on type
   */
  calculateInterest(principal, rate, durationDays, type, frequency = 'monthly') {
    const P = new Decimal(principal);
    const r = new Decimal(rate).div(100);
    const days = new Decimal(durationDays);

    switch (type) {
      case 'none':
        return new Decimal(0);

      case 'flat':
        // Flat interest: Principal * Rate * (Duration/365)
        return P.mul(r).mul(days).div(365);

      case 'reducing':
        // Reducing balance: Sum of interest on each installment's outstanding balance
        // This is an approximation - actual calculation done in schedule generation
        const installments = this.getNumberOfInstallments(durationDays, frequency);
        const intervalDays = new Decimal(this.getIntervalDays(frequency, durationDays));

        let totalInterest = new Decimal(0);
        let remainingPrincipal = new Decimal(P);

        for (let i = 0; i < installments; i++) {
          const interestForPeriod = remainingPrincipal.mul(r).mul(intervalDays).div(365);
          totalInterest = totalInterest.plus(interestForPeriod);
          const principalReduction = P.div(installments);
          remainingPrincipal = remainingPrincipal.minus(principalReduction);
        }

        return totalInterest;

      default:
        return new Decimal(0);
    }
  }

  /**
   * Generate payment schedule
   */
  generateSchedule(principal, rate, type, startDate, dueDate, durationDays, frequency) {
    const P = new Decimal(principal);
    const r = new Decimal(rate).div(100);
    const numInstallments = this.getNumberOfInstallments(durationDays, frequency);
    const intervalDays = this.getIntervalDays(frequency, durationDays);

    const schedule = [];
    const start = moment(startDate);
    let remainingPrincipal = new Decimal(P);

    let principalPerInstallment;
    if (frequency === 'one-time') {
      principalPerInstallment = new Decimal(P);
    } else {
      principalPerInstallment = P.div(numInstallments);
    }

    // For flat interest, calculate total interest upfront
    let totalFlatInterest = new Decimal(0);
    if (type === 'flat') {
      totalFlatInterest = P.mul(r).mul(durationDays).div(365);
    }

    for (let i = 1; i <= numInstallments; i++) {
      const paymentDate = moment(start).add(intervalDays * i, 'days');
      // For last installment, use due date
      const finalPaymentDate = i === numInstallments ? moment(dueDate) : paymentDate;

      let interestAmount = new Decimal(0);
      let principalAmount = principalPerInstallment;

      // Adjust last installment principal for rounding errors
      if (i === numInstallments) {
        principalAmount = remainingPrincipal;
      }

      if (type === 'flat') {
        interestAmount = totalFlatInterest.div(numInstallments);
        if (i === numInstallments) {
          // Adjust for rounding
          const totalInterestPaid = schedule.reduce((sum, s) => sum.plus(s.interest_amount), new Decimal(0));
          interestAmount = totalFlatInterest.minus(totalInterestPaid);
        }
      } else if (type === 'reducing') {
        interestAmount = remainingPrincipal.mul(r).mul(intervalDays).div(365);
      }

      // For last installment, ensure total matches
      const totalAmount = principalAmount.plus(interestAmount);

      // Determine status
      let status = 'pending';
      const today = moment();
      if (finalPaymentDate.isBefore(today, 'day')) {
        status = 'overdue';
      } else if (finalPaymentDate.isSame(today, 'day') || finalPaymentDate.diff(today, 'days') <= 3) {
        status = 'due_soon';
      }

      schedule.push({
        installment_number: i,
        payment_date: finalPaymentDate.format('YYYY-MM-DD'),
        principal_amount: principalAmount,
        interest_amount: interestAmount,
        total_amount: totalAmount,
        paid_amount: new Decimal(0),
        remaining_amount: totalAmount,
        status
      });

      remainingPrincipal = remainingPrincipal.minus(principalAmount);
    }

    return schedule;
  }

  /**
   * Get number of installments based on frequency and duration
   */
  getNumberOfInstallments(durationDays, frequency) {
    switch (frequency) {
      case 'daily':
        return durationDays;
      case 'weekly':
        return Math.ceil(durationDays / 7);
      case 'monthly':
        return Math.ceil(durationDays / 30);
      case 'one-time':
        return 1;
      default:
        return Math.ceil(durationDays / 30);
    }
  }

  /**
   * Get interval days for frequency
   */
  getIntervalDays(frequency, durationDays) {
    switch (frequency) {
      case 'daily':
        return 1;
      case 'weekly':
        return 7;
      case 'monthly':
        return 30;
      case 'one-time':
        return durationDays;
      default:
        return 30;
    }
  }

  /**
   * Calculate remaining balance and progress
   */
  calculateLoanSummary(principal, totalRepayment, totalPaid) {
    const P = new Decimal(principal);
    const TR = new Decimal(totalRepayment);
    const TP = new Decimal(totalPaid);

    const remaining = TR.minus(TP);
    const progress = TR.isZero() ? new Decimal(0) : TP.div(TR).mul(100);

    return {
      total_repayment: TR,
      total_paid: TP,
      remaining_balance: remaining,
      interest_amount: TR.minus(P),
      payment_progress: progress.toFixed(2)
    };
  }

  /**
   * Allocate payment between interest and principal (interest first for reducing, proportional for flat)
   */
  allocatePayment(schedule, paymentAmount, interestType) {
    const payment = new Decimal(paymentAmount);
    let remainingPayment = new Decimal(payment);
    const allocations = [];

    // Sort schedule by installment number
    const sortedSchedule = [...schedule].sort((a, b) => a.installment_number - b.installment_number);

    for (const installment of sortedSchedule) {
      if (remainingPayment.isZero()) break;

      const remaining = new Decimal(installment.remaining_amount);
      if (remaining.isZero()) continue;

      const allocation = Decimal.min(remainingPayment, remaining);
      allocations.push({
        schedule_id: installment.id,
        installment_number: installment.installment_number,
        amount: allocation
      });

      remainingPayment = remainingPayment.minus(allocation);
    }

    return allocations;
  }
}

module.exports = new LoanCalculator();