require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const { getDb } = require('./config/db');

const app = express();
const PORT = process.env.PORT || 8080;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static frontend files directly from the root of the project
app.use(express.static(__dirname));

// Serve admin dashboard from the admin folder
app.use('/admin', express.static(path.join(__dirname, 'admin')));

// Serve uploaded profile photos statically
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// API Routes
const authRoutes = require('./routes/authRoutes');
const adminRoutes = require('./routes/adminRoutes');
const roomRoutes = require('./routes/roomRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const expenseRoutes = require('./routes/expenseRoutes');
const reportRoutes = require('./routes/reportRoutes');
const reminderRoutes = require('./routes/reminderRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const complaintRoutes = require('./routes/complaintRoutes');
const foodRoutes = require('./routes/foodRoutes');
const paymentController = require('./controllers/paymentController');
const { verifyToken, requireRole } = require('./middleware/authMiddleware');

app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/rooms', roomRoutes);
app.use('/api/payments', paymentRoutes);
app.get('/api/student/check-utr', verifyToken, requireRole(['student']), paymentController.checkUtrAvailability);
app.use('/api/expenses', expenseRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/reminders', reminderRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/complaints', complaintRoutes);
app.use('/api/food', foodRoutes);

// Catch-all 404 handler for API routes (Returns JSON, preventing HTML fallback errors!)
app.use('/api', (req, res) => {
  console.warn(`[API 404] ${req.method} ${req.originalUrl}`);
  res.status(404).json({ success: false, message: `API endpoint ${req.originalUrl} not found.` });
});

// Global API Error Handling Middleware (Ensures errors return JSON, NOT HTML!)
app.use((err, req, res, next) => {
  console.error('API Error:', err);
  const statusCode = err.status || err.statusCode || 500;
  res.status(statusCode).json({
    success: false,
    message: err.message || 'An unexpected error occurred on the server.'
  });
});

// Fallback HTML router for single page application routing if requested
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Start Express Server and connect to Database
async function startServer() {
  const server = app.listen(PORT, () => {
    const smtpCfg = require('./services/emailService').getGmailSmtpConfig();
    const hasSchedulerSecret = Boolean(String(process.env.SCHEDULER_SECRET || process.env.CRON_SECRET || '').trim());
    console.log(`====================================================`);
    console.log(`Akshaya Deluxe Hostel Management Server Active`);
    console.log(`URL: http://localhost:${PORT}`);
    console.log(`Reminder Cron Route: POST /api/reminders/cron/run (SCHEDULER_SECRET=${hasSchedulerSecret ? 'SET' : 'MISSING'}, SMTP=${Boolean(smtpCfg.host && smtpCfg.user && smtpCfg.pass) ? 'SET' : 'MISSING'})`);
    console.log(`====================================================`);
  });

  try {
    console.log('Connecting to database...');
    await getDb();
    console.log('Database initialized successfully.');

    // In-process daily rent reminder scheduler tick (checks Asia/Kolkata schedule every 60s when instance is awake)
    const { runRentReminderScheduler } = require('./services/rentReminderService');
    setInterval(() => {
      runRentReminderScheduler({
        triggerSource: 'AUTO_TICK',
        respectTimeWindow: true,
        allowWhenPaused: false
      }).catch((err) => {
        console.error('[RentScheduler Tick] Non-fatal error:', err.message);
      });
    }, 60 * 1000);
  } catch (err) {
    console.error('Warning: Database initialization encountered an error:', err.message);
  }

  // Keep process active
  setInterval(() => {}, 30000);
}

if (!process.env.VERCEL) {
  startServer();
}

module.exports = app;
