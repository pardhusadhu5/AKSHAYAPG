const crypto = require('crypto');
const { getDb } = require('../config/db');
const { createNotification } = require('../services/notificationService');
const emailService = require('../services/emailService');
const rentReminderService = require('../services/rentReminderService');

// Send individual reminder
async function sendIndividualReminder(req, res) {
  try {
    const { studentId, title, message, channel } = req.body;
    if (!studentId || !message || !channel) {
      return res.status(400).json({ success: false, message: 'Student ID, message, and channel are required.' });
    }

    const db = await getDb();

    // Verify Student
    const student = (await (async () => { let args = ['SELECT * FROM students WHERE id = $1', [studentId]]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }

    // Insert Reminder log
    (await (async () => {
         let args = [
      `INSERT INTO reminders (studentId, title, message, channel, status) VALUES ($1, $2, $3, $4, 'sent')`,
      [studentId, title || 'Rent Due Alert', message, channel]
    ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

    res.status(200).json({
      success: true,
      message: `Reminder logged successfully via ${channel}.`,
      recipientPhone: student.parentPhone || student.phone,
      studentName: student.studentName
    });
  } catch (err) {
    console.error('Send Reminder Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

// Send bulk reminders to all unpaid students
async function sendBulkReminders(req, res) {
  try {
    const { billingMonth } = req.body; // e.g. '2026-08'
    if (!billingMonth) {
      return res.status(400).json({ success: false, message: 'Billing month is required.' });
    }

    const db = await getDb();

    // Query unpaid invoices for that billing month
    const unpaidPayments = (await (async () => { let args = [
      `SELECT p.id, p.amountDue, p.amountPaid, s.id as studentId, s.studentName, s.phone, s.parentPhone
       FROM payments p
       JOIN students s ON p.studentId = s.id
       WHERE p.billingMonth = $1 AND p.status != 'paid'`,
      [billingMonth]
    ]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows; })());

    if (unpaidPayments.length === 0) {
      return res.status(200).json({ success: true, message: 'All student accounts are fully paid for this month.' });
    }

    (await (async () => {
         let args = ['BEGIN TRANSACTION'];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());
    try {
      for (const pay of unpaidPayments) {
        const dueAmt = pay.amountDue - pay.amountPaid;
        const msg = `Hello ${pay.studentName}, your rent balance of Rs. ${dueAmt} for ${billingMonth} is pending. Please complete your payment. Regards, Akshaya Deluxe Boys Hostel.`;
        
        (await (async () => {
         let args = [
          `INSERT INTO reminders (studentId, title, message, channel, status) VALUES ($1, $2, $3, 'whatsapp', 'sent')`,
          [pay.studentId, `Rent Due ${billingMonth}`, msg]
        ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());
      }
      (await (async () => {
         let args = ['COMMIT'];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());
      res.status(200).json({ success: true, message: `Dispatched WhatsApp reminders to ${unpaidPayments.length} unpaid students.` });
    } catch (txErr) {
      (await (async () => {
         let args = ['ROLLBACK'];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());
      throw txErr;
    }
  } catch (err) {
    console.error('Send Bulk Reminders Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

// Fetch reminders sent log (with optional filters for month, student/search, stage, channel, status)
async function getReminderLogs(req, res) {
  try {
    const db = await getDb();
    const { month, search, stage, channel, status, studentId } = req.query || {};

    const conditions = [];
    const params = [];
    let idx = 1;

    if (month && month !== 'all') {
      conditions.push(`COALESCE(r.rentMonth, to_char(r.sentAt AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM')) = $${idx++}`);
      params.push(String(month).trim());
    }
    if (studentId && Number.isInteger(parseInt(studentId, 10))) {
      conditions.push(`r.studentId = $${idx++}`);
      params.push(parseInt(studentId, 10));
    }
    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      conditions.push(`(s.studentName ILIKE $${idx} OR s.parentName ILIKE $${idx} OR COALESCE(r.recipientContact, '') ILIKE $${idx} OR r.title ILIKE $${idx})`);
      params.push(q);
      idx++;
    }
    if (stage && stage !== 'all') {
      conditions.push(`UPPER(COALESCE(r.reminderStage, 'MANUAL')) = $${idx++}`);
      params.push(String(stage).trim().toUpperCase());
    }
    if (channel && channel !== 'all') {
      conditions.push(`LOWER(r.channel) = $${idx++}`);
      params.push(String(channel).trim().toLowerCase());
    }
    if (status && status !== 'all') {
      conditions.push(`LOWER(r.status) = $${idx++}`);
      params.push(String(status).trim().toLowerCase());
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await db.query(
      `SELECT r.*, s.studentName, s.phone, s.parentName, s.parentPhone, s.guardianEmail, u.email AS "studentEmail"
       FROM reminders r
       JOIN students s ON r.studentId = s.id
       LEFT JOIN users u ON s.userId = u.id
       ${whereClause}
       ORDER BY r.sentAt DESC, r.id DESC
       LIMIT 250`,
      params
    );

    const logs = rows.map(r => ({
      id: r.id,
      studentId: r.studentId ?? r.studentid,
      studentName: r.studentName || r.studentname || 'Student',
      parentName: r.parentName || r.parentname || 'Parent',
      phone: r.phone || null,
      parentPhone: r.parentPhone || r.parentphone || null,
      studentEmail: r.studentEmail || r.studentemail || null,
      guardianEmail: r.guardianEmail || r.guardianemail || null,
      rentMonth: r.rentMonth || r.rentmonth || null,
      reminderStage: r.reminderStage || r.reminderstage || 'MANUAL',
      recipientRole: r.recipientRole || r.recipientrole || null,
      recipientContact: r.recipientContact || r.recipientcontact || null,
      outstandingAmount: parseFloat(r.outstandingAmount ?? r.outstandingamount ?? 0),
      title: r.title,
      message: r.message,
      channel: r.channel,
      status: String(r.status || 'sent').toLowerCase(),
      providerMessageId: r.providerMessageId || r.providermessageid || null,
      failureReason: r.failureReason || r.failurereason || null,
      retryCount: Number(r.retryCount ?? r.retrycount ?? 0),
      sentAt: r.sentAt || r.sentat
    }));

    res.status(200).json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

// Send targeted reminders (All Students, Single Student, All Parents, Selected Parents)
async function sendTargetedReminder(req, res) {
  try {
    const { targetType, studentId, selectedParentIds, title, message, channel } = req.body;
    if (!targetType || !message) {
      return res.status(400).json({ success: false, message: 'Target type and message content are required.' });
    }

    const db = await getDb();
    const commChannel = channel || 'whatsapp';
    const reminderTitle = title || 'Hostel Payment Reminder';
    let targetStudents = [];

    if (targetType === 'all_students') {
      const { rows } = await db.query("SELECT id, studentName, phone, parentPhone FROM students WHERE status = 'active'");
      targetStudents = rows;
    } else if (targetType === 'single_student') {
      if (!studentId) {
        return res.status(400).json({ success: false, message: 'Student selection is required for single student reminder.' });
      }
      const { rows } = await db.query("SELECT id, studentName, phone, parentPhone FROM students WHERE id = $1", [studentId]);
      targetStudents = rows;
    } else if (targetType === 'all_parents') {
      const { rows } = await db.query("SELECT id, studentName, phone, parentPhone, parentName FROM students WHERE status = 'active' AND parentPhone IS NOT NULL AND parentPhone != ''");
      targetStudents = rows;
    } else if (targetType === 'selected_parents') {
      if (!selectedParentIds || !Array.isArray(selectedParentIds) || selectedParentIds.length === 0) {
        return res.status(400).json({ success: false, message: 'Parent selection is required for selected parents reminder.' });
      }
      const { rows } = await db.query("SELECT id, studentName, phone, parentPhone, parentName FROM students WHERE id = ANY($1::int[])", [selectedParentIds.map(n => parseInt(n))]);
      targetStudents = rows;
    } else {
      return res.status(400).json({ success: false, message: 'Invalid target type specified.' });
    }

    if (targetStudents.length === 0) {
      return res.status(400).json({ success: false, message: 'No eligible recipients found for selected target option.' });
    }

    await db.query('BEGIN');
    for (const stud of targetStudents) {
      await db.query(
        `INSERT INTO reminders (studentId, title, message, channel, status) VALUES ($1, $2, $3, $4, 'sent')`,
        [stud.id, reminderTitle, message, commChannel]
      );
      await db.query(
        `INSERT INTO notifications (type, message) VALUES ($1, $2)`,
        ['reminder_sent', `Reminder "${reminderTitle}" dispatched to ${stud.studentName || 'Student'} (${commChannel.toUpperCase()}).`]
      );
    }
    await db.query('COMMIT');

    res.status(200).json({
      success: true,
      message: `Successfully dispatched reminder to ${targetStudents.length} recipient(s) via ${commChannel.toUpperCase()}.`,
      count: targetStudents.length
    });
  } catch (err) {
    try {
      const db = await getDb();
      await db.query('ROLLBACK');
    } catch (_) {}
    console.error('Send Targeted Reminder Error:', err);
    res.status(500).json({ success: false, message: `Failed to send reminders: ${err.message}` });
  }
}

// Send automated reminders for due / overdue rent
async function sendDueReminders(req, res) {
  try {
    const db = await getDb();
    const { rows: unpaidList } = await db.query(
      `SELECT p.id as paymentId, p.invoiceNumber, p.billingMonth, p.amountDue, p.lateFee, p.amountPaid, p.dueDate, p.status,
              s.id as studentId, s.studentName, s.phone, s.parentPhone, r.roomNumber
       FROM payments p
       JOIN students s ON p.studentId = s.id
       LEFT JOIN rooms r ON s.roomId = r.id
       WHERE p.status IN ('pending', 'partial', 'overdue')
         AND s.status = 'active'
       ORDER BY p.dueDate ASC`
    );

    if (unpaidList.length === 0) {
      return res.status(200).json({ success: true, message: 'All student accounts are cleared! No pending or overdue dues found.' });
    }

    await db.query('BEGIN');
    let sentCount = 0;

    for (const item of unpaidList) {
      const sId = item.studentId || item.studentid;
      const sName = item.studentName || item.studentname || 'Student';
      const bMonth = item.billingMonth || item.billingmonth || '';
      const curStatus = (item.status || 'pending').toUpperCase();
      const balance = Math.max(0, (parseFloat(item.amountDue || item.amountdue || 0) + parseFloat(item.lateFee || item.latefee || 0)) - parseFloat(item.amountPaid || item.amountpaid || 0));
      const dueStr = (item.dueDate || item.duedate) ? new Date(item.dueDate || item.duedate).toLocaleDateString('en-IN') : 'immediate';
      const msg = `Dear ${sName}, your hostel rent of ₹${balance.toLocaleString('en-IN')} for ${bMonth} is ${curStatus} (${dueStr}). Please complete payment to avoid late fees. - Akshaya Deluxe Boys Hostel`;

      await db.query(
        `INSERT INTO reminders (studentId, title, message, channel, status) VALUES ($1, $2, $3, 'whatsapp', 'sent')`,
        [sId, `Rent ${curStatus}: ${bMonth}`, msg]
      );
      sentCount++;
    }

    await db.query(
      `INSERT INTO notifications (type, message) VALUES ($1, $2)`,
      ['reminder_sent', `Dispatched rent payment reminders to ${sentCount} student accounts.`]
    );

    await db.query('COMMIT');

    res.status(200).json({
      success: true,
      message: `Dispatched payment reminders to ${sentCount} student account(s).`,
      count: sentCount
    });
  } catch (err) {
    try {
      const db = await getDb();
      await db.query('ROLLBACK');
    } catch (_) {}
    console.error('Send Due Reminders Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

// GET /api/reminders/auto/settings
async function getAutoReminderSettings(req, res) {
  try {
    const db = await getDb();
    const settings = await rentReminderService.getRentReminderSettings(db);
    const { rows: runs } = await db.query(
      `SELECT id, triggerSource, status, eligibleCount, sentCount, failedCount, skippedCount, errorMessage, details, startedAt, finishedAt
       FROM reminder_scheduler_runs ORDER BY id DESC LIMIT 10`
    );

    const smtp = emailService.getGmailSmtpConfig();
    const smtpConfigured = Boolean(smtp.host && smtp.user && smtp.pass);
    const whatsappConfigured = Boolean(
      (process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) ||
      (process.env.META_WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) ||
      (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) ||
      process.env.WHATSAPP_API_URL
    );

    res.status(200).json({
      success: true,
      settings,
      schedulerRuns: runs,
      channelStatus: {
        smtpConfigured,
        whatsappConfigured,
        schedulerSecretConfigured: Boolean(process.env.SCHEDULER_SECRET || process.env.CRON_SECRET)
      }
    });
  } catch (err) {
    console.error('Get Auto Reminder Settings Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

// PUT /api/reminders/auto/settings
async function updateAutoReminderSettings(req, res) {
  try {
    const db = await getDb();
    const settings = await rentReminderService.saveRentReminderSettings(db, req.body || {});
    res.status(200).json({
      success: true,
      message: 'Automatic monthly rent reminder settings saved successfully.',
      settings
    });
  } catch (err) {
    const code = err.statusCode || 500;
    res.status(code).json({ success: false, message: err.message });
  }
}

// POST /api/reminders/auto/preview
async function previewAutoReminderTemplates(req, res) {
  try {
    const db = await getDb();
    const settings = await rentReminderService.getRentReminderSettings(db);
    const body = req.body || {};

    const nowParts = rentReminderService.getTimeZoneDateParts(new Date(), settings.timezone);
    const rentMonth = body.rentMonth && /^\d{4}-\d{2}$/.test(body.rentMonth) ? body.rentMonth : nowParts.yearMonth;
    const dueDay = parseInt(body.dueDay ?? settings.dueDay, 10) || 5;
    const [y, m] = rentMonth.split('-').map(Number);

    let vars = {
      studentName: 'Rahul Sharma',
      parentName: 'Suresh Sharma',
      rentMonth,
      rentAmount: 8500,
      paidAmount: 3000,
      pendingAmount: 5500,
      dueDate: rentReminderService.makeDateStr(y, m, dueDay),
      hostelName: 'Akshaya Deluxe Boys Hostel'
    };

    const { rows: hsRows } = await db.query(`SELECT value FROM hostelSettings WHERE key = 'hostelName' LIMIT 1`);
    if (hsRows[0]?.value) vars.hostelName = hsRows[0].value;

    if (body.studentId) {
      const { rows: stuRows } = await db.query(
        `SELECT s.* FROM students s WHERE s.id = $1 LIMIT 1`,
        [parseInt(body.studentId, 10)]
      );
      if (stuRows[0]) {
        const s = stuRows[0];
        const ob = await rentReminderService.getMonthlyRentObligation(db, s, rentMonth, dueDay);
        vars = {
          studentName: s.studentName || s.studentname,
          parentName: s.parentName || s.parentname || 'Parent / Guardian',
          rentMonth,
          rentAmount: ob.rentAmount || parseFloat(s.monthlyRent || s.monthlyrent || 8500),
          paidAmount: ob.paidAmount,
          pendingAmount: ob.pendingAmount,
          dueDate: ob.dueDate,
          hostelName: vars.hostelName
        };
      }
    }

    const advanceSubject = rentReminderService.renderReminderTemplate(body.advanceSubject || settings.advanceSubject, vars);
    const advanceBody = rentReminderService.renderReminderTemplate(body.advanceTemplate || settings.advanceTemplate, vars);
    const dueSubject = rentReminderService.renderReminderTemplate(body.dueSubject || settings.dueSubject, vars);
    const dueBody = rentReminderService.renderReminderTemplate(body.dueTemplate || settings.dueTemplate, vars);
    const overdueSubject = rentReminderService.renderReminderTemplate(body.overdueSubject || settings.overdueSubject, vars);
    const overdueBody = rentReminderService.renderReminderTemplate(body.overdueTemplate || settings.overdueTemplate, vars);

    res.status(200).json({
      success: true,
      previews: {
        ADVANCE: { subject: advanceSubject, message: advanceBody },
        DUE_DATE: { subject: dueSubject, message: dueBody },
        OVERDUE: { subject: overdueSubject, message: overdueBody }
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

// POST /api/reminders/auto/test-email
async function sendTestReminderEmail(req, res) {
  try {
    const { to, stage = 'DUE_DATE', subject, message } = req.body || {};
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to).trim())) {
      return res.status(400).json({ success: false, message: 'A valid recipient email address is required for the test email.' });
    }

    const db = await getDb();
    const settings = await rentReminderService.getRentReminderSettings(db);
    const nowParts = rentReminderService.getTimeZoneDateParts(new Date(), settings.timezone);
    const vars = {
      studentName: 'Test Student',
      parentName: 'Test Parent',
      rentMonth: nowParts.yearMonth,
      rentAmount: 8500,
      paidAmount: 2500,
      pendingAmount: 6000,
      dueDate: rentReminderService.makeDateStr(nowParts.year, nowParts.month, settings.dueDay),
      hostelName: 'Akshaya Deluxe Boys Hostel'
    };

    const renderedSubject = `[TEST] ${rentReminderService.renderReminderTemplate(subject || settings.dueSubject, vars)}`;
    const renderedBody = rentReminderService.renderReminderTemplate(message || settings.dueTemplate, vars);

    const mailRes = await emailService.sendCustomRentReminderEmail({
      to: String(to).trim(),
      subject: renderedSubject,
      bodyText: renderedBody,
      stage,
      studentName: vars.studentName,
      rentMonth: vars.rentMonth,
      pendingAmount: vars.pendingAmount,
      dueDate: rentReminderService.formatReadableDueDate(vars.dueDate)
    });

    if (!mailRes.success) {
      return res.status(502).json({
        success: false,
        message: `Test email delivery failed: ${mailRes.error || 'Unknown SMTP error'}`
      });
    }

    res.status(200).json({
      success: true,
      message: `Test email sent successfully to ${String(to).trim()}.`,
      messageId: mailRes.messageId
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

// POST /api/reminders/auto/trigger
async function triggerAutoRemindersManual(req, res) {
  try {
    const body = req.body || {};
    const simDate = body.simulatedDate ? new Date(body.simulatedDate) : new Date();
    if (body.simulatedDate && Number.isNaN(simDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid date format.' });
    }
    const result = await rentReminderService.runRentReminderScheduler({
      triggerSource: 'MANUAL_ADMIN',
      nowDate: simDate,
      respectTimeWindow: false,
      allowWhenPaused: Boolean(body.forceWhenPaused)
    });
    res.status(200).json(result);
  } catch (err) {
    console.error('Manual Auto Reminder Trigger Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

// POST /api/reminders/logs/:id/retry
async function retryReminderLog(req, res) {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid reminder log ID.' });
    }
    const db = await getDb();
    const out = await rentReminderService.retryFailedReminder(db, id);
    if (!out.success && out.status === 'failed') {
      return res.status(502).json(out);
    }
    res.status(200).json(out);
  } catch (err) {
    const code = err.statusCode || 500;
    res.status(code).json({ success: false, message: err.message });
  }
}

// POST /api/reminders/cron/run (Protected by server-side secret header, never exposed to frontend)
async function runScheduledRentCron(req, res) {
  try {
    const configuredSecret = process.env.SCHEDULER_SECRET || process.env.CRON_SECRET || '';
    if (!configuredSecret) {
      return res.status(503).json({
        success: false,
        message: 'Scheduler secret is not configured on the server (set SCHEDULER_SECRET).'
      });
    }

    const headerSecret = req.headers['x-scheduler-secret'] ||
      (req.headers['authorization'] && String(req.headers['authorization']).startsWith('Bearer ')
        ? String(req.headers['authorization']).slice(7).trim()
        : '');

    if (!headerSecret) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Missing scheduler secret.' });
    }

    const bufA = Buffer.from(String(configuredSecret));
    const bufB = Buffer.from(String(headerSecret));
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Invalid scheduler secret.' });
    }

    const result = await rentReminderService.runRentReminderScheduler({
      triggerSource: 'EXTERNAL_CRON',
      nowDate: new Date(),
      respectTimeWindow: false,
      allowWhenPaused: false
    });
    res.status(200).json(result);
  } catch (err) {
    console.error('External Cron Rent Reminder Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

module.exports = {
  sendIndividualReminder,
  sendBulkReminders,
  sendTargetedReminder,
  getReminderLogs,
  sendDueReminders,
  getAutoReminderSettings,
  updateAutoReminderSettings,
  previewAutoReminderTemplates,
  sendTestReminderEmail,
  triggerAutoRemindersManual,
  retryReminderLog,
  runScheduledRentCron
};
