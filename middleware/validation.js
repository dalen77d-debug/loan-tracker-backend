const { validationResult } = require('express-validator');

/**
 * Handle validation errors
 */

const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      code: 'VALIDATION_ERROR',
      errors: errors.array().map(err => ({
        field: err.path,
        message: err.msg,
        value: err.value
      }))
    });
  }
  next();
};

/**
 * Validation rules for user registration
 */
const registerValidation = [
  require('express-validator').body('username')
    .trim()
    .isLength({ min: 3, max: 50 })
    .withMessage('Username must be between 3 and 50 characters')
    .matches(/^[a-zA-Z0-9_]+$/)
    .withMessage('Username can only contain letters, numbers, and underscores'),
  require('express-validator').body('email')
    .isEmail({ allow_utf8_local_part: true, require_tld: false })
    .normalizeEmail()
    .withMessage('Please provide a valid email address'),
  require('express-validator').body('password')
    .isLength({ min: 6 })
    .withMessage('Password must be at least 6 characters long')
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .withMessage('Password must contain at least one uppercase letter, one lowercase letter, and one number'),
  require('express-validator').body('full_name')
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Full name must be between 2 and 100 characters'),
  handleValidationErrors
];

/**
 * Validation rules for user login
 */
const loginValidation = [
  require('express-validator').body('email')
    .optional({ checkFalsy: true })
    .trim(),
  require('express-validator').body('username')
    .optional({ checkFalsy: true })
    .trim(),
  require('express-validator').body('password')
    .notEmpty()
    .withMessage('Password is required'),
  handleValidationErrors
];

/**
 * Validation rules for borrower creation/update
 */
const borrowerValidation = [
  require('express-validator').body('full_name')
    .trim()
    .isLength({ min: 2, max: 200 })
    .withMessage('Full name must be between 2 and 200 characters'),
  require('express-validator').body('phone_number')
    .trim()
    .matches(/^[\d\s\-\+\(\)]{7,20}$/)
    .withMessage('Please provide a valid phone number'),
  require('express-validator').body('email')
    .optional({ nullable: true, checkFalsy: true })
    .isEmail({ allow_utf8_local_part: true, require_tld: false })
    .normalizeEmail()
    .withMessage('Please provide a valid email address'),
  require('express-validator').body('address')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 500 })
    .withMessage('Address must not exceed 500 characters'),
  require('express-validator').body('national_id')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 50 })
    .withMessage('National ID must not exceed 50 characters'),
  require('express-validator').body('notes')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 1000 })
    .withMessage('Notes must not exceed 1000 characters'),
  handleValidationErrors
];

/**
 * Validation rules for loan creation/update
 */
const loanValidation = [
  require('express-validator').body('borrower_id')
    .isUUID()
    .withMessage('Valid borrower ID is required'),
  require('express-validator').body('principal_amount')
    .isDecimal({ decimal_digits: '0,2', force_decimal: false })
    .withMessage('Principal amount must be a valid decimal number')
    .custom(value => parseFloat(value) > 0)
    .withMessage('Principal amount must be greater than 0'),
  require('express-validator').body('currency_id')
    .isUUID()
    .withMessage('Valid currency ID is required'),
  require('express-validator').body('interest_rate')
    .optional({ nullable: true })
    .isDecimal({ decimal_digits: '0,2', force_decimal: false })
    .withMessage('Interest rate must be a valid decimal number')
    .custom(value => parseFloat(value) >= 0 && parseFloat(value) <= 100)
    .withMessage('Interest rate must be between 0 and 100'),
  require('express-validator').body('interest_type')
    .isIn(['none', 'flat', 'reducing'])
    .withMessage('Interest type must be none, flat, or reducing'),
  require('express-validator').body('loan_start_date')
    .isISO8601()
    .withMessage('Loan start date must be a valid date (YYYY-MM-DD)'),
  require('express-validator').body('due_date')
    .isISO8601()
    .withMessage('Due date must be a valid date (YYYY-MM-DD)'),
  require('express-validator').body('loan_duration')
    .isInt({ min: 1 })
    .withMessage('Loan duration must be a positive integer (days)'),
  require('express-validator').body('payment_frequency')
    .isIn(['daily', 'weekly', 'monthly', 'one-time'])
    .withMessage('Payment frequency must be daily, weekly, monthly, or one-time'),
  require('express-validator').body('notes')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 1000 })
    .withMessage('Notes must not exceed 1000 characters'),
  handleValidationErrors
];

/**
 * Validation rules for payment creation/update
 */
const paymentValidation = [
  require('express-validator').body('loan_id')
    .isUUID()
    .withMessage('Valid loan ID is required'),
  require('express-validator').body('amount')
    .isDecimal({ decimal_digits: '0,2', force_decimal: false })
    .withMessage('Amount must be a valid decimal number')
    .custom(value => parseFloat(value) > 0)
    .withMessage('Amount must be greater than 0'),
  require('express-validator').body('currency_id')
    .isUUID()
    .withMessage('Valid currency ID is required'),
  require('express-validator').body('payment_date')
    .isISO8601()
    .withMessage('Payment date must be a valid date (YYYY-MM-DD)'),
  require('express-validator').body('payment_method')
    .isIn(['cash', 'bank_transfer', 'aba', 'acleda', 'other'])
    .withMessage('Payment method must be cash, bank_transfer, aba, acleda, or other'),
  require('express-validator').body('reference_number')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 100 })
    .withMessage('Reference number must not exceed 100 characters'),
  require('express-validator').body('notes')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 500 })
    .withMessage('Notes must not exceed 500 characters'),
  handleValidationErrors
];

/**
 * Validation rules for password change
 */
const changePasswordValidation = [
  require('express-validator').body('current_password')
    .notEmpty()
    .withMessage('Current password is required'),
  require('express-validator').body('new_password')
    .isLength({ min: 6 })
    .withMessage('New password must be at least 6 characters long')
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
    .withMessage('New password must contain at least one uppercase letter, one lowercase letter, and one number'),
  require('express-validator').body('confirm_password')
    .custom((value, { req }) => value === req.body.new_password)
    .withMessage('Passwords do not match'),
  handleValidationErrors
];

/**
 * Validation rules for settings update
 */
const settingsValidation = [
  require('express-validator').body('key')
    .trim()
    .notEmpty()
    .withMessage('Setting key is required'),
  require('express-validator').body('value')
    .notEmpty()
    .withMessage('Setting value is required'),
  handleValidationErrors
];

/**
 * Sanitize input to prevent XSS
 */
const sanitizeInput = (req, res, next) => {
  const sanitize = (obj) => {
    if (typeof obj === 'string') {
      return obj
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#x27;');
    }
    if (Array.isArray(obj)) {
      return obj.map(sanitize);
    }
    if (obj && typeof obj === 'object') {
      const sanitized = {};
      for (const key in obj) {
        sanitized[key] = sanitize(obj[key]);
      }
      return sanitized;
    }
    return obj;
  };

  req.body = sanitize(req.body);
  req.query = sanitize(req.query);
  req.params = sanitize(req.params);
  next();
};

module.exports = {
  handleValidationErrors,
  registerValidation,
  loginValidation,
  borrowerValidation,
  loanValidation,
  paymentValidation,
  changePasswordValidation,
  settingsValidation,
  sanitizeInput
};


