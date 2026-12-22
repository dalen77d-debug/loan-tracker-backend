/**
 * Generate unique IDs for loans, payments, etc.
 */

class IdGenerator {
  /**
   * Generate loan ID: LN-YYYYMMDD-XXXX (XXXX is sequential or random)
   */
  static generateLoanId() {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const random = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
    return `LN-${year}${month}${day}-${random}`;
  }

  /**
   * Generate payment ID: PAY-YYYYMMDD-XXXXXX
   */
  static generatePaymentId() {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const random = Math.floor(Math.random() * 1000000).toString().padStart(6, '0');
    return `PAY-${year}${month}${day}-${random}`;
  }

  /**
   * Generate borrower reference ID
   */
  static generateBorrowerId() {
    const date = new Date();
    const year = date.getFullYear();
    const random = Math.floor(Math.random() * 100000).toString().padStart(5, '0');
    return `B${year}-${random}`;
  }

  /**
   * Generate receipt number
   */
  static generateReceiptNumber() {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const random = Math.floor(Math.random() * 100000).toString().padStart(5, '0');
    return `RCPT-${year}${month}-${random}`;
  }
}

module.exports = IdGenerator;