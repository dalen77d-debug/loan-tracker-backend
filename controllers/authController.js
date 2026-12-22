const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { query } = require('../config/database');
const { generateToken, generateRefreshToken, verifyRefreshToken } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const logger = require('../utils/logger');

/**
 * POST /api/auth/register - Register new user (admin only for production)
 */
exports.register = async (req, res, next) => {
  try {
    const { username, email, password, full_name } = req.body;
    const role = 'staff';

    
    // Check if user already exists
    const existingUser = await query(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1) OR email = $2',
      [username, email]
    );

    if (existingUser.rows.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Username or email already exists',
        code: 'USER_EXISTS'
      });
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const userId = uuidv4();
    const result = await query(
      `INSERT INTO users (id, username, email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, username, email, full_name, role, created_at`,
      [userId, username, email, passwordHash, full_name, role]
    );

    const user = result.rows[0];

    // Log audit
    await logAudit(userId, 'CREATE', 'user', userId, null, { username, email, role }, req.ip, req.headers['user-agent']);

    // Generate tokens
    const token = generateToken(user);
    const refreshToken = generateRefreshToken(user);

    res.status(201).json({
      success: true,
      message: 'User registered successfully',
      data: {
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          full_name: user.full_name,
          role: user.role
        },
        token,
        refreshToken
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/auth/login - Login user
 */
exports.login = async (req, res, next) => {
  try {
    const identifier = (req.body.email || req.body.username || "").trim(); const username = identifier; const { password } = req.body;

    // Find user by username or email
    const result = await query(
      'SELECT id, username, email, password_hash, full_name, role, is_active, profile_picture, avatar_url FROM users WHERE LOWER(email) = LOWER($1) OR LOWER(username) = LOWER($1) OR email = $1',
      [identifier]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials',
        code: 'INVALID_CREDENTIALS'
      });
    }

    const user = result.rows[0];

    if (!user.is_active) {
      return res.status(401).json({
        success: false,
        message: 'Account is deactivated',
        code: 'ACCOUNT_DEACTIVATED'
      });
    }

    // Verify password
    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    if (!isValidPassword) {
      logger.warn(`Failed login attempt for user: ${username} from ${req.ip}`);
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials',
        code: 'INVALID_CREDENTIALS'
      });
    }

    // Update last login
    await query('UPDATE users SET last_login = NOW() WHERE id = $1', [user.id]);

    // Generate tokens
    const token = generateToken(user);
    const refreshToken = generateRefreshToken(user);

    // Log audit
    await logAudit(user.id, 'LOGIN', 'user', user.id, null, { username: user.username }, req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Login successful',
      data: {
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          full_name: user.full_name,
          name: user.full_name || user.username || user.email,
          role: user.role,
          profile_picture: user.profile_picture,
          avatar_url: user.avatar_url
        },
        token,
        refreshToken
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/auth/logout - Logout user
 */
exports.logout = async (req, res) => {
  try {
    await logAudit(req.user.id, 'LOGOUT', 'user', req.user.id, null, null, req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Logout successful'
    });
  } catch (error) {
    res.json({
      success: true,
      message: 'Logout successful'
    });
  }
};

/**
 * GET /api/auth/me - Get current user profile
 */
exports.getMe = async (req, res, next) => {
  try {
    const result = await query(
      'SELECT id, username, email, full_name, role, province, district, created_at, last_login FROM users WHERE id = $1',
      [req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found',
        code: 'USER_NOT_FOUND'
      });
    }

    const user = result.rows[0];
    res.json({
      success: true,
      data: {
        ...user,
        name: user.full_name || user.username || user.email
      }
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/auth/profile - Update user profile
 */
exports.updateProfile = async (req, res, next) => {
  try {
    const { full_name, email, province, district } = req.body;
    const userId = req.user.id;

    // Get current user data for audit
    const currentResult = await query('SELECT * FROM users WHERE id = $1', [userId]);
    const currentUser = currentResult.rows[0];

    // Check if email is taken by another user
    if (email && email !== currentUser.email) {
      const emailCheck = await query(
        'SELECT id FROM users WHERE email = $1 AND id != $2',
        [email, userId]
      );
      if (emailCheck.rows.length > 0) {
        return res.status(400).json({
          success: false,
          message: 'Email already in use',
          code: 'EMAIL_EXISTS'
        });
      }
    }

    const result = await query(
      `UPDATE users SET full_name = COALESCE($1, full_name), email = COALESCE($2, email),
        province = COALESCE($3, province), district = COALESCE($4, district), updated_at = NOW()
       WHERE id = $5
       RETURNING id, username, email, full_name, role, province, district, updated_at`,
      [full_name, email, province, district, userId]
    );

    // Log audit
    await logAudit(userId, 'UPDATE', 'user', userId, currentUser, result.rows[0], req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Profile updated successfully',
      data: result.rows[0]
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/auth/change-password - Change password
 */
exports.changePassword = async (req, res, next) => {
  try {
    const { current_password, new_password } = req.body;
    const userId = req.user.id;

    // Get current password hash
    const userResult = await query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    const user = userResult.rows[0];

    // Verify current password
    const isValid = await bcrypt.compare(current_password, user.password_hash);
    if (!isValid) {
      return res.status(400).json({
        success: false,
        message: 'Current password is incorrect',
        code: 'INVALID_PASSWORD'
      });
    }

    // Hash new password
    const salt = await bcrypt.genSalt(10);
    const newPasswordHash = await bcrypt.hash(new_password, salt);

    await query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [newPasswordHash, userId]);

    // Log audit
    await logAudit(userId, 'UPDATE_PASSWORD', 'user', userId, null, null, req.ip, req.headers['user-agent']);

    res.json({
      success: true,
      message: 'Password changed successfully'
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/auth/refresh-token - Refresh access token
 */
exports.refreshToken = async (req, res, next) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      return res.status(401).json({
        success: false,
        message: 'Refresh token required',
        code: 'NO_REFRESH_TOKEN'
      });
    }

    const decoded = verifyRefreshToken(refreshToken);

    if (decoded.type !== 'refresh') {
      return res.status(401).json({
        success: false,
        message: 'Invalid refresh token',
        code: 'INVALID_REFRESH_TOKEN'
      });
    }

    const userResult = await query(
      'SELECT id, username, email, full_name, role, is_active FROM users WHERE id = $1',
      [decoded.userId]
    );

    if (userResult.rows.length === 0 || !userResult.rows[0].is_active) {
      return res.status(401).json({
        success: false,
        message: 'User not found or deactivated',
        code: 'USER_NOT_FOUND'
      });
    }

    const user = userResult.rows[0];
    const token = generateToken(user);
    const newRefreshToken = generateRefreshToken(user);

    res.json({
      success: true,
      data: {
        token,
        refreshToken: newRefreshToken
      }
    });
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        message: 'Refresh token expired',
        code: 'REFRESH_TOKEN_EXPIRED'
      });
    }
    next(error);
  }
};

/**
 * POST /api/auth/forgot-password - Request password reset (stub for email integration)
 */
exports.forgotPassword = async (req, res, next) => {
  try {
    const { email } = req.body;

    const userResult = await query('SELECT id, email FROM users WHERE email = $1', [email]);

    // Always return success to prevent email enumeration
    if (userResult.rows.length > 0) {
      const user = userResult.rows[0];
      const resetToken = crypto.randomBytes(32).toString('hex');
      // In production, you would:
      // 1. Store reset token in database with expiration
      // 2. Send email with reset link
      // For now, log it (development only)
      logger.info(`Password reset requested for user ${user.id}, token: ${resetToken}`);
      // TODO: Implement email sending with nodemailer
    }

    res.json({
      success: true,
      message: 'If an account with that email exists, a password reset link has been sent.'
    });
  } catch (error) {
    next(error);
  }
};

