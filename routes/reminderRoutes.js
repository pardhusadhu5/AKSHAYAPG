const express = require('express');
const router = express.Router();
const reminderController = require('../controllers/reminderController');
const { verifyToken, requireRole } = require('../middleware/authMiddleware');

// Reminder Actions (Access: Admin, Manager only)
router.post('/send', verifyToken, requireRole(['admin', 'manager']), reminderController.sendIndividualReminder);
router.post('/send-bulk', verifyToken, requireRole(['admin', 'manager']), reminderController.sendBulkReminders);
router.post('/send-targeted', verifyToken, requireRole(['admin', 'manager']), reminderController.sendTargetedReminder);
router.post('/send-due-reminders', verifyToken, requireRole(['admin', 'manager']), reminderController.sendDueReminders);
router.get('/logs', verifyToken, requireRole(['admin', 'manager']), reminderController.getReminderLogs);
router.post('/logs/:id/retry', verifyToken, requireRole(['admin', 'manager']), reminderController.retryReminderLog);

// Automatic Monthly Rent Reminder Settings & Controls (Admin, Manager only)
router.get('/auto/settings', verifyToken, requireRole(['admin', 'manager']), reminderController.getAutoReminderSettings);
router.put('/auto/settings', verifyToken, requireRole(['admin', 'manager']), reminderController.updateAutoReminderSettings);
router.post('/auto/preview', verifyToken, requireRole(['admin', 'manager']), reminderController.previewAutoReminderTemplates);
router.post('/auto/test-email', verifyToken, requireRole(['admin', 'manager']), reminderController.sendTestReminderEmail);
router.post('/auto/verify-smtp', verifyToken, requireRole(['admin', 'manager']), reminderController.verifyAutoReminderSmtp);
router.post('/auto/trigger', verifyToken, requireRole(['admin', 'manager']), reminderController.triggerAutoRemindersManual);

// External Scheduler / Cron Trigger (Protected strictly by server-side SCHEDULER_SECRET header)
router.post('/cron/run', reminderController.runScheduledRentCron);
router.all('/cron/run', (req, res) => {
  res.set('Allow', 'POST');
  res.status(405).json({
    success: false,
    message: `Method ${req.method} is not allowed on /api/reminders/cron/run. Use HTTP POST with header 'x-scheduler-secret'.`
  });
});

module.exports = router;
