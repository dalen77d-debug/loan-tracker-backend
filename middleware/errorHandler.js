const logger = require('../utils/logger');

/**
 * Global error handling middleware
 */

const errorHandler = (err, req, res, next) => {
  // Log the error
  logger.error({
    message: err.message,
    stack: err.stack,
    url: req.originalUrl,
    method: req.method,
    userId: req.user?.id,
    ip: req.ip
  });

  // Determine status code
  const statusCode = err.statusCode || 500;

  // Don't expose stack traces in production
  const isProduction = process.env.NODE_ENV === 'production';

  // Handle specific error types
  let errorResponse = {
    success: false,
    message: err.message || 'Internal server error',
    code: err.code || 'INTERNAL_ERROR'
  };

  // Mongoose validation error
  if (err.name === 'ValidationError') {
    errorResponse = {
      success: false,
      message: 'Validation failed',
      code: 'VALIDATION_ERROR',
      errors: Object.keys(err.errors).map(key => ({
        field: key,
        message: err.errors[key].message
      }))
    };
  }

  // Mongoose duplicate key error
  if (err.code === 11000) {
    errorResponse = {
      success: false,
      message: 'Duplicate field value entered',
      code: 'DUPLICATE_VALUE'
    };
  }

  // JWT errors
  if (err.name === 'JsonWebTokenError') {
    errorResponse = {
      success: false,
      message: 'Invalid token',
      code: 'INVALID_TOKEN'
    };
  }
  if (err.name === 'TokenExpiredError') {
    errorResponse = {
      success: false,
      message: 'Token expired',
      code: 'TOKEN_EXPIRED'
    };
  }

  // Send error response
  res.status(statusCode).json(errorResponse);
};

module.exports = errorHandler;