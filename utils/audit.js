const { query } = require('../config/database');

/**
 * Log audit trail for important actions
 */
const logAudit = async (userId, action, entityType, entityId, oldData, newData, ipAddress, userAgent) => {
  try {
    await query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, old_data, new_data, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [userId, action, entityType, entityId, oldData ? JSON.stringify(oldData) : null, newData ? JSON.stringify(newData) : null, ipAddress, userAgent]
    );
  } catch (error) {
    console.error('Audit log error:', error);
  }
};

/**
 * Middleware to audit requests
 */
const auditMiddleware = (action, entityType) => {
  return async (req, res, next) => {
    const originalJson = res.json;
    res.json = function (data) {
      // Log audit if successful
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const entityId = req.params.id || (data.data && data.data.id) || null;
        logAudit(
          req.user?.id,
          action,
          entityType,
          entityId,
          req.oldData || null,
          { body: req.body, response: data.data },
          req.ip,
          req.headers['user-agent']
        );
      }
      return originalJson.call(this, data);
    };
    next();
  };
};

module.exports = { logAudit, auditMiddleware };