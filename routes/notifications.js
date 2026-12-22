const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const logger = require('../utils/logger');
const { generateUpcomingRepaymentReminders } = require('../services/repaymentReminderService');
const {
  listNotifications,
  markNotificationRead,
  markAllNotificationsRead
} = require('../services/notificationService');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

router.use(authenticate);


router.get('/', async (req, res) => {
  try {
    if (String(req.user.role || '').toLowerCase() === 'customer') {
      await generateUpcomingRepaymentReminders(req.user.id);
    }
    const result = await listNotifications(req.user.id);
    res.json({
      success: true,
      notifications: result.notifications,
      data: result.notifications,
      unread_count: result.unread_count
    });
  } catch (error) {
    logger.error({ message: 'Notifications lookup failed', error: error.message, userId: req.user.id });
    res.status(500).json({ success: false, message: 'Unable to load notifications' });
  }
});

router.patch('/:id/read', async (req, res) => {
  if (!UUID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ success: false, message: 'Invalid notification ID' });
  }
  try {
    const notification = await markNotificationRead(req.user.id, req.params.id);
    if (!notification) return res.status(404).json({ success: false, message: 'Notification not found' });
    res.json({ success: true, data: notification });
  } catch (error) {
    logger.error({ message: 'Notification update failed', error: error.message, userId: req.user.id });
    res.status(500).json({ success: false, message: 'Unable to update notification' });
  }
});

router.post('/read-all', async (req, res) => {
  try {
    const updated = await markAllNotificationsRead(req.user.id);
    res.json({ success: true, updated });
  } catch (error) {
    logger.error({ message: 'Mark all notifications read failed', error: error.message, userId: req.user.id });
    res.status(500).json({ success: false, message: 'Unable to update notifications' });
  }
});

module.exports = router;
