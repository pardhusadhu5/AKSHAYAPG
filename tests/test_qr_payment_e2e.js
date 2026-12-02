require('dotenv').config();
process.env.VERCEL = '1';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = require('../server');
const { getDb } = require('../config/db');
const { JWT_SECRET } = require('../middleware/authMiddleware');
const { deleteFile } = require('../services/uploadService');
const { extractUtrCandidatesFromText } = require('../controllers/paymentController');

const TINY_PNG_BASE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

// Produces a distinct valid PNG buffer with unique trailer comment bytes so SHA-256 differs when desired
function makeDistinctPngBuffer(tag) {
  return Buffer.concat([TINY_PNG_BASE, Buffer.from(`<!--${tag}-->`)]);
}

async function runQrPaymentE2E() {
  console.log('====================================================================');
  console.log('COMPLETE QR PAYMENT, OCR UTR, FRAUD PREVENTION & PDF RECEIPT E2E');
  console.log('====================================================================\n');

  const db = await getDb();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let passed = 0;
  let total = 0;
  const createdUserIds = [];
  const createdStudentIds = [];
  const createdFeeIds = [];
  const createdQrSubIds = [];
  const uploadedUrlsToCleanup = [];
  const savedQrSettings = {};
  let previouslyActiveQrId = null;

  function check(cond, msg) {
    total++;
    if (!cond) {
      console.error(`FAIL: ${msg}`);
      throw new Error(msg);
    }
    passed++;
    console.log(`PASS: ${msg}`);
  }

  async function apiJson(urlPath, { method = 'GET', token = null, body = null } = {}) {
    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    let payload = body;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: payload });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, headers: res.headers, text, json };
  }

  async function apiBinary(urlPath, { token = null } = {}) {
    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${urlPath}`, { method: 'GET', headers });
    const ab = await res.arrayBuffer();
    return { status: res.status, headers: res.headers, buffer: Buffer.from(ab) };
  }

  try {
    // 0. Snapshot existing QR settings & active version
    const qrKeys = ['paymentQrUrl', 'paymentQrUpiId', 'paymentQrMerchantName', 'paymentQrInstructions', 'paymentQrUpdatedAt'];
    const { rows: origSettings } = await db.query(
      'SELECT key, value FROM hostelSettings WHERE key = ANY($1)',
      [qrKeys]
    );
    origSettings.forEach(r => { savedQrSettings[r.key] = r.value; });
    const { rows: [prevQr] } = await db.query('SELECT id FROM payment_qr_configs WHERE isActive = TRUE LIMIT 1');
    if (prevQr) previouslyActiveQrId = prevQr.id;

    // 1. Frontend & OCR Logic Verification
    console.log('--- 1. Frontend UI, Tesseract Integration & OCR Parser Tests ---');
    const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'admin', 'dashboard.html'), 'utf8');
    const studentHtml = fs.readFileSync(path.join(__dirname, '..', 'student', 'dashboard.html'), 'utf8');

    const checkInlineScripts = (name, html) => {
      const regex = /<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi;
      let m; let count = 0;
      while ((m = regex.exec(html)) !== null) {
        if (m[1].trim()) new vm.Script(m[1], { filename: `${name}_script_${++count}` });
      }
      return count;
    };

    check(checkInlineScripts('admin/dashboard.html', adminHtml) >= 1, 'admin/dashboard.html inline scripts compile cleanly');
    check(checkInlineScripts('student/dashboard.html', studentHtml) >= 1, 'student/dashboard.html inline scripts compile cleanly');
    check(studentHtml.includes('tesseract.min.js') && studentHtml.includes('parseUtrFromOcrText'), 'Student portal loads Tesseract.js and implements client-side OCR UTR extraction');
    check(adminHtml.includes('adminQrHistoryContainer') && adminHtml.includes('qrAdminBankVerifiedCheckbox'), 'Admin console includes QR version history & compulsory bank-verified confirmation');

    // Scenario 5: OCR detects clear labeled UTR & ignores amounts/phones/dates
    const ocrClear = extractUtrCandidatesFromText(`
      Paid to Akshaya Deluxe Boys Hostel
      Amount: ₹8,500.00
      Date: 02/12/2026
      Mobile: +91 9885297517
      UPI Transaction ID: 412398765432
      A/c: XXXX1234
    `);
    check(ocrClear.primary === '412398765432' && !ocrClear.candidates.includes('919885297517'), 'OCR parser extracts labeled 12-digit UPI Transaction ID & ignores ₹8,500/phone/date/A/c');

    // Scenario 6: OCR fails cleanly on blank/noisy receipt text
    const ocrEmpty = extractUtrCandidatesFromText('Paid Rs. 8500 on 02 Dec 2026 via UPI App');
    check(ocrEmpty.primary === null && ocrEmpty.candidates.length === 0, 'OCR parser returns null cleanly when no UTR present so student can enter manually');

    // Scenario 7: OCR detects multiple possible transaction IDs -> surfaces candidates for student selection
    const ocrMulti = extractUtrCandidatesFromText(`
      Google Pay
      Transaction ID: CICAgKD9876543
      UPI Ref No: 509812345678
    `);
    check(ocrMulti.hasAmbiguity === true && ocrMulti.candidates.length >= 2 && ocrMulti.candidates.includes('509812345678'), 'OCR parser surfaces multiple candidate Transaction IDs when ambiguous');

    // Scenario 8 support: O->0 / I->1 OCR error normalization candidate
    const ocrNoisy = extractUtrCandidatesFromText('UTR: 4123O876I432');
    check(ocrNoisy.candidates.includes('412308761432') && ocrNoisy.candidates.includes('4123O876I432'), 'OCR parser handles O->0 / I->1 confusion as selectable candidates without hiding raw text');

    // 2. Database Schema Verification
    console.log('\n--- 2. PostgreSQL Schema, Indexes & Constraints ---');
    const { rows: tableRows } = await db.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('payment_qr_configs', 'qr_payment_submissions', 'payment_verification_logs', 'receipts', 'paymenttransactions')`
    );
    const tblSet = new Set(tableRows.map(r => r.tablename));
    check(tblSet.has('payment_qr_configs') && tblSet.has('qr_payment_submissions') && tblSet.has('payment_verification_logs') && tblSet.has('receipts'), 'All required PostgreSQL payment QR, verification log, and receipt tables exist');

    const { rows: idxRows } = await db.query(
      `SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_qr_unique_active_utr', 'idx_receipts_unique_submission')`
    );
    check(idxRows.length === 2, 'Unique PostgreSQL partial indexes exist for active UTR & one-receipt-per-submission');

    // Setup test users, students, & two unpaid invoices for Student A + one for Student B
    const suffix = Date.now();
    const passHash = await bcrypt.hash('TestPass123!', 10);

    const { rows: [adminUser] } = await db.query(
      `INSERT INTO users (name, email, phone, password, role) VALUES ($1, $2, $3, $4, 'admin') RETURNING id, name, email, role`,
      [`QR Adv Admin ${suffix}`, `qr_admin_${suffix}@test.local`, `99100${String(suffix).slice(-5)}`, passHash]
    );
    createdUserIds.push(adminUser.id);

    const { rows: [stuUserA] } = await db.query(
      `INSERT INTO users (name, email, phone, password, role) VALUES ($1, $2, $3, $4, 'student') RETURNING id, name, email, role`,
      [`QR Student A ${suffix}`, `qr_stua_${suffix}@test.local`, `98100${String(suffix).slice(-5)}`, passHash]
    );
    createdUserIds.push(stuUserA.id);

    const { rows: [stuUserB] } = await db.query(
      `INSERT INTO users (name, email, phone, password, role) VALUES ($1, $2, $3, $4, 'student') RETURNING id, name, email, role`,
      [`QR Student B ${suffix}`, `qr_stub_${suffix}@test.local`, `97100${String(suffix).slice(-5)}`, passHash]
    );
    createdUserIds.push(stuUserB.id);

    const { rows: [studentA] } = await db.query(
      `INSERT INTO students (userId, studentCustomId, studentName, phone, parentName, parentPhone, aadhaarNumber, collegeName, course, year, joinDate, monthlyRent, depositAmount, status)
       VALUES ($1, $2, $3, '9000011111', 'Parent A', '9000011110', $4, 'Test College', 'B.Tech', '2nd Year', '2026-07-01', 8500, 3000, 'active') RETURNING *`,
      [stuUserA.id, `QRTEST-A-${String(suffix).slice(-4)}`, `QR Student A ${suffix}`, `9100${String(suffix).slice(-8)}`]
    );
    createdStudentIds.push(studentA.id);

    const { rows: [studentB] } = await db.query(
      `INSERT INTO students (userId, studentCustomId, studentName, phone, parentName, parentPhone, aadhaarNumber, collegeName, course, year, joinDate, monthlyRent, depositAmount, status)
       VALUES ($1, $2, $3, '9000022222', 'Parent B', '9000022220', $4, 'Test College', 'B.Tech', '2nd Year', '2026-07-01', 8500, 3000, 'active') RETURNING *`,
      [stuUserB.id, `QRTEST-B-${String(suffix).slice(-4)}`, `QR Student B ${suffix}`, `9200${String(suffix).slice(-8)}`]
    );
    createdStudentIds.push(studentB.id);

    const { rows: [feeA1] } = await db.query(
      `INSERT INTO payments (studentId, invoiceNumber, billingMonth, amountDue, amountPaid, dueDate, status)
       VALUES ($1, $2, '2026-11', 8500, 0, '2026-11-05', 'pending') RETURNING *`,
      [studentA.id, `INV-QRA1-${suffix}`]
    );
    createdFeeIds.push(feeA1.id);

    const { rows: [feeA2] } = await db.query(
      `INSERT INTO payments (studentId, invoiceNumber, billingMonth, amountDue, amountPaid, dueDate, status)
       VALUES ($1, $2, '2026-12', 8500, 0, '2026-12-05', 'pending') RETURNING *`,
      [studentA.id, `INV-QRA2-${suffix}`]
    );
    createdFeeIds.push(feeA2.id);

    const { rows: [feeB1] } = await db.query(
      `INSERT INTO payments (studentId, invoiceNumber, billingMonth, amountDue, amountPaid, dueDate, status)
       VALUES ($1, $2, '2026-12', 8500, 0, '2026-12-05', 'pending') RETURNING *`,
      [studentB.id, `INV-QRB1-${suffix}`]
    );
    createdFeeIds.push(feeB1.id);

    const adminToken = jwt.sign({ id: adminUser.id, name: adminUser.name, email: adminUser.email, role: 'admin' }, JWT_SECRET, { expiresIn: '1h' });
    const stuAToken = jwt.sign({ id: stuUserA.id, name: stuUserA.name, email: stuUserA.email, role: 'student' }, JWT_SECRET, { expiresIn: '1h' });
    const stuBToken = jwt.sign({ id: stuUserB.id, name: stuUserB.name, email: stuUserB.email, role: 'student' }, JWT_SECRET, { expiresIn: '1h' });

    // Scenario 18: Auth & Unauthorized Role Guards
    console.log('\n--- 3. Auth, RBAC & QR Versioning (Scenarios 1, 2, 3, 18) ---');
    check((await apiJson('/api/payments/qr')).status === 401, 'Scenario 18: Unauthenticated QR fetch returns 401');

    const stuQrTry = new FormData();
    stuQrTry.append('qrImage', new Blob([makeDistinctPngBuffer(`stu-${suffix}`)], { type: 'image/png' }), 'qr.png');
    check((await apiJson('/api/payments/admin/qr', { method: 'POST', token: stuAToken, body: stuQrTry })).status === 403, 'Scenario 18: Student blocked from uploading QR (403)');

    // Scenario 1: Admin uploads QR v1
    const qrForm1 = new FormData();
    qrForm1.append('qrImage', new Blob([makeDistinctPngBuffer(`qr1-${suffix}`)], { type: 'image/png' }), 'qr-v1.png');
    qrForm1.append('upiId', `akshaya.v1.${suffix}@okaxis`);
    qrForm1.append('merchantName', 'Akshaya Boys Hostel V1');
    const qrRes1 = await apiJson('/api/payments/admin/qr', { method: 'POST', token: adminToken, body: qrForm1 });
    check(qrRes1.status === 200 && qrRes1.json?.qr?.hasQr === true, 'Scenario 1: Admin uploads active QR code v1 successfully');
    uploadedUrlsToCleanup.push(qrRes1.json.qr.qrImageUrl);

    // Scenario 2: Admin changes QR code -> v2 active, v1 archived in history
    const qrForm2 = new FormData();
    qrForm2.append('qrImage', new Blob([makeDistinctPngBuffer(`qr2-${suffix}`)], { type: 'image/png' }), 'qr-v2.png');
    qrForm2.append('upiId', `akshaya.v2.${suffix}@ybl`);
    qrForm2.append('merchantName', 'Akshaya Boys Hostel V2');
    const qrRes2 = await apiJson('/api/payments/admin/qr', { method: 'POST', token: adminToken, body: qrForm2 });
    check(
      qrRes2.status === 200 &&
      qrRes2.json?.qr?.versionNumber > qrRes1.json.qr.versionNumber &&
      qrRes2.json?.qr?.qrImageUrl !== qrRes1.json.qr.qrImageUrl,
      'Scenario 2: Admin replaces QR code -> new version activated cleanly'
    );
    uploadedUrlsToCleanup.push(qrRes2.json.qr.qrImageUrl);

    const qrHistRes = await apiJson('/api/payments/admin/qr/history', { token: adminToken });
    const v1Archived = (qrHistRes.json?.history || []).find(h => h.id === qrRes1.json.qr.qrConfigId);
    check(Boolean(v1Archived) && v1Archived.isActive === false && Boolean(v1Archived.deactivatedAt), 'Scenario 2: Previous QR version archived with deactivatedAt timestamp for auditing');

    // Scenario 3: Student sees latest active QR
    const stuFeesRes = await apiJson('/api/payments/student/fees', { token: stuAToken });
    check(
      stuFeesRes.status === 200 &&
      stuFeesRes.json?.activeQr?.hasQr === true &&
      stuFeesRes.json?.activeQr?.qrImageUrl === qrRes2.json.qr.qrImageUrl &&
      stuFeesRes.json?.activeQr?.upiId === `akshaya.v2.${suffix}@ybl`,
      'Scenario 3: Student Portal displays latest active Admin QR automatically'
    );

    // Scenarios 4, 8, 9, 10, 11, 12: Fraud Prevention & Student Submissions
    console.log('\n--- 4. Fraud Prevention, OCR Confirmation & Student Upload (Scenarios 4, 8-12) ---');
    const pngImg1 = makeDistinctPngBuffer(`proof1-${suffix}`);
    const pngImg2 = makeDistinctPngBuffer(`proof2-${suffix}`);
    const pngImg3 = makeDistinctPngBuffer(`proof3-${suffix}`);
    const pngImg4 = makeDistinctPngBuffer(`proof4-${suffix}`);

    // Scenario 10: Student B tries using Student A's invoice feeA1.id
    const crossInvForm = new FormData();
    crossInvForm.append('feeId', String(feeA1.id));
    crossInvForm.append('amount', '8500');
    crossInvForm.append('referenceNumber', `UTR9999${suffix}`);
    crossInvForm.append('utrConfirmed', 'true');
    crossInvForm.append('receipt', new Blob([pngImg1], { type: 'image/png' }), 'cross.png');
    check((await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuBToken, body: crossInvForm })).status === 404, 'Scenario 10: Student B blocked from submitting against Student A invoice (404)');

    // Scenario 12a: Overpayment > remaining balance blocked (400)
    const overPayForm = new FormData();
    overPayForm.append('feeId', String(feeA1.id));
    overPayForm.append('amount', '15000');
    overPayForm.append('referenceNumber', `UTROVR${suffix}`);
    overPayForm.append('utrConfirmed', 'true');
    overPayForm.append('receipt', new Blob([pngImg1], { type: 'image/png' }), 'over.png');
    check((await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: overPayForm })).status === 400, 'Scenario 12a: Incorrect overpayment amount exceeds balance -> blocked (400)');

    // Scenario 12b: Underpayment (₹4,000 vs ₹8,500) flagged for admin verification (never auto-approved)
    const underPayForm = new FormData();
    underPayForm.append('feeId', String(feeA1.id));
    underPayForm.append('amount', '4000');
    underPayForm.append('paymentDate', '2026-12-01');
    underPayForm.append('ocrExtractedUtr', `4123O001${String(suffix).slice(-4)}`);
    underPayForm.append('referenceNumber', `41230001${String(suffix).slice(-4)}`); // Scenario 8: corrected from O->0
    underPayForm.append('utrConfirmed', 'true');
    underPayForm.append('receipt', new Blob([pngImg1], { type: 'image/png' }), 'underpay.png');
    const underRes = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: underPayForm });
    check(
      underRes.status === 201 &&
      underRes.json?.submission?.amountStatus === 'UNDERPAYMENT' &&
      underRes.json?.submission?.status === 'UNDER_REVIEW' &&
      underRes.json?.submission?.statusLabel === 'Receipt Submitted – Under Admin Review' &&
      underRes.json?.submission?.fraudFlags?.some(f => f.includes('UNDERPAYMENT')) &&
      underRes.json?.submission?.fraudFlags?.some(f => f.includes('UTR_MODIFIED_BY_STUDENT')),
      'Scenarios 8 & 12b: Corrected OCR UTR + Underpayment flagged for admin review without auto-approval'
    );
    const subUnder = underRes.json.submission;
    createdQrSubIds.push(subUnder.id);
    uploadedUrlsToCleanup.push(subUnder.receiptUrl);

    // Scenario 9: Duplicate UTR submission by Student B on their own invoice feeB1.id -> blocked 409!
    const dupUtrForm = new FormData();
    dupUtrForm.append('feeId', String(feeB1.id));
    dupUtrForm.append('amount', '8500');
    dupUtrForm.append('referenceNumber', `4123 0001 ${String(suffix).slice(-4)}`); // spaced format -> same normalizedUtr!
    dupUtrForm.append('utrConfirmed', 'true');
    dupUtrForm.append('receipt', new Blob([pngImg2], { type: 'image/png' }), 'dup-utr.png');
    check((await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuBToken, body: dupUtrForm })).status === 409, 'Scenario 9: Duplicate UTR blocked across students/invoices even with whitespace variation (409)');

    // Scenario 11: Reused screenshot file hash check by Student B using pngImg1 -> blocked 409!
    const reusedImgForm = new FormData();
    reusedImgForm.append('feeId', String(feeB1.id));
    reusedImgForm.append('amount', '8500');
    reusedImgForm.append('referenceNumber', `UNIQ99${String(suffix).slice(-6)}`);
    reusedImgForm.append('utrConfirmed', 'true');
    reusedImgForm.append('receipt', new Blob([pngImg1], { type: 'image/png' }), 'stolen-screenshot.png');
    check((await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuBToken, body: reusedImgForm })).status === 409, 'Scenario 11: Reused/duplicate screenshot file SHA-256 hash blocked (409)');

    // Scenario 4: Clear genuine full-amount screenshot upload on feeA2.id
    const genuineForm = new FormData();
    genuineForm.append('feeId', String(feeA2.id));
    genuineForm.append('amount', '8500');
    genuineForm.append('paymentDate', '2026-12-02');
    genuineForm.append('ocrExtractedUtr', `51234567${String(suffix).slice(-4)}`);
    genuineForm.append('ocrCandidates', JSON.stringify([`51234567${String(suffix).slice(-4)}`]));
    genuineForm.append('referenceNumber', `51234567${String(suffix).slice(-4)}`);
    genuineForm.append('utrConfirmed', 'true');
    genuineForm.append('notes', 'Full December rent via PhonePe');
    genuineForm.append('receipt', new Blob([pngImg3], { type: 'image/png' }), 'genuine-dec.png');
    const genRes = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: genuineForm });
    check(
      genRes.status === 201 &&
      genRes.json?.submission?.statusLabel === 'Receipt Submitted – Under Admin Review' &&
      !genRes.json?.submission?.officialReceiptNumber,
      'Scenario 4: Genuine student QR receipt submission stored securely with UNDER_REVIEW status'
    );
    const subGenuine = genRes.json.submission;
    createdQrSubIds.push(subGenuine.id);
    uploadedUrlsToCleanup.push(subGenuine.receiptUrl);

    // Scenarios 13, 14, 15, 16, 17, 19: Admin Review States, Bank Check, Official Receipt & Sync
    console.log('\n--- 5. Admin Verification, Bank Check, Official PDF & Status Sync (Scenarios 13-19) ---');

    // Scenario 15 & 14 on subUnder: Verification Required -> Request Re-upload -> Re-upload -> Reject
    const verReqRes = await apiJson(`/api/payments/admin/qr-submissions/${subUnder.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'VERIFICATION_REQUIRED', remarks: 'Need to cross-check partial credit.' }
    });
    check(verReqRes.status === 200 && verReqRes.json?.submission?.statusLabel === 'Verification Required', 'Admin marks submission as "Verification Required"');

    const reupRes = await apiJson(`/api/payments/admin/qr-submissions/${subUnder.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'REQUEST_REUPLOAD', remarks: 'Amount is partial, upload clear balance proof.' }
    });
    check(reupRes.status === 200 && reupRes.json?.submission?.statusLabel === 'Receipt Re-upload Required', 'Scenario 15: Admin marks submission as "Receipt Re-upload Required"');

    // Student submits replacement on feeA1 with manual UTR (Scenario 6 fallback)
    const manualReupForm = new FormData();
    manualReupForm.append('feeId', String(feeA1.id));
    manualReupForm.append('amount', '8500');
    manualReupForm.append('paymentDate', '2026-12-02');
    manualReupForm.append('referenceNumber', `MANUTR${String(suffix).slice(-6)}`);
    manualReupForm.append('utrConfirmed', 'true');
    manualReupForm.append('receipt', new Blob([pngImg4], { type: 'image/png' }), 'reup-fake.png');
    const manRes = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: manualReupForm });
    check(manRes.status === 201, 'Scenario 6 & 15: Student enters UTR manually when OCR not used & re-uploads after REUPLOAD_REQUIRED');
    const subManual = manRes.json.submission;
    createdQrSubIds.push(subManual.id);
    uploadedUrlsToCleanup.push(subManual.receiptUrl);

    const rejRes = await apiJson(`/api/payments/admin/qr-submissions/${subManual.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'REJECT', remarks: 'UTR not credited in bank statement.' }
    });
    check(rejRes.status === 200 && rejRes.json?.submission?.statusLabel === 'Payment Rejected', 'Scenario 14: Admin rejects unverified submission ("Payment Rejected"); feeA1 stays unpaid');

    // Scenario 13: Compulsory bankVerified check before approval
    const missingBankCheck = await apiJson(`/api/payments/admin/qr-submissions/${subGenuine.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'APPROVE', remarks: 'Trying without bank check' }
    });
    check(missingBankCheck.status === 400, 'Scenario 13: Backend rejects APPROVE when compulsory bank/UPI check confirmation is missing (400)');

    const approveRes = await apiJson(`/api/payments/admin/qr-submissions/${subGenuine.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'APPROVE', bankVerified: true, remarks: 'Verified UTR in HDFC current account statement.' }
    });
    check(
      approveRes.status === 200 &&
      approveRes.json?.submission?.status === 'APPROVED' &&
      approveRes.json?.submission?.statusLabel === 'Payment Verified – Receipt Generated' &&
      approveRes.json?.submission?.bankVerified === true &&
      Boolean(approveRes.json?.receiptNumber),
      'Scenario 13 & 16: Admin approves with bankVerified -> "Payment Verified – Receipt Generated" & single official receipt created'
    );
    const officialReceiptNo = approveRes.json.receiptNumber;

    // Verify duplicate approval prevented (Scenario 16)
    check(
      (await apiJson(`/api/payments/admin/qr-submissions/${subGenuine.id}/review`, {
        method: 'POST', token: adminToken, body: { action: 'APPROVE', bankVerified: true }
      })).status === 409,
      'Scenario 16: Duplicate approval / duplicate receipt generation prevented (409)'
    );

    // Scenario 19: Synchronized across Admin & Student Portal + audit trail saved
    const stuFeesAfter = await apiJson('/api/payments/student/fees', { token: stuAToken });
    const fee2InHist = (stuFeesAfter.json?.history || []).find(h => Number(h.id) === Number(feeA2.id));
    check(
      fee2InHist &&
      fee2InHist.status === 'paid' &&
      fee2InHist.receiptNumber === officialReceiptNo &&
      fee2InHist.latestQrSubmission?.statusLabel === 'Payment Verified – Receipt Generated',
      'Scenario 19: Student Portal reflects verified status & official receipt immediately'
    );

    const { rows: [recCountRow] } = await db.query('SELECT COUNT(*) AS cnt FROM receipts WHERE submissionId = $1', [subGenuine.id]);
    const { rows: logRows } = await db.query('SELECT * FROM payment_verification_logs WHERE submissionId = $1 ORDER BY id ASC', [subGenuine.id]);
    check(parseInt(recCountRow.cnt, 10) === 1 && logRows.length >= 2, 'Exactly 1 official receipt row & full verification audit log recorded in PostgreSQL');

    // Scenario 17: Official PDF download & cross-student access block
    const pdfStuA = await apiBinary(`/api/payments/receipt/${encodeURIComponent(officialReceiptNo)}/pdf`, { token: stuAToken });
    check(pdfStuA.status === 200 && pdfStuA.buffer.slice(0, 5).toString('utf8') === '%PDF-', `Scenario 17: Student A downloads valid PDF receipt (${officialReceiptNo})`);
    const pdfAdmin = await apiBinary(`/api/payments/receipt/${encodeURIComponent(officialReceiptNo)}/pdf`, { token: adminToken });
    check(pdfAdmin.status === 200 && pdfAdmin.buffer.slice(0, 5).toString('utf8') === '%PDF-', 'Scenario 17: Admin downloads official PDF receipt cleanly');
    const pdfStuB = await apiBinary(`/api/payments/receipt/${encodeURIComponent(officialReceiptNo)}/pdf`, { token: stuBToken });
    check(pdfStuB.status === 403, 'Scenario 17: Student B blocked from downloading Student A PDF receipt (403)');

    // Toggle/Deactivate QR test cleanup
    const delQr = await apiJson(`/api/payments/admin/qr/${qrRes2.json.qr.qrConfigId}`, { method: 'DELETE', token: adminToken });
    check(delQr.status === 200, 'Admin cleanly deactivates/removes synthetic QR version');

    console.log(`\n====================================================================`);
    console.log(`ALL COMPLETE QR + OCR + FRAUD E2E CHECKS PASSED: ${passed}/${total}`);
    console.log(`====================================================================\n`);
  } finally {
    // Cleanup files & synthetic DB rows
    for (const fileUrl of uploadedUrlsToCleanup) {
      if (fileUrl) await deleteFile(fileUrl).catch(() => {});
    }
    if (createdUserIds.length) {
      await db.query('UPDATE payment_qr_configs SET isActive = FALSE WHERE createdBy = ANY($1)', [createdUserIds]).catch(() => {});
      await db.query('DELETE FROM qr_payment_submissions WHERE id = ANY($1)', [createdQrSubIds]).catch(() => {});
      await db.query('DELETE FROM payment_qr_configs WHERE createdBy = ANY($1)', [createdUserIds]).catch(() => {});
    }
    if (previouslyActiveQrId) {
      await db.query('UPDATE payment_qr_configs SET isActive = TRUE, deactivatedAt = NULL WHERE id = $1', [previouslyActiveQrId]).catch(() => {});
    }
    const qrKeys = ['paymentQrUrl', 'paymentQrUpiId', 'paymentQrMerchantName', 'paymentQrInstructions', 'paymentQrUpdatedAt'];
    for (const key of qrKeys) {
      if (Object.prototype.hasOwnProperty.call(savedQrSettings, key)) {
        await db.query(
          `INSERT INTO hostelSettings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [key, savedQrSettings[key]]
        ).catch(() => {});
      }
    }
    if (createdFeeIds.length) {
      await db.query('DELETE FROM receipts WHERE feeId = ANY($1)', [createdFeeIds]).catch(() => {});
      await db.query('DELETE FROM paymentHistory WHERE paymentId = ANY($1)', [createdFeeIds]).catch(() => {});
    }
    if (createdQrSubIds.length) {
      await db.query('DELETE FROM payment_verification_logs WHERE submissionId = ANY($1)', [createdQrSubIds]).catch(() => {});
      await db.query('DELETE FROM qr_payment_submissions WHERE id = ANY($1)', [createdQrSubIds]).catch(() => {});
    }
    if (createdFeeIds.length) {
      await db.query('DELETE FROM payments WHERE id = ANY($1)', [createdFeeIds]).catch(() => {});
    }
    if (createdStudentIds.length) {
      await db.query('DELETE FROM notifications WHERE studentId = ANY($1)', [createdStudentIds]).catch(() => {});
      await db.query('DELETE FROM students WHERE id = ANY($1)', [createdStudentIds]).catch(() => {});
    }
    if (createdUserIds.length) {
      await db.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]).catch(() => {});
    }
    server.close();
  }
}

runQrPaymentE2E()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('QR PAYMENT E2E TEST FAILED:', err);
    process.exit(1);
  });
