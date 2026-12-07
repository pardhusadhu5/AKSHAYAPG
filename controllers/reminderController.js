const crypto = require('crypto');
const { getDb } = require('../config/db');
const { createNotification } = require('../services/notificationService');
const emailService = require('../services/emailService');
const whatsappService = require('../services/whatsappService');
const rentReminderService = require('../services/rentReminderService');

function normalizeChannel(ch) {
  const c = String(ch || 'whatsapp').trim().toLowerCase();
  if (c === 'email' || c === 'gmail') return 'gmail';
  if (c === 'in_app' || c === 'inapp') return 'in_app';
  return 'whatsapp';
}

async function dispatchSingleStudentChannel({
  db,
  stud,
  channel,
  recipientRole,
  title,
  message,
  rentMonth,
  stage = 'MANUAL',
  outstandingAmount = 0,
  dueDateStr = ''
}) {
  const normChannel = normalizeChannel(channel);
  const sId = stud.id;
  const sName = stud.studentName || stud.studentname || 'Student';
  const parentPhone = stud.parentPhone || stud.parentphone || '';
  const studentEmail = stud.studentEmail || stud.studentemail || stud.uemail || '';
  const guardianEmail = stud.guardianEmail || stud.guardianemail || '';

  let status = 'failed';
  let resolvedRole = recipientRole || (normChannel === 'whatsapp' ? 'PARENT' : 'STUDENT');
  let recipientContact = null;
  let providerMessageId = null;
  let providerResponse = null;
  let failureReason = null;

  if (normChannel === 'whatsapp') {
    // WhatsApp API is disabled in Gmail-only mode; ensure zero WhatsApp API calls
    resolvedRole = 'PARENT';
    recipientContact = parentPhone || null;
    status = 'skipped';
    failureReason = 'WhatsApp delivery is disabled (Gmail Only mode).';
  } else if (normChannel === 'gmail') {
    recipientContact = resolvedRole === 'PARENT' ? (guardianEmail || null) : (studentEmail || null);
    if (!recipientContact || !String(recipientContact).trim()) {
      status = 'skipped';
      failureReason = resolvedRole === 'PARENT'
        ? 'Parent/Guardian email address is missing.'
        : 'Student email address is missing.';
    } else {
      recipientContact = String(recipientContact).trim();
      const mailRes = await emailService.sendCustomRentReminderEmail({
        to: recipientContact,
        subject: title,
        bodyText: message,
        stage,
        studentName: sName,
        rentMonth: rentMonth || '',
        pendingAmount: outstandingAmount,
        dueDate: dueDateStr
      });
      if (mailRes.success) {
        status = 'sent';
        providerMessageId = mailRes.messageId || null;
        providerResponse = mailRes.providerResponse || null;
      } else {
        status = 'failed';
        providerResponse = mailRes.providerResponse || null;
        failureReason = mailRes.error || 'Gmail SMTP delivery failed.';
      }
    }
  } else {
    resolvedRole = 'STUDENT';
    recipientContact = 'In-App Portal';
    const created = await createNotification({
      userId: stud.userId ?? stud.userid ?? null,
      studentId: sId,
      type: 'RENT_REMINDER',
      title,
      message,
      category: 'PAYMENT',
      channel: 'IN_APP',
      metadata: { rentMonth: rentMonth || null, outstandingAmount, stage }
    });
    if (created) {
      status = 'sent';
      providerMessageId = `NOTIF-${created.id}`;
      providerResponse = JSON.stringify({ notificationId: created.id });
    } else {
      status = 'failed';
      failureReason = 'Failed to insert in-app notification.';
    }
  }

  await db.query(
    `INSERT INTO reminders
       (studentId, title, message, channel, status, rentMonth, reminderStage, recipientRole, recipientContact, outstandingAmount, providerMessageId, providerResponse, failureReason, sentAt)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, CURRENT_TIMESTAMP)`,
    [
      sId,
      title,
      message,
      normChannel,
      status,
      rentMonth || null,
      stage,
      resolvedRole,
      recipientContact,
      Number(outstandingAmount || 0),
      providerMessageId,
      providerResponse,
      failureReason
    ]
  );

  return { status, channel: normChannel, recipientRole: resolvedRole, recipientContact, failureReason };
}

// Send individual reminder through actual provider (never fake 'sent')
async function sendIndividualReminder(req, res) {
  try {
    const { studentId, title, message, channel, recipientRole } = req.body;
    if (!studentId || !message || !channel) {
      return res.status(400).json({ success: false, message: 'Student ID, message, and channel are required.' });
    }

    const db = await getDb();
    const { rows: sRows } = await db.query(
      `SELECT s.*, u.email AS "studentEmail"
       FROM students s
       LEFT JOIN users u ON s.userId = u.id
       WHERE s.id = $1`,
      [studentId]
    );
    const student = sRows[0];
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }

    const settings = await rentReminderService.getRentReminderSettings(db);
    const nowParts = rentReminderService.getTimeZoneDateParts(new Date(), settings.timezone);
    const ob = await rentReminderService.getMonthlyRentObligation(db, student, nowParts.yearMonth, settings.dueDay);

    const out = await dispatchSingleStudentChannel({
      db,
      stud: student,
      channel,
      recipientRole,
      title: (title && String(title).trim()) || 'Rent Due Alert',
      message: String(message).trim(),
      rentMonth: nowParts.yearMonth,
      stage: 'MANUAL',
      outstandingAmount: ob.pendingAmount,
      dueDateStr: ob.dueDate ? rentReminderService.formatReadableDueDate(ob.dueDate) : ''
    });

    if (out.status === 'failed') {
      return res.status(502).json({
        success: false,
        status: out.status,
        message: `Delivery failed via ${out.channel}: ${out.failureReason || 'Provider error'}`,
        recipientContact: out.recipientContact,
        studentName: student.studentName || student.studentname
      });
    }

    if (out.status === 'skipped') {
      return res.status(400).json({
        success: false,
        status: out.status,
        message: `Skipped via ${out.channel}: ${out.failureReason || 'Recipient contact missing'}`,
        recipientContact: out.recipientContact,
        studentName: student.studentName || student.studentname
      });
    }

    res.status(200).json({
      success: true,
      status: out.status,
      message: `Reminder sent successfully via ${out.channel} to ${out.recipientContact}.`,
      recipientPhone: out.recipientContact,
      studentName: student.studentName || student.studentname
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

    // Query unpaid rent invoices for that billing month under Full Monthly Payment Only policy
    const { rows: unpaidPayments } = await db.query(
      `SELECT p.id, p.amountDue, s.id as "studentId", s.userId, s.studentName, s.phone, s.parentPhone, s.guardianEmail, u.email as "studentEmail"
       FROM payments p
       JOIN students s ON p.studentId = s.id
       LEFT JOIN users u ON s.userId = u.id
       WHERE p.billingMonth = $1 AND p.status != 'paid' AND s.status = 'active'`,
      [billingMonth]
    );

    if (unpaidPayments.length === 0) {
      return res.status(200).json({ success: true, message: 'All student accounts are fully paid for this month.' });
    }

    const settings = await rentReminderService.getRentReminderSettings(db);
    const targets = rentReminderService.buildDeliveryTargets(settings);
    const counts = { sent: 0, failed: 0, skipped: 0 };
    for (const pay of unpaidPayments) {
      const dueAmt = parseFloat(pay.amountDue ?? pay.amountdue ?? 0);
      const sName = pay.studentName || pay.studentname || 'Student';
      const msg = `Dear Parent/Student, the full monthly hostel rent of Rs. ${dueAmt.toLocaleString('en-IN')} for ${sName} (${billingMonth}) is pending. Please complete the payment. - Akshaya Deluxe Boys Hostel`;

      for (const t of targets) {
        const out = await dispatchSingleStudentChannel({
          db,
          stud: { ...pay, id: pay.studentId },
          channel: 'gmail',
          recipientRole: t.recipientRole,
          title: `Rent Due ${billingMonth}`,
          message: msg,
          rentMonth: billingMonth,
          stage: 'MANUAL',
          outstandingAmount: dueAmt
        });
        counts[out.status] = (counts[out.status] || 0) + 1;
      }
    }

    res.status(200).json({
      success: counts.sent > 0 || (counts.failed === 0 && counts.skipped > 0),
      message: `Processed ${unpaidPayments.length} unpaid student(s): ${counts.sent} sent, ${counts.failed} failed, ${counts.skipped} skipped.`,
      counts
    });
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
      const ch = String(channel).trim().toLowerCase();
      if (ch === 'gmail' || ch === 'email') {
        conditions.push(`LOWER(r.channel) IN ('gmail', 'email')`);
      } else {
        conditions.push(`LOWER(r.channel) = $${idx++}`);
        params.push(ch);
      }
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
      providerResponse: r.providerResponse || r.providerresponse || null,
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
    if (!targetType || !message || !String(message).trim()) {
      return res.status(400).json({ success: false, message: 'Target type and message content are required.' });
    }

    const db = await getDb();
    const commChannel = normalizeChannel(channel || 'whatsapp');
    const reminderTitle = (title && String(title).trim()) || 'Hostel Payment Reminder';
    const selectCols = `s.id, s.userId, s.studentName, s.phone, s.parentPhone, s.parentName, s.guardianEmail, s.monthlyRent, s.joinDate, u.email AS "studentEmail"`;
    let targetStudents = [];

    if (targetType === 'all_students') {
      const { rows } = await db.query(
        `SELECT ${selectCols} FROM students s LEFT JOIN users u ON s.userId = u.id WHERE s.status = 'active'`
      );
      targetStudents = rows;
    } else if (targetType === 'single_student') {
      if (!studentId) {
        return res.status(400).json({ success: false, message: 'Student selection is required for single student reminder.' });
      }
      const { rows } = await db.query(
        `SELECT ${selectCols} FROM students s LEFT JOIN users u ON s.userId = u.id WHERE s.id = $1`,
        [studentId]
      );
      targetStudents = rows;
    } else if (targetType === 'all_parents') {
      const { rows } = await db.query(
        `SELECT ${selectCols} FROM students s LEFT JOIN users u ON s.userId = u.id WHERE s.status = 'active'`
      );
      targetStudents = rows;
    } else if (targetType === 'selected_parents') {
      if (!selectedParentIds || !Array.isArray(selectedParentIds) || selectedParentIds.length === 0) {
        return res.status(400).json({ success: false, message: 'Parent selection is required for selected parents reminder.' });
      }
      const parsedIds = selectedParentIds.map(n => parseInt(n, 10)).filter(n => Number.isInteger(n) && n > 0);
      if (parsedIds.length === 0) {
        return res.status(400).json({ success: false, message: 'No valid parent selections provided.' });
      }
      const { rows } = await db.query(
        `SELECT ${selectCols} FROM students s LEFT JOIN users u ON s.userId = u.id WHERE s.id = ANY($1::int[])`,
        [parsedIds]
      );
      targetStudents = rows;
    } else {
      return res.status(400).json({ success: false, message: 'Invalid target type specified.' });
    }

    if (targetStudents.length === 0) {
      return res.status(400).json({ success: false, message: 'No eligible recipients found for selected target option.' });
    }

    const settings = await rentReminderService.getRentReminderSettings(db);
    const nowParts = rentReminderService.getTimeZoneDateParts(new Date(), settings.timezone);
    const rentMonth = nowParts.yearMonth;
    const isParentTarget = targetType === 'all_parents' || targetType === 'selected_parents' || commChannel === 'whatsapp';
    const recipientRole = isParentTarget ? 'PARENT' : 'STUDENT';

    const counts = { total: targetStudents.length, sent: 0, failed: 0, skipped: 0 };
    for (const stud of targetStudents) {
      const ob = await rentReminderService.getMonthlyRentObligation(db, stud, rentMonth, settings.dueDay);
      const out = await dispatchSingleStudentChannel({
        db,
        stud,
        channel: commChannel,
        recipientRole,
        title: reminderTitle,
        message: String(message).trim(),
        rentMonth,
        stage: 'MANUAL',
        outstandingAmount: ob.pendingAmount,
        dueDateStr: ob.dueDate ? rentReminderService.formatReadableDueDate(ob.dueDate) : ''
      });
      counts[out.status] = (counts[out.status] || 0) + 1;
    }

    const summaryMsg = `Reminder dispatch (${commChannel.toUpperCase()}): ${counts.sent} sent, ${counts.failed} failed, ${counts.skipped} skipped out of ${counts.total}.`;
    await db.query(
      `INSERT INTO notifications (type, message) VALUES ($1, $2)`,
      ['reminder_sent', summaryMsg]
    ).catch(() => {});

    res.status(200).json({
      success: counts.sent > 0 || (counts.failed === 0 && counts.skipped > 0),
      message: summaryMsg,
      count: counts.sent,
      counts
    });
  } catch (err) {
    console.error('Send Targeted Reminder Error:', err);
    res.status(500).json({ success: false, message: `Failed to send reminders: ${err.message}` });
  }
}

// Send automated reminders for unpaid monthly rent & advance fees under FULL MONTHLY PAYMENT ONLY policy
async function sendDueReminders(req, res) {
  try {
    const db = await getDb();
    const { rows: unpaidList } = await db.query(
      `SELECT p.id as paymentId, p.invoiceNumber, p.billingMonth, p.amountDue, p.lateFee, p.dueDate, p.createdAt, p.status,
              s.id as "studentId", s.userId, s.studentName, s.phone, s.parentPhone, s.parentName, s.guardianEmail, u.email AS "studentEmail"
       FROM payments p
       JOIN students s ON p.studentId = s.id
       LEFT JOIN users u ON s.userId = u.id
       WHERE LOWER(COALESCE(p.status, 'pending')) != 'paid'
         AND (p.billingMonth ~ '^\\d{4}-\\d{2}$' OR UPPER(COALESCE(p.billingMonth, '')) IN ('ADMISSION', 'ADVANCE_FEE'))
         AND LOWER(s.status) = 'active'
       ORDER BY p.dueDate ASC NULLS LAST, p.id ASC`
    );

    if (unpaidList.length === 0) {
      return res.status(200).json({ success: true, message: 'All student accounts are cleared! No pending or overdue rent or advance fee found.' });
    }

    const settings = await rentReminderService.getRentReminderSettings(db);
    const targets = rentReminderService.buildDeliveryTargets(settings);
    const counts = { total: unpaidList.length, sent: 0, failed: 0, skipped: 0 };

    for (const item of unpaidList) {
      const sName = item.studentName || item.studentname || 'Student';
      const rawMonth = item.billingMonth || item.billingmonth || '';
      const canonicalMonth = rentReminderService.normalizeInvoiceCycleKey(rawMonth);
      const monthLabel = rentReminderService.formatReadableRentMonth(canonicalMonth);
      const curStatus = (item.status || 'pending').toUpperCase();
      // Full monthly rent only: no partial-amount subtraction
      const fullMonthlyRent = parseFloat(item.amountDue || item.amountdue || 0) + parseFloat(item.lateFee || item.latefee || 0);
      const dueIso = rentReminderService.parsePgDateToIso(item.dueDate || item.duedate || item.createdAt || item.createdat, 'Asia/Kolkata');
      const dueStr = dueIso ? rentReminderService.formatReadableDueDate(dueIso) : 'immediate';
      const msg = `Dear Resident / Parent, the full ${monthLabel} hostel fee for ${sName} of Rs. ${fullMonthlyRent.toLocaleString('en-IN')} is ${curStatus} (due ${dueStr}). Please complete the payment to avoid late fees. - Akshaya Deluxe Boys Hostel`;

      for (const t of targets) {
        const out = await dispatchSingleStudentChannel({
          db,
          stud: { ...item, id: item.studentId },
          channel: 'gmail',
          recipientRole: t.recipientRole,
          title: `Rent ${curStatus}: ${monthLabel}`,
          message: msg,
          rentMonth: canonicalMonth,
          stage: 'MANUAL',
          outstandingAmount: fullMonthlyRent,
          dueDateStr: dueStr
        });
        counts[out.status] = (counts[out.status] || 0) + 1;
      }
    }

    await db.query(
      `INSERT INTO notifications (type, message) VALUES ($1, $2)`,
      ['reminder_sent', `Processed ${counts.total} due/overdue rent reminder(s): ${counts.sent} sent, ${counts.failed} failed, ${counts.skipped} skipped.`]
    ).catch(() => {});

    res.status(200).json({
      success: counts.sent > 0 || (counts.failed === 0 && counts.skipped > 0),
      message: `Processed ${counts.total} unpaid rent account(s): ${counts.sent} sent, ${counts.failed} failed, ${counts.skipped} skipped.`,
      count: counts.sent,
      counts
    });
  } catch (err) {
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
    const schedulerSecretConfigured = Boolean(
      String(process.env.SCHEDULER_SECRET || process.env.CRON_SECRET || '').trim()
    );

    res.status(200).json({
      success: true,
      settings,
      schedulerRuns: runs,
      channelStatus: {
        channelMode: 'GMAIL_ONLY',
        smtpConfigured,
        whatsappConfigured: false,
        whatsappEnabled: false,
        schedulerSecretConfigured,
        cronEndpoint: '/api/reminders/cron/run',
        missingEnvVars: {
          smtp: smtpConfigured ? [] : ['SMTP_USER (or GMAIL_USER)', 'SMTP_PASS (or GMAIL_APP_PASSWORD)', 'SMTP_HOST'],
          whatsapp: [],
          scheduler: schedulerSecretConfigured ? [] : ['SCHEDULER_SECRET']
        }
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
      pendingAmount: 8500,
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
      pendingAmount: 8500,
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
        message: `Test email delivery failed: ${mailRes.error || 'Unknown SMTP error'}`,
        resolvedIp: mailRes.resolvedIp || null,
        addressFamily: mailRes.addressFamily || null
      });
    }

    res.status(200).json({
      success: true,
      message: `Test email sent successfully to ${String(to).trim()}.`,
      messageId: mailRes.messageId,
      resolvedIp: mailRes.resolvedIp || null,
      addressFamily: mailRes.addressFamily || null
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

// POST /api/reminders/auto/verify-smtp
async function verifyAutoReminderSmtp(req, res) {
  try {
    const verification = await emailService.verifySmtpConnection();
    return res.status(verification.success ? 200 : (verification.configured ? 502 : 400)).json(verification);
  } catch (err) {
    return res.status(500).json({ success: false, configured: false, error: err.message });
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
    const configuredSecret = String(process.env.SCHEDULER_SECRET || process.env.CRON_SECRET || '').trim();
    if (!configuredSecret) {
      return res.status(503).json({
        success: false,
        message: 'Scheduler secret is not configured on the server (set SCHEDULER_SECRET).'
      });
    }

    const rawHeaderSecret = req.headers['x-scheduler-secret'] ||
      (req.headers['authorization'] && String(req.headers['authorization']).startsWith('Bearer ')
        ? String(req.headers['authorization']).slice(7)
        : '');
    const headerSecret = String(rawHeaderSecret || '').trim();

    if (!headerSecret) {
      return res.status(401).json({ success: false, message: 'Unauthorized: Missing scheduler secret.' });
    }

    const bufA = Buffer.from(configuredSecret);
    const bufB = Buffer.from(headerSecret);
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
  verifyAutoReminderSmtp,
  triggerAutoRemindersManual,
  retryReminderLog,
  runScheduledRentCron
};
