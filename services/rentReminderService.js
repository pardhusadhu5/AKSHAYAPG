const { getDb } = require('../config/db');
const emailService = require('./emailService');
const whatsappService = require('./whatsappService');
const { createNotification } = require('./notificationService');

const DEFAULT_TEMPLATES = {
  advanceSubject: 'Upcoming Hostel Rent Reminder - {{rent_month}}',
  advanceTemplate:
    'Dear {{parent_name}},\n\nThis is a friendly reminder that the monthly hostel rent for {{student_name}} for {{rent_month}} is Rs. {{rent_amount}} and is due on {{due_date}}.\n\nPlease complete the full monthly rent payment of Rs. {{pending_amount}} through the Student Portal or Hostel QR on time.\n\nRegards,\n{{hostel_name}}',
  dueSubject: 'Hostel Rent Due Today ({{due_date}}) - {{rent_month}}',
  dueTemplate:
    'Dear {{parent_name}},\n\nThe monthly hostel rent for {{student_name}} for {{rent_month}} (Rs. {{rent_amount}}) is due today ({{due_date}}).\n\nPlease complete the full monthly rent payment of Rs. {{pending_amount}} today via the Student Portal or Hostel QR to avoid late fees.\n\nRegards,\n{{hostel_name}}',
  overdueSubject: 'URGENT: Overdue Hostel Rent Notice - {{rent_month}}',
  overdueTemplate:
    'Dear {{parent_name}},\n\nThis is an urgent notice that the monthly hostel rent for {{student_name}} for {{rent_month}} (Rs. {{rent_amount}}, due on {{due_date}}) is currently OVERDUE.\n\nPlease complete the full pending monthly rent payment of Rs. {{pending_amount}} immediately via the Student Portal or contact the hostel office.\n\nRegards,\n{{hostel_name}}'
};

const VALID_RECIPIENTS = ['STUDENT', 'PARENT', 'BOTH'];
const VALID_CHANNELS = ['GMAIL', 'WHATSAPP', 'BOTH'];

function getTimeZoneDateParts(dateInput = new Date(), timeZone = 'Asia/Kolkata') {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = {};
  for (const p of fmt.formatToParts(dt)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const year = parseInt(parts.year, 10);
  const month = parseInt(parts.month, 10);
  const day = parseInt(parts.day, 10);
  const hour = parseInt(parts.hour, 10);
  const minute = parseInt(parts.minute, 10);
  return {
    year,
    month,
    day,
    hour,
    minute,
    isoDate: `${parts.year}-${parts.month}-${parts.day}`,
    yearMonth: `${parts.year}-${parts.month}`
  };
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatYearMonth(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function makeDateStr(year, month, day) {
  const maxDay = daysInMonth(year, month);
  const clampedDay = Math.min(Math.max(1, day), maxDay);
  return `${year}-${String(month).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function addCalendarDays(isoDateStr, deltaDays) {
  const [y, m, d] = isoDateStr.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function shiftYearMonth(year, month, deltaMonths) {
  const d = new Date(Date.UTC(year, month - 1 + deltaMonths, 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

function formatReadableDueDate(isoDateStr) {
  if (!isoDateStr) return '';
  const [y, m, d] = isoDateStr.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(d).padStart(2, '0')} ${months[(m - 1) % 12]} ${y}`;
}

function formatReadableRentMonth(yearMonth) {
  if (!yearMonth || !/^\d{4}-\d{2}$/.test(yearMonth)) return yearMonth || '';
  const [y, m] = yearMonth.split('-').map(Number);
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${months[(m - 1) % 12]} ${y}`;
}

function renderReminderTemplate(templateText, vars) {
  let out = String(templateText || '');
  const fullRent = Number(vars.rentAmount || 0);
  const effectivePending = vars.pendingAmount !== undefined ? Number(vars.pendingAmount) : fullRent;
  const replacements = {
    student_name: vars.studentName || 'Student',
    parent_name: vars.parentName || 'Parent / Guardian',
    rent_month: formatReadableRentMonth(vars.rentMonth) || vars.rentMonth || '',
    rent_amount: fullRent.toLocaleString('en-IN'),
    pending_amount: effectivePending.toLocaleString('en-IN'),
    due_date: formatReadableDueDate(vars.dueDate) || vars.dueDate || '',
    hostel_name: vars.hostelName || 'Akshaya Deluxe Boys Hostel'
  };
  Object.entries(replacements).forEach(([k, v]) => {
    const regex = new RegExp(`\\{\\{\\s*${k}\\s*\\}\\}`, 'gi');
    out = out.replace(regex, String(v));
  });
  return out;
}

function normalizeSettingsRow(row) {
  const r = row || {};
  return {
    id: r.id || 1,
    enabled: r.enabled !== undefined ? Boolean(r.enabled) : true,
    dueDay: Number(r.dueday ?? r.dueDay ?? 5),
    advanceDaysBefore: Number(r.advancedaysbefore ?? r.advanceDaysBefore ?? 3),
    sendAdvanceReminder: (r.sendadvancereminder ?? r.sendAdvanceReminder) !== false,
    sendDueDateReminder: (r.sendduedatereminder ?? r.sendDueDateReminder) !== false,
    overdueDaysAfter: Number(r.overduedaysafter ?? r.overdueDaysAfter ?? 2),
    sendOverdueReminder: (r.sendoverduereminder ?? r.sendOverdueReminder) !== false,
    sendHour: Number(r.sendhour ?? r.sendHour ?? 10),
    sendMinute: Number(r.sendminute ?? r.sendMinute ?? 0),
    timezone: r.timezone || 'Asia/Kolkata',
    recipients: String(r.recipients || 'BOTH').toUpperCase(),
    channels: String(r.channels || 'BOTH').toUpperCase(),
    advanceSubject: r.advancesubject || r.advanceSubject || DEFAULT_TEMPLATES.advanceSubject,
    advanceTemplate: r.advancetemplate || r.advanceTemplate || DEFAULT_TEMPLATES.advanceTemplate,
    dueSubject: r.duesubject || r.dueSubject || DEFAULT_TEMPLATES.dueSubject,
    dueTemplate: r.duetemplate || r.dueTemplate || DEFAULT_TEMPLATES.dueTemplate,
    overdueSubject: r.overduesubject || r.overdueSubject || DEFAULT_TEMPLATES.overdueSubject,
    overdueTemplate: r.overduetemplate || r.overdueTemplate || DEFAULT_TEMPLATES.overdueTemplate,
    whatsappTemplateName: r.whatsapptemplatename || r.whatsappTemplateName || '',
    lastRunAt: r.lastrunat || r.lastRunAt || null,
    lastRunStatus: r.lastrunstatus || r.lastRunStatus || null,
    lastRunSummary: r.lastrunsummary || r.lastRunSummary || null,
    updatedAt: r.updatedat || r.updatedAt || null
  };
}

async function getRentReminderSettings(db) {
  await db.query(`INSERT INTO rent_reminder_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`).catch(() => {});
  const { rows } = await db.query(`SELECT * FROM rent_reminder_settings WHERE id = 1`);
  return normalizeSettingsRow(rows[0]);
}

async function saveRentReminderSettings(db, input) {
  const cur = await getRentReminderSettings(db);
  const dueDay = parseInt(input.dueDay ?? cur.dueDay, 10);
  const advanceDaysBefore = parseInt(input.advanceDaysBefore ?? cur.advanceDaysBefore, 10);
  const overdueDaysAfter = parseInt(input.overdueDaysAfter ?? cur.overdueDaysAfter, 10);
  const sendHour = parseInt(input.sendHour ?? cur.sendHour, 10);
  const sendMinute = parseInt(input.sendMinute ?? cur.sendMinute, 10);
  const recipients = String(input.recipients ?? cur.recipients).trim().toUpperCase();
  const channels = String(input.channels ?? cur.channels).trim().toUpperCase();

  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
    throw Object.assign(new Error('Monthly rent due date must be between 1 and 31.'), { statusCode: 400 });
  }
  if (!Number.isInteger(advanceDaysBefore) || advanceDaysBefore < 0 || advanceDaysBefore > 20) {
    throw Object.assign(new Error('Advance reminder days must be between 0 and 20.'), { statusCode: 400 });
  }
  if (!Number.isInteger(overdueDaysAfter) || overdueDaysAfter < 1 || overdueDaysAfter > 30) {
    throw Object.assign(new Error('Overdue reminder days must be between 1 and 30.'), { statusCode: 400 });
  }
  if (!Number.isInteger(sendHour) || sendHour < 0 || sendHour > 23 || !Number.isInteger(sendMinute) || sendMinute < 0 || sendMinute > 59) {
    throw Object.assign(new Error('Valid sending time (HH:MM) is required.'), { statusCode: 400 });
  }
  if (!VALID_RECIPIENTS.includes(recipients)) {
    throw Object.assign(new Error('Recipients must be STUDENT, PARENT, or BOTH.'), { statusCode: 400 });
  }
  if (!VALID_CHANNELS.includes(channels)) {
    throw Object.assign(new Error('Channels must be GMAIL, WHATSAPP, or BOTH.'), { statusCode: 400 });
  }
  if (recipients === 'STUDENT' && channels === 'WHATSAPP') {
    throw Object.assign(new Error('WhatsApp reminders can only be sent to registered parent phone numbers, not students.'), { statusCode: 400 });
  }

  const next = {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : cur.enabled,
    dueDay,
    advanceDaysBefore,
    sendAdvanceReminder: input.sendAdvanceReminder !== undefined ? Boolean(input.sendAdvanceReminder) : cur.sendAdvanceReminder,
    sendDueDateReminder: input.sendDueDateReminder !== undefined ? Boolean(input.sendDueDateReminder) : cur.sendDueDateReminder,
    overdueDaysAfter,
    sendOverdueReminder: input.sendOverdueReminder !== undefined ? Boolean(input.sendOverdueReminder) : cur.sendOverdueReminder,
    sendHour,
    sendMinute,
    timezone: 'Asia/Kolkata',
    recipients,
    channels,
    advanceSubject: String(input.advanceSubject ?? cur.advanceSubject).trim() || DEFAULT_TEMPLATES.advanceSubject,
    advanceTemplate: String(input.advanceTemplate ?? cur.advanceTemplate).trim() || DEFAULT_TEMPLATES.advanceTemplate,
    dueSubject: String(input.dueSubject ?? cur.dueSubject).trim() || DEFAULT_TEMPLATES.dueSubject,
    dueTemplate: String(input.dueTemplate ?? cur.dueTemplate).trim() || DEFAULT_TEMPLATES.dueTemplate,
    overdueSubject: String(input.overdueSubject ?? cur.overdueSubject).trim() || DEFAULT_TEMPLATES.overdueSubject,
    overdueTemplate: String(input.overdueTemplate ?? cur.overdueTemplate).trim() || DEFAULT_TEMPLATES.overdueTemplate,
    whatsappTemplateName: String(input.whatsappTemplateName ?? cur.whatsappTemplateName ?? '').trim()
  };

  const { rows } = await db.query(
    `UPDATE rent_reminder_settings
     SET enabled = $1,
         dueDay = $2,
         advanceDaysBefore = $3,
         sendAdvanceReminder = $4,
         sendDueDateReminder = $5,
         overdueDaysAfter = $6,
         sendOverdueReminder = $7,
         sendHour = $8,
         sendMinute = $9,
         timezone = $10,
         recipients = $11,
         channels = $12,
         advanceSubject = $13,
         advanceTemplate = $14,
         dueSubject = $15,
         dueTemplate = $16,
         overdueSubject = $17,
         overdueTemplate = $18,
         whatsappTemplateName = $19,
         updatedAt = CURRENT_TIMESTAMP
     WHERE id = 1
     RETURNING *`,
    [
      next.enabled,
      next.dueDay,
      next.advanceDaysBefore,
      next.sendAdvanceReminder,
      next.sendDueDateReminder,
      next.overdueDaysAfter,
      next.sendOverdueReminder,
      next.sendHour,
      next.sendMinute,
      next.timezone,
      next.recipients,
      next.channels,
      next.advanceSubject,
      next.advanceTemplate,
      next.dueSubject,
      next.dueTemplate,
      next.overdueSubject,
      next.overdueTemplate,
      next.whatsappTemplateName
    ]
  );

  // Sync shared billing keys in hostelSettings cleanly
  await db.query(
    `INSERT INTO hostelSettings (key, value) VALUES
      ('autoReminderEnabled', $1),
      ('rentDueDay', $2),
      ('autoReminderDaysBeforeDue', $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [String(next.enabled), String(next.dueDay), String(next.advanceDaysBefore)]
  ).catch(() => {});

  return normalizeSettingsRow(rows[0]);
}

/**
 * Fetches actual monthly rent ledger obligation from payments table under the FULL MONTHLY PAYMENT ONLY policy.
 * Partial payments are never used here: unpaid students owe full monthly rent; fully paid students owe 0.
 * Ignores non-rent invoices (e.g. ADMISSION/deposits) and unverified QR submissions.
 */
async function getMonthlyRentObligation(db, student, rentMonth, dueDay, billingCycleType = 'CALENDAR_MONTH') {
  const { rows: payRows } = await db.query(
    `SELECT * FROM payments
     WHERE studentId = $1 AND billingMonth = $2 AND billingMonth ~ '^\\d{4}-\\d{2}$'
     LIMIT 1`,
    [student.id, rentMonth]
  );

  const [y, m] = rentMonth.split('-').map(Number);
  const defaultDueDate = makeDateStr(y, m, dueDay);

  if (payRows[0]) {
    const p = payRows[0];
    const baseDue = parseFloat(p.amountDue ?? p.amountdue ?? 0);
    const lateFee = parseFloat(p.lateFee ?? p.latefee ?? 0);
    const rentAmount = baseDue + lateFee;
    const paidAmount = parseFloat(p.amountPaid ?? p.amountpaid ?? 0);
    const status = String(p.status || 'pending').toLowerCase();
    const isPaid = status === 'paid' || (rentAmount > 0 && paidAmount >= rentAmount - 0.01);
    const pendingAmount = isPaid ? 0 : rentAmount;

    let dueDateStr = defaultDueDate;
    const rawDue = p.dueDate ?? p.duedate;
    if (rawDue && billingCycleType === 'JOINING_DATE') {
      dueDateStr = rawDue instanceof Date ? rawDue.toISOString().split('T')[0] : String(rawDue).split('T')[0].split(' ')[0];
    }

    return {
      hasInvoice: true,
      feeId: p.id,
      rentAmount,
      pendingAmount,
      isPaid,
      dueDate: dueDateStr
    };
  }

  // Fallback to student's monthlyRent if invoice hasn't been generated yet for candidate month
  const baseRent = parseFloat(student.monthlyRent ?? student.monthlyrent ?? 0);
  if (!Number.isFinite(baseRent) || baseRent <= 0) {
    return { hasInvoice: false, feeId: null, rentAmount: 0, pendingAmount: 0, isPaid: true, dueDate: defaultDueDate };
  }

  let effectiveDueDate = defaultDueDate;
  if (billingCycleType === 'JOINING_DATE' && (student.checkInDate || student.checkindate || student.joinDate || student.joindate)) {
    const rawJoin = student.checkInDate || student.checkindate || student.joinDate || student.joindate;
    const joinDt = new Date(rawJoin);
    if (!Number.isNaN(joinDt.getTime())) {
      const cycleStart = makeDateStr(y, m, Math.min(joinDt.getUTCDate(), 28));
      effectiveDueDate = addCalendarDays(cycleStart, dueDay);
    }
  }

  // Skip candidate months from before the student joined
  const rawJoin = student.joinDate || student.joindate;
  if (rawJoin) {
    const joinStr = rawJoin instanceof Date ? rawJoin.toISOString().split('T')[0] : String(rawJoin).split('T')[0].split(' ')[0];
    if (joinStr && joinStr > effectiveDueDate) {
      return { hasInvoice: false, feeId: null, rentAmount: baseRent, pendingAmount: 0, isPaid: true, dueDate: effectiveDueDate };
    }
  }

  return {
    hasInvoice: false,
    feeId: null,
    rentAmount: baseRent,
    pendingAmount: baseRent,
    isPaid: false,
    dueDate: effectiveDueDate
  };
}

function getMatchingStageForDueDate(todayIso, dueDateStr, settings) {
  const advanceDate = addCalendarDays(dueDateStr, -settings.advanceDaysBefore);
  const overdueDate = addCalendarDays(dueDateStr, settings.overdueDaysAfter);

  if (settings.sendDueDateReminder && todayIso === dueDateStr) {
    return 'DUE_DATE';
  }
  if (settings.sendAdvanceReminder && settings.advanceDaysBefore > 0 && todayIso === advanceDate) {
    return 'ADVANCE';
  }
  if (settings.sendOverdueReminder && todayIso === overdueDate) {
    return 'OVERDUE';
  }
  return null;
}

function getTemplateForStage(settings, stage) {
  if (stage === 'ADVANCE') {
    return { subjectTpl: settings.advanceSubject, bodyTpl: settings.advanceTemplate };
  }
  if (stage === 'OVERDUE') {
    return { subjectTpl: settings.overdueSubject, bodyTpl: settings.overdueTemplate };
  }
  return { subjectTpl: settings.dueSubject, bodyTpl: settings.dueTemplate };
}

function buildDeliveryTargets(settings) {
  const targets = [];
  const wantsGmail = settings.channels === 'GMAIL' || settings.channels === 'BOTH';
  const wantsWhatsApp = settings.channels === 'WHATSAPP' || settings.channels === 'BOTH';

  if (wantsGmail) {
    if (settings.recipients === 'STUDENT' || settings.recipients === 'BOTH') {
      targets.push({ channel: 'gmail', recipientRole: 'STUDENT' });
    }
    if (settings.recipients === 'PARENT' || settings.recipients === 'BOTH') {
      targets.push({ channel: 'gmail', recipientRole: 'PARENT' });
    }
  }
  if (wantsWhatsApp) {
    // STRICT POLICY: WhatsApp is strictly restricted to PARENT recipients ONLY. Never students.
    if (settings.recipients === 'PARENT' || settings.recipients === 'BOTH') {
      targets.push({ channel: 'whatsapp', recipientRole: 'PARENT' });
    }
  }
  return targets;
}

async function deliverToChannel({
  channel,
  recipientRole,
  recipientContact,
  subject,
  bodyText,
  stage,
  vars,
  settings,
  deliverers = {}
}) {
  // Final hard security guard: WhatsApp MUST ONLY ever deliver to registered PARENT numbers
  if (channel === 'whatsapp' && recipientRole !== 'PARENT') {
    return { success: false, skipped: true, error: 'WhatsApp reminders are restricted strictly to registered parent phone numbers.' };
  }

  if (channel === 'gmail') {
    if (!recipientContact || !String(recipientContact).trim()) {
      return {
        success: false,
        skipped: true,
        error: recipientRole === 'PARENT' ? 'Parent email address is missing.' : 'Student email address is missing.'
      };
    }
    const emailFn = deliverers.sendEmail || emailService.sendCustomRentReminderEmail;
    return emailFn({
      to: String(recipientContact).trim(),
      subject,
      bodyText,
      stage,
      studentName: vars.studentName,
      rentMonth: vars.rentMonth,
      pendingAmount: vars.pendingAmount,
      dueDate: formatReadableDueDate(vars.dueDate)
    });
  }

  if (channel === 'whatsapp') {
    const cleanWa = whatsappService.normalizeWhatsAppPhone(recipientContact);
    if (!cleanWa || cleanWa.length < 10) {
      return {
        success: false,
        skipped: true,
        error: 'Registered parent phone number is missing or invalid.'
      };
    }
    const waFn = deliverers.sendWhatsApp || whatsappService.sendParentWhatsAppReminder;
    return waFn({
      parentPhone: recipientContact,
      messageText: bodyText,
      templateName: settings.whatsappTemplateName || '',
      templateParams: [
        vars.studentName,
        formatReadableRentMonth(vars.rentMonth),
        `Rs. ${Number(vars.pendingAmount || 0).toLocaleString('en-IN')}`,
        formatReadableDueDate(vars.dueDate)
      ]
    });
  }

  return { success: false, skipped: false, error: `Unsupported reminder channel: ${channel}` };
}

/**
 * Core dispatch + DB duplicate lock for a single (student, rentMonth, stage, channel, recipientRole)
 */
async function dispatchSingleReminderEntry(db, {
  student,
  obligation,
  rentMonth,
  stage,
  channel,
  recipientRole,
  settings,
  hostelName,
  deliverers = {}
}) {
  // Enforce parent-only invariant for WhatsApp
  if (channel === 'whatsapp' && recipientRole !== 'PARENT') {
    return { outcome: 'skipped', reason: 'WhatsApp restricted to parents only' };
  }

  const studentName = student.studentName || student.studentname || 'Student';
  const parentName = student.parentName || student.parentname || 'Parent / Guardian';
  const studentEmail = student.studentEmail || student.studentemail || '';
  const parentEmail = student.guardianEmail || student.guardianemail || '';
  const parentPhone = student.parentPhone || student.parentphone || '';

  const recipientContact =
    channel === 'whatsapp'
      ? parentPhone
      : (recipientRole === 'PARENT' ? parentEmail : studentEmail);

  const vars = {
    studentName,
    parentName,
    rentMonth,
    rentAmount: obligation.rentAmount,
    pendingAmount: obligation.pendingAmount,
    dueDate: obligation.dueDate,
    hostelName
  };

  const { subjectTpl, bodyTpl } = getTemplateForStage(settings, stage);
  const subject = renderReminderTemplate(subjectTpl, vars);
  const messageText = renderReminderTemplate(bodyTpl, vars);

  // Check missing contact BEFORE taking a 'sent'/'scheduled' unique slot — log clearly as 'skipped'
  const cleanContact = String(recipientContact || '').trim();
  const missingContactReason =
    channel === 'whatsapp' && (!whatsappService.normalizeWhatsAppPhone(cleanContact) || whatsappService.normalizeWhatsAppPhone(cleanContact).length < 10)
      ? 'Registered parent phone number is missing or invalid.'
      : (channel === 'gmail' && !cleanContact
          ? (recipientRole === 'PARENT' ? 'Parent email address is missing.' : 'Student email address is missing.')
          : null);

  if (missingContactReason) {
    const { rows: [existingSkip] } = await db.query(
      `SELECT id FROM reminders
       WHERE studentId = $1 AND rentMonth = $2 AND reminderStage = $3 AND channel = $4 AND recipientRole = $5 AND LOWER(status) IN ('sent', 'scheduled', 'skipped')
       LIMIT 1`,
      [student.id, rentMonth, stage, channel, recipientRole]
    );
    if (existingSkip) {
      return { outcome: 'duplicate_skipped' };
    }
    const { rows: [skipIns] } = await db.query(
      `INSERT INTO reminders
        (studentId, title, message, channel, sentAt, status, rentMonth, reminderStage, recipientRole, recipientContact, outstandingAmount, failureReason, updatedAt)
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, 'skipped', $5, $6, $7, NULL, $8, $9, CURRENT_TIMESTAMP)
       RETURNING id`,
      [student.id, subject, messageText, channel, rentMonth, stage, recipientRole, obligation.pendingAmount, missingContactReason]
    );
    return { outcome: 'skipped', reminderId: skipIns.id, reason: missingContactReason };
  }

  // Atomically reserve unique slot (status='scheduled') so concurrent workers cannot send twice
  let reservedId = null;
  try {
    const { rows: insRows } = await db.query(
      `INSERT INTO reminders
        (studentId, title, message, channel, sentAt, status, rentMonth, reminderStage, recipientRole, recipientContact, outstandingAmount, scheduledFor, updatedAt)
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, 'scheduled', $5, $6, $7, $8, $9, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       RETURNING id`,
      [student.id, subject, messageText, channel, rentMonth, stage, recipientRole, cleanContact, obligation.pendingAmount]
    );
    reservedId = insRows[0].id;
  } catch (err) {
    if (err && err.code === '23505') {
      return { outcome: 'duplicate_skipped' };
    }
    throw err;
  }

  const res = await deliverToChannel({
    channel,
    recipientRole,
    recipientContact: cleanContact,
    subject,
    bodyText: messageText,
    stage,
    vars,
    settings,
    deliverers
  });

  if (res && res.success) {
    await db.query(
      `UPDATE reminders
       SET status = 'sent',
           sentAt = CURRENT_TIMESTAMP,
           providerMessageId = $1,
           providerResponse = $2,
           failureReason = NULL,
           updatedAt = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [res.messageId || null, res.providerResponse || null, reservedId]
    );
    return { outcome: 'sent', reminderId: reservedId };
  }

  const targetStatus = (res && res.skipped) ? 'skipped' : 'failed';
  const failMsg = (res && res.error) || 'Delivery failed';
  await db.query(
    `UPDATE reminders
     SET status = $1,
         providerResponse = $2,
         failureReason = $3,
         updatedAt = CURRENT_TIMESTAMP
     WHERE id = $4`,
    [targetStatus, (res && res.providerResponse) || null, failMsg, reservedId]
  );
  return { outcome: targetStatus, reminderId: reservedId, error: failMsg };
}

/**
 * Evaluate and send all eligible monthly rent reminders for the current date in configured timezone.
 */
async function runRentReminderScheduler({
  triggerSource = 'AUTO_TICK',
  nowDate = new Date(),
  respectTimeWindow = false,
  allowWhenPaused = false,
  deliverers = {}
} = {}) {
  const db = await getDb();
  const client = await db.connect();
  let lockAcquired = false;
  let runId = null;

  try {
    const lockRes = await client.query(`SELECT pg_try_advisory_lock(hashtext('akshayapg_rent_scheduler_run')) AS locked`);
    lockAcquired = Boolean(lockRes.rows[0] && lockRes.rows[0].locked);
    if (!lockAcquired) {
      return { success: true, status: 'SKIPPED_LOCKED', message: 'Scheduler run already in progress.' };
    }

    const settings = await getRentReminderSettings(db);
    const nowParts = getTimeZoneDateParts(nowDate, settings.timezone || 'Asia/Kolkata');

    if (!settings.enabled && !allowWhenPaused) {
      const { rows: [rRow] } = await db.query(
        `INSERT INTO reminder_scheduler_runs (triggerSource, status, details, finishedAt)
         VALUES ($1, 'SKIPPED_PAUSED', 'Automatic reminders are currently paused.', CURRENT_TIMESTAMP)
         RETURNING id`,
        [triggerSource]
      );
      await db.query(
        `UPDATE rent_reminder_settings SET lastRunAt = CURRENT_TIMESTAMP, lastRunStatus = 'SKIPPED_PAUSED', lastRunSummary = 'Paused' WHERE id = 1`
      );
      return { success: true, runId: rRow.id, status: 'SKIPPED_PAUSED', message: 'Automatic reminders are paused.' };
    }

    if (respectTimeWindow) {
      const currentTotalMinutes = nowParts.hour * 60 + nowParts.minute;
      const targetTotalMinutes = settings.sendHour * 60 + settings.sendMinute;
      if (currentTotalMinutes < targetTotalMinutes) {
        return { success: true, status: 'BEFORE_SEND_TIME', message: `Scheduled send time ${settings.sendHour}:${String(settings.sendMinute).padStart(2, '0')} IST not yet reached.` };
      }
    }

    const { rows: [runRow] } = await db.query(
      `INSERT INTO reminder_scheduler_runs (triggerSource, status) VALUES ($1, 'RUNNING') RETURNING id`,
      [triggerSource]
    );
    runId = runRow.id;

    // Fetch hostel settings + billing cycle type
    const { rows: hsRows } = await db.query(
      `SELECT key, value FROM hostelSettings WHERE key IN ('hostelName', 'billingCycleType')`
    );
    const hs = {};
    hsRows.forEach(r => { hs[r.key] = r.value; });
    const hostelName = hs.hostelName || 'Akshaya Deluxe Boys Hostel';
    const billingCycleType = hs.billingCycleType || 'CALENDAR_MONTH';

    // Query active students with rent obligations or monthly rent invoices
    const { rows: students } = await db.query(
      `SELECT s.*, u.email AS "studentEmail"
       FROM students s
       LEFT JOIN users u ON s.userId = u.id
       WHERE LOWER(s.status) = 'active'
       ORDER BY s.id ASC`
    );

    const candidateMonths = [
      shiftYearMonth(nowParts.year, nowParts.month, -1),
      { year: nowParts.year, month: nowParts.month },
      shiftYearMonth(nowParts.year, nowParts.month, 1)
    ].map(m => formatYearMonth(m.year, m.month));

    const deliveryTargets = buildDeliveryTargets(settings);
    let eligibleCount = 0;
    let sentCount = 0;
    let failedCount = 0;
    let skippedCount = 0;

    for (const stud of students) {
      for (const rentMonth of candidateMonths) {
        const obligation = await getMonthlyRentObligation(db, stud, rentMonth, settings.dueDay, billingCycleType);
        if (obligation.isPaid || obligation.pendingAmount <= 0.01) {
          continue;
        }

        const stage = getMatchingStageForDueDate(nowParts.isoDate, obligation.dueDate, settings);
        if (!stage) continue;

        eligibleCount++;
        for (const t of deliveryTargets) {
          const outcomeRes = await dispatchSingleReminderEntry(db, {
            student: stud,
            obligation,
            rentMonth,
            stage,
            channel: t.channel,
            recipientRole: t.recipientRole,
            settings,
            hostelName,
            deliverers
          });

          if (outcomeRes.outcome === 'sent') sentCount++;
          else if (outcomeRes.outcome === 'failed') failedCount++;
          else skippedCount++;
        }
      }
    }

    const summaryText = `${nowParts.isoDate}: ${eligibleCount} eligible obligation(s) -> ${sentCount} sent, ${failedCount} failed, ${skippedCount} skipped.`;
    await db.query(
      `UPDATE reminder_scheduler_runs
       SET status = 'COMPLETED', eligibleCount = $1, sentCount = $2, failedCount = $3, skippedCount = $4, details = $5, finishedAt = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [eligibleCount, sentCount, failedCount, skippedCount, summaryText, runId]
    );
    await db.query(
      `UPDATE rent_reminder_settings SET lastRunAt = CURRENT_TIMESTAMP, lastRunStatus = 'COMPLETED', lastRunSummary = $1 WHERE id = 1`,
      [summaryText]
    );

    return {
      success: true,
      runId,
      status: 'COMPLETED',
      dateIst: nowParts.isoDate,
      eligibleCount,
      sentCount,
      failedCount,
      skippedCount,
      message: summaryText
    };
  } catch (err) {
    console.error('[RentReminderScheduler] Execution Error:', err);
    if (runId) {
      await db.query(
        `UPDATE reminder_scheduler_runs SET status = 'FAILED', errorMessage = $1, finishedAt = CURRENT_TIMESTAMP WHERE id = $2`,
        [err.message, runId]
      ).catch(() => {});
    }
    throw err;
  } finally {
    if (lockAcquired) {
      await client.query(`SELECT pg_advisory_unlock(hashtext('akshayapg_rent_scheduler_run'))`).catch(() => {});
    }
    client.release();
  }
}

/**
 * Safely retry a single FAILED reminder log entry after re-verifying balance & uniqueness
 */
async function retryFailedReminder(db, reminderId, deliverers = {}) {
  const { rows: rRows } = await db.query(`SELECT * FROM reminders WHERE id = $1`, [reminderId]);
  const rem = rRows[0];
  if (!rem) {
    throw Object.assign(new Error('Reminder log record not found.'), { statusCode: 404 });
  }

  const curStatus = String(rem.status || '').toLowerCase();
  if (curStatus === 'sent') {
    throw Object.assign(new Error('This reminder has already been sent successfully.'), { statusCode: 409 });
  }

  const studentId = rem.studentId ?? rem.studentid;
  const channel = String(rem.channel || '').toLowerCase();
  const recipientRole = String(rem.recipientRole || rem.recipientrole || '').toUpperCase();
  const rentMonth = rem.rentMonth || rem.rentmonth;
  const stage = rem.reminderStage || rem.reminderstage;

  if (channel === 'whatsapp' && recipientRole !== 'PARENT') {
    throw Object.assign(new Error('Blocked: WhatsApp notifications are restricted to parents only.'), { statusCode: 400 });
  }

  const { rows: sRows } = await db.query(
    `SELECT s.*, u.email AS "studentEmail"
     FROM students s
     LEFT JOIN users u ON s.userId = u.id
     WHERE s.id = $1`,
    [studentId]
  );
  const student = sRows[0];
  if (!student || String(student.status || '').toLowerCase() !== 'active') {
    await db.query(
      `UPDATE reminders SET status = 'skipped', failureReason = 'Student is no longer active', updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
      [reminderId]
    );
    return { success: false, status: 'skipped', message: 'Student is no longer active; retry skipped.' };
  }

  const settings = await getRentReminderSettings(db);
  const { rows: hsRows } = await db.query(`SELECT key, value FROM hostelSettings WHERE key IN ('hostelName', 'billingCycleType')`);
  const hs = {};
  hsRows.forEach(r => { hs[r.key] = r.value; });
  const hostelName = hs.hostelName || 'Akshaya Deluxe Boys Hostel';
  const billingCycleType = hs.billingCycleType || 'CALENDAR_MONTH';

  let obligation = {
    rentAmount: parseFloat(rem.outstandingAmount ?? rem.outstandingamount ?? student.monthlyRent ?? 0),
    pendingAmount: parseFloat(rem.outstandingAmount ?? rem.outstandingamount ?? student.monthlyRent ?? 0),
    isPaid: false,
    dueDate: ''
  };

  const isAutomatedStage = ['ADVANCE', 'DUE_DATE', 'OVERDUE'].includes(String(stage || '').toUpperCase());

  if (isAutomatedStage && rentMonth && /^\d{4}-\d{2}$/.test(rentMonth)) {
    obligation = await getMonthlyRentObligation(db, student, rentMonth, settings.dueDay, billingCycleType);
    if (obligation.isPaid || obligation.pendingAmount <= 0.01) {
      await db.query(
        `UPDATE reminders SET status = 'skipped', failureReason = 'Rent is now fully paid', updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
        [reminderId]
      );
      return { success: false, status: 'skipped', message: 'Rent is already fully paid. Future retry skipped.' };
    }
  }

  // Check if another SENT row already exists for same unique key
  if (isAutomatedStage && rentMonth && stage && recipientRole) {
    const { rows: existingSent } = await db.query(
      `SELECT id FROM reminders
       WHERE id <> $1 AND studentId = $2 AND rentMonth = $3 AND reminderStage = $4 AND channel = $5 AND recipientRole = $6 AND LOWER(status) = 'sent'
       LIMIT 1`,
      [reminderId, studentId, rentMonth, stage, channel, recipientRole]
    );
    if (existingSent[0]) {
      return { success: false, status: 'duplicate', message: 'A reminder for this student, month, stage, recipient, and channel was already sent.' };
    }
  }

  const normalizedChannel = channel === 'email' ? 'gmail' : channel;
  const recipientContact =
    normalizedChannel === 'whatsapp'
      ? (student.parentPhone || student.parentphone || '')
      : normalizedChannel === 'in_app'
        ? 'In-App Portal'
        : (recipientRole === 'PARENT' ? (student.guardianEmail || student.guardianemail || '') : (student.studentEmail || student.studentemail || ''));

  const vars = {
    studentName: student.studentName || student.studentname || 'Student',
    parentName: student.parentName || student.parentname || 'Parent / Guardian',
    rentMonth: rentMonth || '',
    rentAmount: obligation.rentAmount,
    pendingAmount: obligation.pendingAmount,
    dueDate: obligation.dueDate,
    hostelName
  };

  let subject = rem.title;
  let bodyText = rem.message;
  if (isAutomatedStage) {
    const tpls = getTemplateForStage(settings, String(stage).toUpperCase());
    subject = renderReminderTemplate(tpls.subjectTpl, vars);
    bodyText = renderReminderTemplate(tpls.bodyTpl, vars);
  }

  let res;
  if (normalizedChannel === 'in_app') {
    const created = await createNotification({
      userId: student.userId ?? student.userid,
      studentId,
      type: 'RENT_REMINDER',
      title: subject,
      message: bodyText,
      category: 'PAYMENT',
      channel: 'IN_APP',
      metadata: { rentMonth: rentMonth || null, outstandingAmount: obligation.pendingAmount }
    });
    res = created
      ? { success: true, messageId: `NOTIF-${created.id}`, providerResponse: JSON.stringify({ notificationId: created.id }) }
      : { success: false, error: 'Failed to create in-app notification.' };
  } else {
    res = await deliverToChannel({
      channel: normalizedChannel,
      recipientRole: recipientRole || (normalizedChannel === 'whatsapp' ? 'PARENT' : 'STUDENT'),
      recipientContact,
      subject,
      bodyText,
      stage: isAutomatedStage ? String(stage).toUpperCase() : 'MANUAL',
      vars,
      settings,
      deliverers
    });
  }

  if (res && res.success) {
    await db.query(
      `UPDATE reminders
       SET status = 'sent',
           recipientContact = $1,
           outstandingAmount = $2,
           title = $3,
           message = $4,
           sentAt = CURRENT_TIMESTAMP,
           providerMessageId = $5,
           providerResponse = $6,
           failureReason = NULL,
           retryCount = COALESCE(retryCount, 0) + 1,
           updatedAt = CURRENT_TIMESTAMP
       WHERE id = $7`,
      [recipientContact || null, obligation.pendingAmount, subject, bodyText, res.messageId || null, res.providerResponse || null, reminderId]
    );
    return { success: true, status: 'sent', message: 'Reminder resent successfully.' };
  }

  const nextStatus = (res && res.skipped) ? 'skipped' : 'failed';
  const errMsg = (res && res.error) || 'Retry delivery failed';
  await db.query(
    `UPDATE reminders
     SET status = $1,
         recipientContact = $2,
         providerResponse = $3,
         failureReason = $4,
         retryCount = COALESCE(retryCount, 0) + 1,
         updatedAt = CURRENT_TIMESTAMP
     WHERE id = $5`,
    [nextStatus, recipientContact || null, (res && res.providerResponse) || null, errMsg, reminderId]
  );
  return { success: false, status: nextStatus, message: errMsg };
}

module.exports = {
  DEFAULT_TEMPLATES,
  getTimeZoneDateParts,
  daysInMonth,
  makeDateStr,
  addCalendarDays,
  formatReadableDueDate,
  formatReadableRentMonth,
  renderReminderTemplate,
  getRentReminderSettings,
  saveRentReminderSettings,
  getMonthlyRentObligation,
  getMatchingStageForDueDate,
  buildDeliveryTargets,
  runRentReminderScheduler,
  retryFailedReminder
};
