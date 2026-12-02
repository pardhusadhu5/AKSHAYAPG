require('dotenv').config();
process.env.VERCEL = '1';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = require('../server');
const { getDb } = require('../config/db');
const { JWT_SECRET } = require('../middleware/authMiddleware');
const { deleteFile } = require('../services/uploadService');

// Minimal valid 1x1 PNG buffer
const TINY_PNG_BUFFER = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

async function runQrPaymentE2E() {
  console.log('====================================================================');
  console.log('ADMIN-CONTROLLED QR PAYMENT & RECEIPT VERIFICATION E2E TEST SUITE');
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
    // 0. Backup existing hostelSettings QR keys so we leave live DB clean after test
    const qrKeys = ['paymentQrUrl', 'paymentQrUpiId', 'paymentQrMerchantName', 'paymentQrInstructions', 'paymentQrUpdatedAt'];
    const { rows: origSettings } = await db.query(
      'SELECT key, value FROM hostelSettings WHERE key = ANY($1)',
      [qrKeys]
    );
    origSettings.forEach(r => { savedQrSettings[r.key] = r.value; });

    // 1. Frontend static & syntax checks
    console.log('--- 1. Frontend UI & Syntax Verification ---');
    const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'admin', 'dashboard.html'), 'utf8');
    const studentHtml = fs.readFileSync(path.join(__dirname, '..', 'student', 'dashboard.html'), 'utf8');

    const checkInlineScripts = (name, html) => {
      const regex = /<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi;
      let m; let count = 0;
      while ((m = regex.exec(html)) !== null) {
        if (m[1].trim()) {
          new vm.Script(m[1], { filename: `${name}_script_${++count}` });
        }
      }
      return count;
    };

    check(checkInlineScripts('admin/dashboard.html', adminHtml) >= 1, 'admin/dashboard.html inline scripts compile cleanly');
    check(checkInlineScripts('student/dashboard.html', studentHtml) >= 1, 'student/dashboard.html inline scripts compile cleanly');
    check(adminHtml.includes('tabBtnQrVerification') && adminHtml.includes('financeQrVerificationSection'), 'Admin console contains QR Verification tab & section');
    check(adminHtml.includes('qrReceiptReviewModal') && adminHtml.includes('submitQrReviewAction'), 'Admin console contains Receipt Review modal & actions');
    check(studentHtml.includes('studentQrPaymentSection') && studentHtml.includes('studentQrSubmissionsTable'), 'Student portal contains QR display, upload form, & submission status table');

    // 2. Database schema verification
    console.log('\n--- 2. PostgreSQL Schema Verification ---');
    const { rows: tableRows } = await db.query(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('paymenttransactions', 'receipts', 'qr_payment_submissions', 'paymenthistory', 'payments')`
    );
    const tblSet = new Set(tableRows.map(r => r.tablename));
    check(tblSet.has('qr_payment_submissions'), 'Table qr_payment_submissions exists in PostgreSQL');
    check(tblSet.has('paymenttransactions'), 'Table paymentTransactions exists in PostgreSQL');
    check(tblSet.has('receipts'), 'Table receipts exists in PostgreSQL');

    // Setup test users & students
    const suffix = Date.now();
    const passHash = await bcrypt.hash('TestPass123!', 10);

    const { rows: [adminUser] } = await db.query(
      `INSERT INTO users (name, email, phone, password, role) VALUES ($1, $2, $3, $4, 'admin') RETURNING id, name, email, role`,
      [`QR Test Admin ${suffix}`, `qr_admin_${suffix}@test.local`, `99000${String(suffix).slice(-5)}`, passHash]
    );
    createdUserIds.push(adminUser.id);

    const { rows: [stuUserA] } = await db.query(
      `INSERT INTO users (name, email, phone, password, role) VALUES ($1, $2, $3, $4, 'student') RETURNING id, name, email, role`,
      [`QR Student A ${suffix}`, `qr_stua_${suffix}@test.local`, `98000${String(suffix).slice(-5)}`, passHash]
    );
    createdUserIds.push(stuUserA.id);

    const { rows: [stuUserB] } = await db.query(
      `INSERT INTO users (name, email, phone, password, role) VALUES ($1, $2, $3, $4, 'student') RETURNING id, name, email, role`,
      [`QR Student B ${suffix}`, `qr_stub_${suffix}@test.local`, `97000${String(suffix).slice(-5)}`, passHash]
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

    const { rows: [feeA] } = await db.query(
      `INSERT INTO payments (studentId, invoiceNumber, billingMonth, amountDue, amountPaid, dueDate, status)
       VALUES ($1, $2, '2026-12', 8500, 0, '2026-12-05', 'pending') RETURNING *`,
      [studentA.id, `INV-QR-${suffix}`]
    );
    createdFeeIds.push(feeA.id);

    const adminToken = jwt.sign({ id: adminUser.id, name: adminUser.name, email: adminUser.email, role: 'admin' }, JWT_SECRET, { expiresIn: '1h' });
    const stuAToken = jwt.sign({ id: stuUserA.id, name: stuUserA.name, email: stuUserA.email, role: 'student' }, JWT_SECRET, { expiresIn: '1h' });
    const stuBToken = jwt.sign({ id: stuUserB.id, name: stuUserB.name, email: stuUserB.email, role: 'student' }, JWT_SECRET, { expiresIn: '1h' });

    // 3. RBAC & Authentication checks
    console.log('\n--- 3. Auth & RBAC Security Checks ---');
    const unauthQr = await apiJson('/api/payments/qr');
    check(unauthQr.status === 401, 'Unauthenticated GET /api/payments/qr returns 401');

    const stuUploadQrForm = new FormData();
    stuUploadQrForm.append('qrImage', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'qr.png');
    const stuUploadQr = await apiJson('/api/payments/admin/qr', { method: 'POST', token: stuAToken, body: stuUploadQrForm });
    check(stuUploadQr.status === 403, 'Student cannot upload Admin QR code (403)');

    const stuDelQr = await apiJson('/api/payments/admin/qr', { method: 'DELETE', token: stuAToken });
    check(stuDelQr.status === 403, 'Student cannot delete Admin QR code (403)');

    const stuAdminQueue = await apiJson('/api/payments/admin/qr-submissions', { token: stuAToken });
    check(stuAdminQueue.status === 403, 'Student cannot access admin verification queue (403)');

    // 4. Admin QR Upload, Edit & Student Sync
    console.log('\n--- 4. Admin QR Upload, Edit & Live Student Sync ---');
    const badQrForm = new FormData();
    badQrForm.append('qrImage', new Blob([Buffer.from('%PDF-1.4\n')], { type: 'application/pdf' }), 'not-an-image.pdf');
    const badQrRes = await apiJson('/api/payments/admin/qr', { method: 'POST', token: adminToken, body: badQrForm });
    check(badQrRes.status === 400, 'Rejects non-image PDF when uploading Admin Payment QR (400)');

    const goodQrForm = new FormData();
    goodQrForm.append('qrImage', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'hostel-qr.png');
    goodQrForm.append('upiId', `akshayatest${suffix}@okaxis`);
    goodQrForm.append('merchantName', 'Akshaya Boys Hostel Test');
    goodQrForm.append('instructions', 'Pay rent via UPI and upload screenshot.');
    const uploadQrRes = await apiJson('/api/payments/admin/qr', { method: 'POST', token: adminToken, body: goodQrForm });
    check(uploadQrRes.status === 200 && uploadQrRes.json?.success === true && uploadQrRes.json?.qr?.hasQr === true, 'Admin uploads QR image + UPI metadata successfully (200)');
    uploadedUrlsToCleanup.push(uploadQrRes.json.qr.qrImageUrl);

    const stuFetchQrRes = await apiJson('/api/payments/student/fees', { token: stuAToken });
    check(
      stuFetchQrRes.status === 200 &&
      stuFetchQrRes.json?.activeQr?.hasQr === true &&
      stuFetchQrRes.json?.activeQr?.qrImageUrl === uploadQrRes.json.qr.qrImageUrl &&
      stuFetchQrRes.json?.activeQr?.upiId === `akshayatest${suffix}@okaxis`,
      'Student Portal /api/payments/student/fees reflects Admin QR URL & UPI ID automatically'
    );

    const editQrForm = new FormData();
    editQrForm.append('upiId', `akshayaupdated${suffix}@ybl`);
    editQrForm.append('merchantName', 'Akshaya Boys Hostel Updated');
    const editQrRes = await apiJson('/api/payments/admin/qr', { method: 'PUT', token: adminToken, body: editQrForm });
    check(
      editQrRes.status === 200 &&
      editQrRes.json?.qr?.upiId === `akshayaupdated${suffix}@ybl` &&
      editQrRes.json?.qr?.qrImageUrl === uploadQrRes.json.qr.qrImageUrl,
      'Admin edits QR metadata while preserving active QR image URL'
    );

    // 5. Student Receipt Upload Validation & Tamper Prevention
    console.log('\n--- 5. Student Receipt Upload, Validation & Tamper Checks ---');
    const noFileForm = new FormData();
    noFileForm.append('amount', '8500');
    const noFileRes = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: noFileForm });
    check(noFileRes.status === 400, 'Rejects submission without receipt file (400)');

    const badExtForm = new FormData();
    badExtForm.append('amount', '8500');
    badExtForm.append('receipt', new Blob([Buffer.from('hello')], { type: 'text/plain' }), 'malware.txt');
    const badExtRes = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: badExtForm });
    check(badExtRes.status === 400, 'Rejects disallowed receipt file extension (.txt -> 400)');

    const badAmtForm = new FormData();
    badAmtForm.append('amount', '-500');
    badAmtForm.append('receipt', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'rec.png');
    const badAmtRes = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: badAmtForm });
    check(badAmtRes.status === 400, 'Rejects non-positive payment amount (400)');

    // Cross-student invoice check: Student B cannot submit against Student A's feeId
    const crossFeeForm = new FormData();
    crossFeeForm.append('feeId', String(feeA.id));
    crossFeeForm.append('amount', '8500');
    crossFeeForm.append('receipt', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'rec.png');
    const crossFeeRes = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuBToken, body: crossFeeForm });
    check(crossFeeRes.status === 404, 'Blocks Student B from submitting receipt for Student A feeId (404)');

    // Tamper test: Student A tries sending studentId=studentB.id & status='APPROVED'
    const submitForm1 = new FormData();
    submitForm1.append('feeId', String(feeA.id));
    submitForm1.append('studentId', String(studentB.id));
    submitForm1.append('status', 'APPROVED');
    submitForm1.append('amount', '8500');
    submitForm1.append('paymentDate', '2026-12-01');
    submitForm1.append('referenceNumber', `UTR1001${suffix}`);
    submitForm1.append('notes', 'Paid via UPI QR');
    submitForm1.append('receipt', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'receipt-1.png');

    const submitRes1 = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: submitForm1 });
    check(submitRes1.status === 201 && submitRes1.json?.success === true, 'Student submits QR payment receipt cleanly (201)');
    const sub1 = submitRes1.json.submission;
    createdQrSubIds.push(sub1.id);
    uploadedUrlsToCleanup.push(sub1.receiptUrl);

    check(sub1.studentId === studentA.id, 'Backend ignores frontend studentId and uses authenticated Student A ID');
    check(sub1.status === 'UNDER_REVIEW' && sub1.statusLabel === 'Payment Completed – Under Admin Review', 'Backend ignores frontend status and enforces UNDER_REVIEW ("Payment Completed – Under Admin Review")');
    check(!sub1.officialReceiptNumber, 'No official receipt number issued prior to admin verification');

    // Student cannot self-approve
    const selfApproveRes = await apiJson(`/api/payments/admin/qr-submissions/${sub1.id}/review`, {
      method: 'POST',
      token: stuAToken,
      body: { action: 'APPROVE' }
    });
    check(selfApproveRes.status === 403, 'Student blocked from approving their own payment submission (403)');

    // Duplicate active submission blocked
    const dupForm = new FormData();
    dupForm.append('feeId', String(feeA.id));
    dupForm.append('amount', '8500');
    dupForm.append('receipt', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'dup.png');
    const dupRes = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: dupForm });
    check(dupRes.status === 409, 'Blocks duplicate active submission while invoice is already UNDER_REVIEW (409)');

    // Cross-student isolation in GET /api/payments/qr/my
    const stuBMySubs = await apiJson('/api/payments/qr/my', { token: stuBToken });
    check(stuBMySubs.status === 200 && !stuBMySubs.json.submissions.some(s => s.id === sub1.id), 'Student B cannot view Student A receipt submissions');

    // 6. Admin Review Flows: Request Re-upload -> Re-upload -> Reject -> Re-upload -> Approve & PDF
    console.log('\n--- 6. Admin Verification Workflow (Re-upload, Reject, Approve & Official PDF) ---');
    const adminListRes = await apiJson('/api/payments/admin/qr-submissions?status=UNDER_REVIEW', { token: adminToken });
    check(adminListRes.status === 200 && adminListRes.json.submissions.some(s => s.id === sub1.id), 'Admin verification queue returns Student A UNDER_REVIEW submission');

    const reupActionRes = await apiJson(`/api/payments/admin/qr-submissions/${sub1.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'REQUEST_REUPLOAD', remarks: 'UTR cropped, please upload full screenshot.' }
    });
    check(
      reupActionRes.status === 200 &&
      reupActionRes.json?.submission?.status === 'REUPLOAD_REQUIRED' &&
      reupActionRes.json?.submission?.statusLabel === 'Receipt Re-upload Required',
      'Admin marks submission as Receipt Re-upload Required (no receipt generated)'
    );

    // Student re-uploads after REUPLOAD_REQUIRED
    const submitForm2 = new FormData();
    submitForm2.append('feeId', String(feeA.id));
    submitForm2.append('amount', '8500');
    submitForm2.append('paymentDate', '2026-12-01');
    submitForm2.append('referenceNumber', `UTR1002${suffix}`);
    submitForm2.append('receipt', new Blob([TINY_PNG_BUFFER], { type: 'image/png' }), 'receipt-2.png');
    const submitRes2 = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: submitForm2 });
    check(submitRes2.status === 201 && submitRes2.json?.submission?.status === 'UNDER_REVIEW', 'Student can submit a new receipt after REUPLOAD_REQUIRED');
    const sub2 = submitRes2.json.submission;
    createdQrSubIds.push(sub2.id);
    uploadedUrlsToCleanup.push(sub2.receiptUrl);

    // Admin rejects sub2
    const rejectActionRes = await apiJson(`/api/payments/admin/qr-submissions/${sub2.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'REJECT', remarks: 'Invalid transaction screenshot.' }
    });
    check(
      rejectActionRes.status === 200 &&
      rejectActionRes.json?.submission?.status === 'REJECTED' &&
      rejectActionRes.json?.submission?.statusLabel === 'Payment Rejected',
      'Admin marks submission as Payment Rejected'
    );

    // Student re-uploads after REJECTED (PDF upload this time!)
    const submitForm3 = new FormData();
    submitForm3.append('feeId', String(feeA.id));
    submitForm3.append('amount', '8500');
    submitForm3.append('paymentDate', '2026-12-01');
    submitForm3.append('referenceNumber', `UTR1003${suffix}`);
    submitForm3.append('receipt', new Blob([Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF')], { type: 'application/pdf' }), 'receipt-3.pdf');
    const submitRes3 = await apiJson('/api/payments/qr/submit', { method: 'POST', token: stuAToken, body: submitForm3 });
    check(submitRes3.status === 201 && submitRes3.json?.submission?.status === 'UNDER_REVIEW', 'Student can submit a new PDF receipt after REJECTED');
    const sub3 = submitRes3.json.submission;
    createdQrSubIds.push(sub3.id);
    uploadedUrlsToCleanup.push(sub3.receiptUrl);

    // Admin approves sub3
    const approveRes = await apiJson(`/api/payments/admin/qr-submissions/${sub3.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'APPROVE', remarks: 'Verified in bank statement.' }
    });
    check(
      approveRes.status === 200 &&
      approveRes.json?.submission?.status === 'APPROVED' &&
      approveRes.json?.submission?.statusLabel === 'Payment Completed and Reviewed' &&
      Boolean(approveRes.json?.receiptNumber),
      'Admin approves receipt -> status "Payment Completed and Reviewed" & official receipt number generated'
    );

    const officialReceiptNo = approveRes.json.receiptNumber;

    // Verify ledger updated in PostgreSQL
    const { rows: [updatedFee] } = await db.query('SELECT * FROM payments WHERE id = $1', [feeA.id]);
    check(updatedFee.status === 'paid' && parseFloat(updatedFee.amountpaid ?? updatedFee.amountPaid) === 8500, 'Invoice in payments table marked paid with ₹8,500 after approval');

    // Protect verified record: re-reviewing APPROVED submission returns 409
    const doubleReviewRes = await apiJson(`/api/payments/admin/qr-submissions/${sub3.id}/review`, {
      method: 'POST',
      token: adminToken,
      body: { action: 'REJECT', remarks: 'Attempt tamper' }
    });
    check(doubleReviewRes.status === 409, 'Verified/Approved financial record cannot be modified or rejected afterward (409)');

    // Download official PDF receipt as Student A & Admin; block Student B
    const pdfStuARes = await apiBinary(`/api/payments/receipt/${encodeURIComponent(officialReceiptNo)}/pdf`, { token: stuAToken });
    check(
      pdfStuARes.status === 200 &&
      pdfStuARes.headers.get('content-type')?.includes('application/pdf') &&
      pdfStuARes.buffer.slice(0, 5).toString('utf8') === '%PDF-',
      `Student A downloads valid official PDF receipt (${officialReceiptNo})`
    );

    const pdfAdminRes = await apiBinary(`/api/payments/receipt/${encodeURIComponent(officialReceiptNo)}/pdf`, { token: adminToken });
    check(pdfAdminRes.status === 200 && pdfAdminRes.buffer.slice(0, 5).toString('utf8') === '%PDF-', 'Admin downloads official PDF receipt cleanly');

    const pdfStuBRes = await apiBinary(`/api/payments/receipt/${encodeURIComponent(officialReceiptNo)}/pdf`, { token: stuBToken });
    check(pdfStuBRes.status === 403, 'Student B is blocked from downloading Student A official PDF receipt (403)');

    // 7. Admin Delete QR Code
    console.log('\n--- 7. Admin QR Deletion & Cleanup Sync ---');
    const delQrRes = await apiJson('/api/payments/admin/qr', { method: 'DELETE', token: adminToken });
    check(delQrRes.status === 200 && delQrRes.json?.qr?.hasQr === false, 'Admin deletes active payment QR code (200)');

    const stuAfterDelRes = await apiJson('/api/payments/qr', { token: stuAToken });
    check(stuAfterDelRes.status === 200 && stuAfterDelRes.json?.qr?.hasQr === false, 'Student QR endpoint immediately reflects QR deletion');

    console.log(`\n====================================================================`);
    console.log(`ALL QR PAYMENT E2E CHECKS PASSED: ${passed}/${total}`);
    console.log(`====================================================================\n`);
  } finally {
    // Clean up uploaded test files
    for (const fileUrl of uploadedUrlsToCleanup) {
      if (fileUrl) await deleteFile(fileUrl).catch(() => {});
    }
    // Restore original hostelSettings QR values
    const qrKeys = ['paymentQrUrl', 'paymentQrUpiId', 'paymentQrMerchantName', 'paymentQrInstructions', 'paymentQrUpdatedAt'];
    for (const key of qrKeys) {
      if (Object.prototype.hasOwnProperty.call(savedQrSettings, key)) {
        await db.query(
          `INSERT INTO hostelSettings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [key, savedQrSettings[key]]
        ).catch(() => {});
      }
    }
    // Remove synthetic database rows
    if (createdFeeIds.length) {
      await db.query('DELETE FROM receipts WHERE feeId = ANY($1)', [createdFeeIds]).catch(() => {});
      await db.query('DELETE FROM paymentHistory WHERE paymentId = ANY($1)', [createdFeeIds]).catch(() => {});
    }
    if (createdQrSubIds.length) {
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
