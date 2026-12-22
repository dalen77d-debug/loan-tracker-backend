const { pool } = require('../config/database');


async function createNotification(client, notification) {
  const result = await client.query(
    `INSERT INTO notifications
       (user_id, borrower_id, loan_id, payment_date, reminder_type,
        title_km, message_km, title_en, message_en, category,
        entity_type, entity_id, target_path)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      notification.userId,
      notification.borrowerId || null,
      notification.loanId || null,
      notification.paymentDate || null,
      notification.reminderType || null,
      notification.titleKm,
      notification.messageKm,
      notification.titleEn,
      notification.messageEn,
      notification.category || 'loan',
      notification.entityType || null,
      notification.entityId || null,
      notification.targetPath || null
    ]
  );
  return result.rows[0];
}

async function notifyUsers(client, userIds, notification) {
  for (const userId of [...new Set(userIds.filter(Boolean))]) {
    await createNotification(client, { ...notification, userId });
  }
}

async function getOwnerUserIds(client) {
  const result = await client.query(
    `SELECT id FROM users
     WHERE LOWER(role) IN ('owner', 'admin') AND COALESCE(is_active, true) = true`
  );
  return result.rows.map(row => row.id);
}

async function getBorrowerUserIds(client, borrowerId) {
  if (!borrowerId) return [];
  const result = await client.query(
    `SELECT DISTINCT u.id
     FROM borrowers b
     JOIN users u ON LOWER(u.role) IN ('customer', 'borrower')
       AND (
         u.id = b.user_id
         OR u.borrower_id = b.id
         OR (COALESCE(b.email, '') <> '' AND LOWER(u.email) = LOWER(b.email))
       )
     WHERE b.id = $1 AND COALESCE(u.is_active, true) = true`,
    [borrowerId]
  );
  return result.rows.map(row => row.id);
}

async function listNotifications(userId) {
  const [notificationsResult, unreadResult] = await Promise.all([
    pool.query(
      `SELECT id, category, title_km, message_km, title_en, message_en,
              is_read, created_at, target_path, entity_type, entity_id, loan_id
       FROM notifications
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [userId]
    ),
    pool.query(
      'SELECT COUNT(*)::integer AS unread_count FROM notifications WHERE user_id = $1 AND is_read = false',
      [userId]
    )
  ]);
  return {
    notifications: notificationsResult.rows.map(row => ({
      ...row,
      title: row.title_en,
      message: row.message_en
    })),
    unread_count: unreadResult.rows[0].unread_count
  };
}

async function markNotificationRead(userId, notificationId) {
  const result = await pool.query(
    `UPDATE notifications
     SET is_read = true, read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
     WHERE id = $1 AND user_id = $2
     RETURNING id, is_read, read_at`,
    [notificationId, userId]
  );
  return result.rows[0] || null;
}

async function markAllNotificationsRead(userId) {
  const result = await pool.query(
    `UPDATE notifications
     SET is_read = true, read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
     WHERE user_id = $1 AND is_read = false`,
    [userId]
  );
  return result.rowCount;
}

module.exports = {
  createNotification,
  notifyUsers,
  getOwnerUserIds,
  getBorrowerUserIds,
  listNotifications,
  markNotificationRead,
  markAllNotificationsRead
};
