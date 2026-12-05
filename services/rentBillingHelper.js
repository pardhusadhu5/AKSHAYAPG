const MONTH_REGEX = /^(\d{4})-(\d{2})$/;

function getIstIsoDate(dateInput = new Date()) {
  const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(dt);
}

function formatIsoCalendarDate(year, month, day) {
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const clampedDay = Math.min(Math.max(1, day), maxDay);
  return `${year}-${String(month).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

/**
 * Format database billingMonth tokens ('2026-12', 'ADMISSION', 'ADVANCE_FEE')
 * into full readable display labels ('December 2026', 'Advance Fee') without altering DB keys.
 */
function formatBillingMonthLabel(rawMonth) {
  const raw = String(rawMonth || '').trim();
  if (!raw) return 'Advance Fee';
  const upper = raw.toUpperCase();
  if (
    upper === 'ADMISSION' ||
    upper === 'ADVANCE_FEE' ||
    upper === 'ADMISSION FEE' ||
    upper === 'ADVANCE FEE'
  ) {
    return 'Advance Fee';
  }
  const match = MONTH_REGEX.exec(raw);
  if (match) {
    const year = parseInt(match[1], 10);
    const monthIndex = parseInt(match[2], 10) - 1;
    if (monthIndex >= 0 && monthIndex <= 11) {
      return new Date(Date.UTC(year, monthIndex, 1)).toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC'
      });
    }
  }
  return raw;
}

/**
 * Resolve a student's applicable monthly rent directly from PostgreSQL (never hardcoded).
 */
async function resolveStudentApplicableRent(db, studentId) {
  const { rows } = await db.query(
    `SELECT s.id, s.monthlyRent, r.monthlyFee AS "roomMonthlyFee"
     FROM students s
     LEFT JOIN rooms r ON s.roomId = r.id
     WHERE s.id = $1
     LIMIT 1`,
    [studentId]
  );
  const row = rows[0];
  if (!row) return 0;
  const studentRent = parseFloat(row.monthlyRent ?? row.monthlyrent ?? 0);
  if (!Number.isNaN(studentRent) && studentRent > 0) return studentRent;
  const roomRent = parseFloat(row.roomMonthlyFee ?? row.roommonthlyfee ?? 0);
  if (!Number.isNaN(roomRent) && roomRent > 0) return roomRent;
  return 0;
}

/**
 * Generate a single Advance Fee invoice (= 1 full month's rent) per student if none exists yet.
 * Recognizes both legacy 'ADMISSION' and 'ADVANCE_FEE' rows to prevent duplicates and preserve history.
 */
async function ensureAdvanceFeeInvoice(db, studentId, explicitAmount = null) {
  const { rows: existing } = await db.query(
    `SELECT id, invoiceNumber, billingMonth, amountDue, amountPaid, status
     FROM payments
     WHERE studentId = $1 AND UPPER(COALESCE(billingMonth, '')) IN ('ADMISSION', 'ADVANCE_FEE')
     ORDER BY id ASC
     LIMIT 1`,
    [studentId]
  );

  if (existing.length > 0) {
    return { created: false, invoice: existing[0] };
  }

  let amount = explicitAmount !== null && explicitAmount !== undefined
    ? parseFloat(explicitAmount)
    : await resolveStudentApplicableRent(db, studentId);

  if (Number.isNaN(amount) || amount <= 0) {
    return { created: false, invoice: null, reason: 'NO_RENT_CONFIGURED' };
  }

  const randomSalt = Math.floor(1000 + Math.random() * 9000);
  const invoiceNumber = `INV-ADV-${String(studentId).padStart(4, '0')}-${randomSalt}`;
  const dueDateIst = getIstIsoDate();

  const { rows: inserted } = await db.query(
    `INSERT INTO payments (
       studentId, billingMonth, amountDue, amountPaid, lateFee, lateFeeApplied,
       status, dueDate, invoiceNumber, notes
     ) VALUES ($1, 'ADVANCE_FEE', $2, 0, 0, FALSE, 'pending', $3, $4, $5)
     RETURNING *`,
    [studentId, amount, dueDateIst, invoiceNumber, 'Initial Advance Fee (Equal to 1 Full Month Rent)']
  );

  return { created: true, invoice: inserted[0] };
}

module.exports = {
  formatBillingMonthLabel,
  resolveStudentApplicableRent,
  ensureAdvanceFeeInvoice,
  getIstIsoDate,
  formatIsoCalendarDate
};
