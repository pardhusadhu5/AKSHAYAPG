const crypto = require('crypto');
const Razorpay = require('razorpay');
const { getDb } = require('../config/db');
const { generateReceiptPDF } = require('../services/pdfService');
const { sendPaymentReceiptEmail } = require('../services/emailService');
const { createNotification } = require('../services/notificationService');
const { syncReqFilesToCloudinary, deleteFile } = require('../services/uploadService');
const { broadcastAdminEvent } = require('../services/realtimeService');
const { formatBillingMonthLabel, ensureAdvanceFeeInvoice, getIstIsoDate, formatIsoCalendarDate } = require('../services/rentBillingHelper');
const fs = require('fs');
const path = require('path');

// Initialize Razorpay SDK instance safely
function getRazorpayInstance() {
  const keyId = process.env.RAZORPAY_KEY_ID || process.env.PAYMENT_KEY_ID || 'rzp_test_sample_key_id';
  const keySecret = process.env.RAZORPAY_KEY_SECRET || process.env.PAYMENT_KEY_SECRET || 'sample_secret_key';
  return {
    instance: new Razorpay({ key_id: keyId, key_secret: keySecret }),
    keyId,
    keySecret
  };
}

/**
 * 1. CREATE PAYMENT ORDER (Student)
 * Endpoint: POST /api/payments/create-order
 */
async function createOrder(req, res) {
  try {
    const { feeId } = req.body;
    if (!feeId) {
      return res.status(400).json({ success: false, message: 'Fee ID is required.' });
    }

    const { keyId, keySecret } = getRazorpayInstance();
    if (!keyId || !keySecret || keyId.includes('sample_key_id') || keyId.startsWith('rzp_test_sample')) {
      return res.status(500).json({
        success: false,
        message: 'Razorpay is not configured on the backend. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in the server environment.'
      });
    }

    const db = await getDb();

    const student = (await (async () => { let args = [
      `SELECT s.*, u.email FROM students s JOIN users u ON s.userId = u.id WHERE s.userId = $1`,
      [req.user.id]
    ]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());

    if (!student) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }

    const fee = (await (async () => { let args = [
      'SELECT * FROM payments WHERE id = $1 AND studentId = $2',
      [feeId, student.id]
    ]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());

    if (!fee) {
      return res.status(404).json({ success: false, message: 'Hostel fee invoice not found.' });
    }

    const feeRawDue = parseFloat(fee.amountDue ?? fee.amountdue ?? 0);
    const feeLate = parseFloat(fee.lateFee ?? fee.latefee ?? 0);
    const feePaid = parseFloat(fee.amountPaid ?? fee.amountpaid ?? 0);
    const amountDue = Math.max(0, (feeRawDue + feeLate) - feePaid);
    if (amountDue <= 0 || fee.status === 'paid') {
      return res.status(400).json({ success: false, message: 'This hostel fee has already been fully paid.' });
    }

    const amountInPaisa = Math.round(amountDue * 100);
    const { instance } = getRazorpayInstance();

    const orderOptions = {
      amount: amountInPaisa,
      currency: 'INR',
      receipt: `fee_${fee.id}_${Date.now()}`,
      notes: {
        studentId: student.id,
        feeId: fee.id,
        billingMonth: fee.billingMonth,
        studentName: student.studentName
      }
    };

    const order = await instance.orders.create(orderOptions);
    const orderId = order.id;

    (await (async () => {
         let args = [
      `INSERT INTO paymentTransactions (studentId, feeId, gatewayOrderId, amount, currency, status) 
       VALUES ($1, $2, $3, $4, 'INR', 'CREATED')`,
      [student.id, fee.id, orderId, amountDue]
    ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

    (await (async () => {
         let args = [
      `UPDATE payments SET status = 'pending', updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
      [fee.id]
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
      orderId,
      keyId,
      amount: amountInPaisa,
      amountRupees: amountDue,
      currency: 'INR',
      feeId: fee.id,
      billingMonth: fee.billingMonth,
      studentName: student.studentName,
      email: student.email,
      phone: student.phone
    });
  } catch (err) {
    console.error('Create Payment Order Error:', err);
    res.status(500).json({ success: false, message: `Failed to create payment order: ${err.message}` });
  }
}

/**
 * 2. VERIFY PAYMENT (Student)
 * Endpoint: POST /api/payments/verify
 */
async function verifyPayment(req, res) {
  try {
    const { feeId, razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!feeId || !razorpay_order_id || !razorpay_payment_id) {
      return res.status(400).json({ success: false, message: 'Missing required payment verification parameters.' });
    }

    const db = await getDb();

    // 1. Authenticate student
    const student = (await (async () => { let args = [
      `SELECT s.*, u.email, r.roomNumber, r.floor, b.bedNumber 
       FROM students s 
       JOIN users u ON s.userId = u.id 
       LEFT JOIN rooms r ON s.roomId = r.id
       LEFT JOIN beds b ON s.bedId = b.id
       WHERE s.userId = $1`,
      [req.user.id]
    ]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());

    if (!student) {
      return res.status(404).json({ success: false, message: 'Student profile not found.' });
    }

    // 2. Fetch transaction record
    const tx = (await (async () => { let args = [
      'SELECT * FROM paymentTransactions WHERE gatewayOrderId = $1 AND feeId = $2',
      [razorpay_order_id, feeId]
    ]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());

    if (!tx) {
      return res.status(404).json({ success: false, message: 'Matching payment order transaction not found.' });
    }

    // Prevent duplicate verification
    if (tx.status === 'SUCCESS') {
      const existingReceipt = (await (async () => { let args = ['SELECT receiptNumber FROM receipts WHERE transactionId = $1', [tx.id]]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());
      return res.status(200).json({
        success: true,
        message: 'Payment already verified.',
        receiptNumber: existingReceipt ? existingReceipt.receiptNumber : null,
        transactionId: tx.gatewayPaymentId
      });
    }

    const { keySecret } = getRazorpayInstance();
    if (!keySecret || keySecret.includes('sample_secret_key')) {
      return res.status(500).json({ success: false, message: 'Razorpay secret is not configured on the backend.' });
    }

    const hmac = crypto.createHmac('sha256', keySecret);
    hmac.update(razorpay_order_id + '|' + razorpay_payment_id);
    const generatedSignature = hmac.digest('hex');

    if (generatedSignature !== razorpay_signature) {
      (await (async () => {
         let args = [
        `UPDATE paymentTransactions SET status = 'FAILED', updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
        [tx.id]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());
      return res.status(400).json({ success: false, message: 'Invalid payment signature. Verification failed.' });
    }

    // 4. Begin SQL Transaction for verified payment ledger update
    const fee = (await (async () => { let args = ['SELECT * FROM payments WHERE id = $1', [feeId]]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());
    const receiptNumber = `HFR-${new Date().getFullYear()}-${String(fee.id).padStart(6, '0')}`;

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
      // Update PaymentTransaction
      (await (async () => {
         let args = [
        `UPDATE paymentTransactions 
         SET gatewayPaymentId = $1, gatewaySignature = $2, status = 'SUCCESS', paidAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP 
         WHERE id = $3`,
        [razorpay_payment_id, razorpay_signature || 'sandbox_sig', tx.id]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

      // Update Payments Fee Invoice
      (await (async () => {
         let args = [
        `UPDATE payments 
         SET amountPaid = amountDue, status = 'paid', paidAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP 
         WHERE id = $1`,
        [feeId]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

      // Update Student payment status flag
      (await (async () => {
         let args = [
        `UPDATE students SET paymentStatus = 'paid', updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
        [student.id]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

      // Record in PaymentHistory table
      (await (async () => {
         let args = [
        `INSERT INTO paymentHistory (paymentId, amount, paymentMode, referenceNumber, notes) 
         VALUES ($1, $2, 'online', $3, 'Verified Online Razorpay Payment')`,
        [feeId, tx.amount, razorpay_payment_id]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

      // Create Receipt Record
      const receiptInsert = (await (async () => {
         let args = [
        `INSERT INTO receipts (transactionId, receiptNumber, studentId, feeId, amount) 
         VALUES ($1, $2, $3, $4, $5)`,
        [tx.id, receiptNumber, student.id, feeId, tx.amount]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

      // Create Notification
      (await (async () => {
         let args = [
        `INSERT INTO notifications (type, message) VALUES ($1, $2)`,
        ['payment_received', `Online fee payment of ₹${tx.amount} received from ${student.studentName} (${fee.billingMonth}).`]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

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

      // 5. Generate PDF & Send Email asynchronously
      const receiptData = {
        receiptNumber,
        date: new Date().toISOString().split('T')[0],
        status: 'PAID',
        studentId: student.id,
        studentName: student.studentName,
        phone: student.phone,
        roomNumber: student.roomNumber,
        bedNumber: student.bedNumber,
        floor: student.floor,
        collegeName: student.collegeName,
        billingMonth: fee.billingMonth,
        amountDue: fee.amountDue,
        amountPaid: tx.amount,
        paymentMethod: 'Online (Razorpay UPI / Banking)',
        gatewayOrderId: razorpay_order_id,
        gatewayPaymentId: razorpay_payment_id
      };

      generateReceiptPDF(receiptData)
        .then(pdfBuffer => {
          sendPaymentReceiptEmail({
            to: student.email,
            studentName: student.studentName,
            billingMonth: fee.billingMonth,
            amount: tx.amount,
            receiptNumber,
            gatewayPaymentId: razorpay_payment_id,
            pdfBuffer
          }).catch(err => console.error('[VerifyPayment] Email trigger error:', err));
        })
        .catch(pdfErr => console.error('[VerifyPayment] PDF generation error:', pdfErr));

      res.status(200).json({
        success: true,
        message: 'Payment verified and fee marked as PAID successfully.',
        receiptNumber,
        transactionId: razorpay_payment_id,
        orderId: razorpay_order_id,
        billingMonth: fee.billingMonth,
        amountPaid: tx.amount
      });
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
    console.error('Verify Payment Error:', err);
    res.status(500).json({ success: false, message: `Failed to verify payment: ${err.message}` });
  }
}

/**
 * 3. WEBHOOK ENDPOINT (Public Gateway Hook)
 * Endpoint: POST /api/payments/webhook
 */
async function handleWebhook(req, res) {
  try {
    const signature = req.headers['x-razorpay-signature'];
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.PAYMENT_WEBHOOK_SECRET;

    if (webhookSecret && signature) {
      const shasum = crypto.createHmac('sha256', webhookSecret);
      shasum.update(JSON.stringify(req.body));
      const digest = shasum.digest('hex');

      if (digest !== signature) {
        return res.status(400).json({ status: 'invalid_signature' });
      }
    }

    const event = req.body.event;
    const payload = req.body.payload;

    if (event === 'payment.captured' && payload && payload.payment) {
      const entity = payload.payment.entity;
      const orderId = entity.order_id;
      const paymentId = entity.id;

      const db = await getDb();
      const tx = (await (async () => { let args = ['SELECT * FROM paymentTransactions WHERE gatewayOrderId = $1', [orderId]]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());

      if (tx && tx.status !== 'SUCCESS') {
        const fee = (await (async () => { let args = ['SELECT * FROM payments WHERE id = $1', [tx.feeId]]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());
        const student = (await (async () => { let args = ['SELECT * FROM students WHERE id = $1', [tx.studentId]]; const { rows } = await db.query(args[0], args.slice(1).length ? args.slice(1)[0] : []); return rows[0]; })());
        const receiptNumber = `HFR-${new Date().getFullYear()}-${String(fee.id).padStart(6, '0')}`;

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
          (await (async () => {
         let args = [
            `UPDATE paymentTransactions 
             SET gatewayPaymentId = $1, status = 'SUCCESS', paidAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP 
             WHERE id = $2`,
            [paymentId, tx.id]
          ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

          (await (async () => {
         let args = [
            `UPDATE payments 
             SET amountPaid = amountDue, status = 'paid', paidAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP 
             WHERE id = $1`,
            [tx.feeId]
          ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

          (await (async () => {
         let args = [
            `UPDATE students SET paymentStatus = 'paid', updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
            [tx.studentId]
          ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

          (await (async () => {
         let args = [
            `INSERT INTO paymentHistory (paymentId, amount, paymentMode, referenceNumber, notes) 
             VALUES ($1, $2, 'online', $3, 'Razorpay Webhook Captured Payment')`,
            [tx.feeId, tx.amount, paymentId]
          ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

          (await (async () => {
         let args = [
            `INSERT OR IGNORE INTO receipts (transactionId, receiptNumber, studentId, feeId, amount) 
             VALUES ($1, $2, $3, $4, $5)`,
            [tx.id, receiptNumber, tx.studentId, tx.feeId, tx.amount]
          ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());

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
          console.log(`[Webhook] Processed payment.captured for order ${orderId}`);
        } catch (e) {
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
          console.error('[Webhook] DB Error:', e);
        }
      }
    } else if (event === 'payment.failed' && payload && payload.payment) {
      const orderId = payload.payment.entity.order_id;
      const db = await getDb();
      (await (async () => {
         let args = [
        `UPDATE paymentTransactions SET status = 'FAILED', updatedAt = CURRENT_TIMESTAMP WHERE gatewayOrderId = $1`,
        [orderId]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());
      console.log(`[Webhook] Processed payment.failed for order ${orderId}`);
    } else if (event === 'refund.processed' && payload && payload.refund) {
      const paymentId = payload.refund.entity.payment_id;
      const db = await getDb();
      (await (async () => {
         let args = [
        `UPDATE paymentTransactions SET status = 'REFUNDED', updatedAt = CURRENT_TIMESTAMP WHERE gatewayPaymentId = $1`,
        [paymentId]
      ];
         let sql = args[0];
         let params = args.slice(1).length ? args.slice(1)[0] : [];
         if (sql.trim().toUpperCase().startsWith('INSERT') && !sql.toUpperCase().includes('RETURNING')) {
            sql += ' RETURNING id';
         }
         const { rows, rowCount } = await db.query(sql, params);
         return { lastID: rows.length > 0 ? rows[0].id : null, changes: rowCount };
      })());
      console.log(`[Webhook] Processed refund.processed for payment ${paymentId}`);
    }

    res.status(200).json({ status: 'ok' });
  } catch (err) {
    console.error('Webhook Error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
}

/**
 * 4. DOWNLOAD PDF RECEIPT (Student / Admin)
 * Endpoint: GET /api/payments/receipt/:receiptNumber/pdf
 */
async function downloadReceiptPdf(req, res) {
  try {
    const { receiptNumber } = req.params;
    const db = await getDb();

    const isNumericId = /^\d+$/.test(String(receiptNumber || '').trim());
    const whereClause = isNumericId
      ? 'WHERE r.receiptNumber = $1 OR r.id = $2'
      : 'WHERE r.receiptNumber = $1';
    const params = isNumericId
      ? [receiptNumber, parseInt(receiptNumber, 10)]
      : [receiptNumber];

    const { rows } = await db.query(
      `SELECT r.*, p.invoiceNumber, p.billingMonth, p.amountDue, p.status AS "paymentStatus", p.paidAt,
              pt.gatewayOrderId, pt.gatewayPaymentId, pt.paymentMethod,
              qs.referenceNumber AS "qrReferenceNumber", qs.status AS "qrSubmissionStatus",
              qs.reviewedBy AS "qrReviewedBy", qs.reviewedAt AS "qrReviewedAt", qs.paymentDate AS "qrPaymentDate",
              s.studentName, s.studentCustomId, s.phone, s.userId,
              rm.roomNumber, rm.floor, b.bedNumber, s.collegeName
       FROM receipts r
       JOIN payments p ON r.feeId = p.id
       LEFT JOIN paymentTransactions pt ON r.transactionId = pt.id
       LEFT JOIN qr_payment_submissions qs ON r.submissionId = qs.id
       JOIN students s ON r.studentId = s.id
       LEFT JOIN rooms rm ON s.roomId = rm.id
       LEFT JOIN beds b ON s.bedId = b.id
       ${whereClause}
       LIMIT 1`,
      params
    );
    const receipt = rows[0];

    if (!receipt) {
      return res.status(404).json({ success: false, message: 'Receipt record not found.' });
    }

    const receiptStudentId = receipt.studentId ?? receipt.studentid;
    const receiptNo = receipt.receiptNumber || receipt.receiptnumber;
    const paymentStatus = (receipt.paymentStatus || receipt.paymentstatus || '').toLowerCase();
    const qrSubStatus = receipt.qrSubmissionStatus || receipt.qrsubmissionstatus;

    if (qrSubStatus && qrSubStatus !== 'APPROVED') {
      return res.status(403).json({
        success: false,
        message: 'Official receipt cannot be downloaded before admin payment verification.'
      });
    }
    if (paymentStatus && paymentStatus !== 'paid' && paymentStatus !== 'partial') {
      return res.status(403).json({
        success: false,
        message: 'Official receipt is only available for verified paid or partially paid invoices.'
      });
    }

    // Security check for student role
    if (req.user.role === 'student') {
      const { rows: sRows } = await db.query('SELECT id FROM students WHERE userId = $1', [req.user.id]);
      const student = sRows[0];
      if (!student || Number(student.id) !== Number(receiptStudentId)) {
        return res.status(403).json({ success: false, message: 'Access denied to another student receipt.' });
      }
    }

    const rawGenDate = receipt.generatedAt || receipt.generatedat;
    let formattedDate = new Date().toISOString().split('T')[0];
    if (rawGenDate) {
      try {
        formattedDate = rawGenDate instanceof Date
          ? rawGenDate.toISOString().split('T')[0]
          : String(rawGenDate).split('T')[0].split(' ')[0];
      } catch (_) {}
    }

    const isQrSubmission = Boolean(receipt.submissionId || receipt.submissionid);
    const rawQrPayDate = receipt.qrPaymentDate || receipt.qrpaymentdate || receipt.paidAt || receipt.paidat;
    let formattedPayDate = formattedDate;
    if (rawQrPayDate) {
      try {
        formattedPayDate = rawQrPayDate instanceof Date
          ? rawQrPayDate.toISOString().split('T')[0]
          : String(rawQrPayDate).split('T')[0].split(' ')[0];
      } catch (_) {}
    }
    const rawRevAt = receipt.qrReviewedAt || receipt.qrreviewedat;
    let formattedRevAt = null;
    if (rawRevAt) {
      try {
        formattedRevAt = new Date(rawRevAt).toLocaleString('en-IN');
      } catch (_) {}
    }

    const pdfData = {
      receiptNumber: receiptNo,
      invoiceNumber: receipt.invoiceNumber || receipt.invoicenumber || `INV-${String(receipt.feeId ?? receipt.feeid).padStart(5, '0')}`,
      date: formattedDate,
      paymentDate: formattedPayDate,
      status: paymentStatus === 'partial' ? 'PARTIALLY PAID' : 'PAID',
      studentId: receipt.studentCustomId || receipt.studentcustomid || receiptStudentId,
      studentName: receipt.studentName || receipt.studentname,
      phone: receipt.phone,
      roomNumber: receipt.roomNumber || receipt.roomnumber || 'Unassigned',
      bedNumber: receipt.bedNumber || receipt.bednumber || 'Unassigned',
      floor: receipt.floor || 'Ground Floor',
      collegeName: receipt.collegeName || receipt.collegename,
      billingMonth: formatBillingMonthLabel(receipt.billingMonth || receipt.billingmonth),
      amountDue: receipt.amountDue ?? receipt.amountdue,
      amountPaid: receipt.amount ?? receipt.amountPaid ?? receipt.amountpaid,
      paymentMethod: isQrSubmission ? 'QR / UPI (Admin Verified)' : (receipt.paymentMethod || receipt.paymentmethod || 'Online (Razorpay)'),
      gatewayOrderId: receipt.gatewayOrderId || receipt.gatewayorderid,
      gatewayPaymentId: receipt.gatewayPaymentId || receipt.gatewaypaymentid,
      referenceNumber: receipt.qrReferenceNumber || receipt.qrreferencenumber,
      reviewedBy: receipt.qrReviewedBy || receipt.qrreviewedby,
      reviewedAt: formattedRevAt
    };

    const pdfBuffer = await generateReceiptPDF(pdfData);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Receipt-${receiptNo}.pdf"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Download Receipt PDF Error:', err);
    res.status(500).json({ success: false, message: `Failed to generate PDF: ${err.message}` });
  }
}

/**
 * 5. GET STUDENT FEES (Student Portal Dashboard)
 * Endpoint: GET /api/payments/student/fees
 */
async function checkAndApplyOverdueLateFees(db) {
  try {
    // 1. Fetch billing settings
    const { rows: settingsRows } = await db.query(
      `SELECT key, value FROM hostelSettings WHERE key IN ('lateFeeType', 'lateFeeAmount', 'gracePeriodDays')`
    );
    const settings = {};
    settingsRows.forEach(r => { settings[r.key] = r.value; });

    const lateFeeType = settings.lateFeeType || 'FIXED';
    const lateFeeAmount = parseFloat(settings.lateFeeAmount || 200);
    const graceDays = parseInt(settings.gracePeriodDays || 3, 10);

    // 2. Query invoices that are past due date + grace days and not fully paid
    const { rows: overdueInvoices } = await db.query(
      `SELECT id, amountDue, amountPaid, lateFee, lateFeeApplied, dueDate, status 
       FROM payments 
       WHERE status IN ('pending', 'partial')
         AND dueDate IS NOT NULL
         AND CURRENT_DATE > (dueDate::date + ($1 || ' days')::interval)::date`,
      [graceDays]
    );

    for (const inv of overdueInvoices) {
      let lateFee = parseFloat(inv.latefee || inv.lateFee || 0);
      let applied = inv.latefeeapplied !== undefined ? inv.latefeeapplied : inv.lateFeeApplied;

      if (!applied) {
        if (lateFeeType === 'PERCENTAGE') {
          const balance = Math.max(0, parseFloat(inv.amountdue || inv.amountDue) - parseFloat(inv.amountpaid || inv.amountPaid || 0));
          lateFee = Math.round(balance * (lateFeeAmount / 100));
        } else {
          lateFee = lateFeeAmount;
        }
      }

      await db.query(
        `UPDATE payments 
         SET status = 'overdue', lateFee = $1, lateFeeApplied = TRUE, updatedAt = CURRENT_TIMESTAMP 
         WHERE id = $2`,
        [lateFee, inv.id]
      );
    }
  } catch (err) {
    console.error('checkAndApplyOverdueLateFees error:', err.message);
  }
}

/**
 * 5. GET STUDENT INVOICES / FEES (Student Portal)
 * Endpoint: GET /api/payments/student/fees
 */
async function getStudentFees(req, res) {
  try {
    const db = await getDb();
    const { rows: studentRows } = await db.query(
      `SELECT s.*, u.email, r.roomNumber, r.floor, r.monthlyFee as roomRent, b.bedNumber 
       FROM students s 
       JOIN users u ON s.userId = u.id 
       LEFT JOIN rooms r ON s.roomId = r.id 
       LEFT JOIN beds b ON s.bedId = b.id 
       WHERE s.userId = $1`,
      [req.user.id]
    );
    const student = studentRows[0];

    if (!student) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }

    // Run overdue check to keep statuses live
    await checkAndApplyOverdueLateFees(db);

    // Fetch all fees for student
    const { rows: fees } = await db.query(
      `SELECT p.*, r.receiptNumber, pt.gatewayOrderId, pt.gatewayPaymentId, pt.status as gatewayStatus
       FROM payments p
       LEFT JOIN receipts r ON r.feeId = p.id
       LEFT JOIN paymentTransactions pt ON pt.feeId = p.id AND pt.status = 'SUCCESS'
       WHERE p.studentId = $1
       ORDER BY p.billingMonth DESC, p.id DESC`,
      [student.id]
    );

    const admissionFeeInvoice = fees.find(f =>
      ['ADMISSION', 'ADVANCE_FEE'].includes(String(f.billingMonth || f.billingmonth || '').toUpperCase())
    );

    // Current month identifier in Asia/Kolkata e.g. '2026-12'
    const currentIstIso = getIstIsoDate();
    const [istYear, istMonth] = currentIstIso.split('-').map(Number);
    const currentMonthStr = `${istYear}-${String(istMonth).padStart(2, '0')}`;

    let currentFeeRow = fees.find(f => (f.billingMonth || f.billingmonth) === currentMonthStr);
    let currentFee;

    if (!currentFeeRow) {
      currentFee = {
        id: null,
        invoiceNumber: `INV-${currentMonthStr.replace('-', '')}-${String(student.id).padStart(4, '0')}`,
        studentId: student.id,
        billingMonth: currentMonthStr,
        billingMonthLabel: formatBillingMonthLabel(currentMonthStr),
        amountDue: parseFloat(student.monthlyRent || student.monthlyrent || 0),
        lateFee: 0,
        amountPaid: 0,
        pendingBalance: parseFloat(student.monthlyRent || student.monthlyrent || 0),
        status: 'unpaid',
        dueDate: formatIsoCalendarDate(istYear, istMonth, 5),
        isGenerated: false
      };
    } else {
      const due = parseFloat(currentFeeRow.amountDue || currentFeeRow.amountdue || 0);
      const late = parseFloat(currentFeeRow.lateFee || currentFeeRow.latefee || 0);
      const paid = parseFloat(currentFeeRow.amountPaid || currentFeeRow.amountpaid || 0);
      currentFee = {
        id: currentFeeRow.id,
        invoiceNumber: currentFeeRow.invoiceNumber || currentFeeRow.invoicenumber || `INV-${currentMonthStr.replace('-', '')}-${String(student.id).padStart(4, '0')}`,
        studentId: student.id,
        billingMonth: currentFeeRow.billingMonth || currentFeeRow.billingmonth,
        billingMonthLabel: formatBillingMonthLabel(currentFeeRow.billingMonth || currentFeeRow.billingmonth),
        amountDue: due,
        lateFee: late,
        amountPaid: paid,
        pendingBalance: Math.max(0, (due + late) - paid),
        advancePaid: parseFloat(currentFeeRow.advancePaid || currentFeeRow.advancepaid || 0),
        status: currentFeeRow.status,
        dueDate: currentFeeRow.dueDate || currentFeeRow.duedate,
        isGenerated: true,
        receiptNumber: currentFeeRow.receiptNumber || currentFeeRow.receiptnumber
      };
    }

    // Previous unpaid / overdue dues
    const previousDues = fees
      .filter(f => (f.billingMonth || f.billingmonth) !== currentMonthStr && f.status !== 'paid')
      .map(f => {
        const due = parseFloat(f.amountDue || f.amountdue || 0);
        const late = parseFloat(f.lateFee || f.latefee || 0);
        const paid = parseFloat(f.amountPaid || f.amountpaid || 0);
        return {
          id: f.id,
          invoiceNumber: f.invoiceNumber || f.invoicenumber,
          billingMonth: f.billingMonth || f.billingmonth,
          amountDue: due,
          lateFee: late,
          amountPaid: paid,
          pendingBalance: Math.max(0, (due + late) - paid),
          status: f.status,
          dueDate: f.dueDate || f.duedate
        };
      });

    // Fetch active Admin Payment QR & student's QR receipt submissions
    const activeQr = await getQrSettingsMap(db);
    const { rows: qrSubmissionRows } = await db.query(
      `SELECT qs.*, p.invoiceNumber AS "invoiceNumber", p.billingMonth AS "paymentBillingMonth", p.status AS "feeStatus"
       FROM qr_payment_submissions qs
       LEFT JOIN payments p ON qs.feeId = p.id
       WHERE qs.studentId = $1
       ORDER BY qs.submittedAt DESC, qs.id DESC`,
      [student.id]
    );
    const qrSubmissions = qrSubmissionRows.map(formatQrSubmissionRow);

    const findLatestQrForFee = (feeObj) => {
      if (!feeObj) return null;
      return qrSubmissions.find(sub =>
        (feeObj.id && sub.feeId && Number(sub.feeId) === Number(feeObj.id)) ||
        (!sub.feeId && feeObj.billingMonth && sub.billingMonth === feeObj.billingMonth)
      ) || null;
    };

    if (currentFee) {
      currentFee.latestQrSubmission = findLatestQrForFee(currentFee);
      if (!currentFee.receiptNumber && currentFee.latestQrSubmission && currentFee.latestQrSubmission.status === 'APPROVED') {
        currentFee.receiptNumber = currentFee.latestQrSubmission.officialReceiptNumber || null;
      }
    }

    previousDues.forEach(due => {
      due.latestQrSubmission = findLatestQrForFee(due);
    });

    // Full payment history
    const history = fees.map(f => {
      const due = parseFloat(f.amountDue || f.amountdue || 0);
      const late = parseFloat(f.lateFee || f.latefee || 0);
      const paid = parseFloat(f.amountPaid || f.amountpaid || 0);
      const latestQr = qrSubmissions.find(sub => Number(sub.feeId) === Number(f.id)) || null;
      const verifiedReceiptNo = f.receiptNumber || f.receiptnumber || (latestQr && latestQr.status === 'APPROVED' ? latestQr.officialReceiptNumber : null) || null;
      return {
        id: f.id,
        invoiceNumber: f.invoiceNumber || f.invoicenumber || `INV-${(f.billingMonth || f.billingmonth || 'GEN').replace('-', '')}-${String(f.id).padStart(4, '0')}`,
        billingMonth: f.billingMonth || f.billingmonth,
        amountDue: due,
        lateFee: late,
        amountPaid: paid,
        pendingBalance: Math.max(0, (due + late) - paid),
        status: f.status,
        dueDate: f.dueDate || f.duedate,
        paidAt: f.paidAt || f.paidat || f.updatedAt || f.updatedat,
        receiptNumber: verifiedReceiptNo,
        gatewayPaymentId: f.gatewayPaymentId || f.gatewaypaymentid || null,
        gatewayOrderId: f.gatewayOrderId || f.gatewayorderid || null,
        latestQrSubmission: latestQr
      };
    });

    // Fetch security deposit transactions for student portal (Phase 4)
    const { rows: depositTransactions } = await db.query(
      `SELECT * FROM security_deposits WHERE studentId = $1 ORDER BY transactionDate DESC, id DESC`,
      [student.id]
    );

    res.status(200).json({
      success: true,
      studentInfo: {
        id: student.id,
        name: student.studentName || student.studentname,
        email: student.email,
        phone: student.phone,
        applicationId: student.applicationId || student.applicationid || student.studentCustomId || student.studentcustomid,
        applicationStatus: student.applicationStatus || student.applicationstatus || 'PENDING',
        rejectionReason: student.rejectionReason || student.rejectionreason,
        correctionReason: student.correctionReason || student.correctionreason,
        preferredRoomType: student.preferredRoomType || student.preferredroomtype,
        roomNumber: student.roomNumber || student.roomnumber || 'Unassigned',
        bedNumber: student.bedNumber || student.bednumber || 'Unassigned',
        floor: student.floor || 'Ground Floor',
        monthlyRent: student.monthlyRent || student.monthlyrent,
        depositAmount: parseFloat(student.depositAmount || student.depositamount || 0),
        depositStatus: student.depositStatus || student.depositstatus || 'HELD',
        depositRefundedAmount: parseFloat(student.depositRefundedAmount || student.depositrefundedamount || 0),
        depositDeductionsAmount: parseFloat(student.depositDeductionsAmount || student.depositdeductionsamount || 0)
      },
      admissionFeeInvoice,
      advanceFeeInvoice: admissionFeeInvoice,
      currentFee,
      previousDues,
      history,
      activeQr,
      qrSubmissions,
      securityDeposits: depositTransactions
    });
  } catch (err) {
    console.error('Get Student Fees Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * 6. GET ALL PAYMENTS (Admin Portal - Complete Ledger & Filter)
 * Endpoint: GET /api/payments/admin/all
 */
async function getAllPayments(req, res) {
  try {
    const { search, status, month } = req.query;
    const db = await getDb();

    // Run live overdue calculation
    await checkAndApplyOverdueLateFees(db);

    let query = `
      SELECT 
        p.id,
        p.invoiceNumber,
        p.studentId,
        p.billingMonth,
        p.billingCycleType,
        p.cycleStartDate,
        p.cycleEndDate,
        p.amountDue,
        p.lateFee,
        p.lateFeeApplied,
        p.amountPaid,
        p.advancePaid,
        p.status,
        p.dueDate,
        p.paidAt,
        p.notes,
        p.createdAt,
        p.updatedAt,
        s.id AS "studentId",
        s.studentName AS "studentName",
        s.phone AS "phone",
        s.studentCustomId AS "studentCustomId",
        s.applicationId AS "applicationId",
        r.roomNumber AS "roomNumber",
        rm.receiptNumber AS "receiptNumber",
        pt.gatewayOrderId AS "gatewayOrderId",
        pt.gatewayPaymentId AS "gatewayPaymentId",
        pt.paymentMethod AS "paymentMethod"
      FROM payments p
      JOIN students s ON p.studentId = s.id
      LEFT JOIN rooms r ON s.roomId = r.id
      LEFT JOIN receipts rm ON rm.feeId = p.id
      LEFT JOIN paymentTransactions pt ON pt.feeId = p.id AND pt.status = 'SUCCESS'
      WHERE 1=1
    `;
    const params = [];
    let paramIdx = 1;

    if (status && status !== 'all') {
      if (status === 'overdue') {
        query += ` AND p.status = 'overdue'`;
      } else if (status === 'partial') {
        query += ` AND p.status = 'partial'`;
      } else if (status === 'paid') {
        query += ` AND p.status = 'paid'`;
      } else if (status === 'pending') {
        query += ` AND p.status = 'pending'`;
      } else {
        query += ` AND p.status = $${paramIdx++}`;
        params.push(status);
      }
    }

    if (month && month !== 'all') {
      query += ` AND p.billingMonth = $${paramIdx++}`;
      params.push(month);
    }

    if (search) {
      query += ` AND (
        s.studentName ILIKE $${paramIdx} 
        OR s.phone ILIKE $${paramIdx} 
        OR r.roomNumber ILIKE $${paramIdx} 
        OR rm.receiptNumber ILIKE $${paramIdx} 
        OR p.invoiceNumber ILIKE $${paramIdx}
        OR s.studentCustomId ILIKE $${paramIdx}
      )`;
      paramIdx++;
      params.push(`%${search}%`);
    }

    query += ` ORDER BY CASE WHEN p.billingMonth ~ '^\\d{4}-\\d{2}$' THEN 1 ELSE 0 END DESC, p.billingMonth DESC, p.id DESC`;

    const { rows } = await db.query(query, params);

    let totalCollected = 0;
    let totalOutstanding = 0;
    let totalOverdueAmount = 0;
    let totalOverdueCount = 0;

    const payments = rows.map(p => {
      const due = Number(p.amountDue ?? p.amountdue ?? 0);
      const late = Number(p.lateFee ?? p.latefee ?? 0);
      const paid = Number(p.amountPaid ?? p.amountpaid ?? 0);
      const advance = Number(p.advancePaid ?? p.advancepaid ?? 0);
      const pendingBal = Math.max(0, (due + late) - paid);
      const curStatus = p.status || 'pending';

      if (curStatus === 'paid') {
        totalCollected += paid > 0 ? paid : due;
      } else if (curStatus === 'partial') {
        totalCollected += paid;
        totalOutstanding += pendingBal;
      } else if (curStatus === 'overdue') {
        totalOutstanding += pendingBal;
        totalOverdueAmount += pendingBal;
        totalOverdueCount++;
      } else {
        totalOutstanding += pendingBal;
      }

      return {
        id: p.id,
        invoiceNumber: p.invoiceNumber || p.invoicenumber || `INV-${String(p.id).padStart(5, '0')}`,
        studentId: p.studentId || p.studentid,
        studentName: (p.studentName || p.studentname || 'Student').trim(),
        phone: p.phone || '',
        studentCustomId: p.studentCustomId || p.studentcustomid || p.applicationId || p.applicationid || `AKS${String(p.studentId || p.studentid).padStart(6, '0')}`,
        applicationId: p.applicationId || p.applicationid || '',
        roomNumber: p.roomNumber || p.roomnumber || null,
        billingMonth: p.billingMonth || p.billingmonth || '',
        billingMonthLabel: formatBillingMonthLabel(p.billingMonth || p.billingmonth || ''),
        billingCycleType: p.billingCycleType || p.billingcycletype || 'CALENDAR_MONTH',
        cycleStartDate: p.cycleStartDate || p.cyclestartdate || null,
        cycleEndDate: p.cycleEndDate || p.cycleenddate || null,
        amountDue: due,
        lateFee: late,
        lateFeeApplied: !!(p.lateFeeApplied || p.latefeeapplied),
        amountPaid: paid,
        pendingAmount: pendingBal,
        advancePaid: advance,
        status: curStatus,
        dueDate: p.dueDate || p.duedate || null,
        paidAt: p.paidAt || p.paidat || null,
        notes: p.notes || '',
        createdAt: p.createdAt || p.createdat || null,
        updatedAt: p.updatedAt || p.updatedat || null,
        receiptNumber: p.receiptNumber || p.receiptnumber || null,
        gatewayOrderId: p.gatewayOrderId || p.gatewayorderid || null,
        gatewayPaymentId: p.gatewayPaymentId || p.gatewaypaymentid || null,
        paymentMethod: p.paymentMethod || p.paymentmethod || null
      };
    });

    const totalBilled = totalCollected + totalOutstanding;
    const collectionRate = totalBilled > 0 ? Math.round((totalCollected / totalBilled) * 100) : 0;

    res.status(200).json({
      success: true,
      payments,
      stats: {
        totalCollected,
        totalOutstanding,
        totalOverdueCount,
        totalOverdueAmount,
        collectionRate
      }
    });
  } catch (err) {
    console.error('Admin Get All Payments Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * 7. GET PAYMENT COLLECTION STATS (Admin Portal)
 * Endpoint: GET /api/payments/admin/stats
 */
async function getPaymentStats(req, res) {
  try {
    const db = await getDb();
    await checkAndApplyOverdueLateFees(db);

    // Total Collection ever
    const totalCollectedRes = await db.query(`SELECT SUM(amountPaid) as sum FROM payments WHERE status = 'paid'`);
    const totalCollected = Number(totalCollectedRes.rows[0]?.sum || 0);

    // Current Month Collection
    const currentMonthRes = await db.query(
      `SELECT SUM(amountPaid) as sum FROM payments 
       WHERE to_char(updatedAt, 'YYYY-MM') = to_char(CURRENT_TIMESTAMP, 'YYYY-MM') AND status = 'paid'`
    );
    const thisMonth = Number(currentMonthRes.rows[0]?.sum || 0);

    // Total Pending Dues (including late fees)
    const pendingRes = await db.query(
      `SELECT SUM((amountDue + lateFee) - amountPaid) as sum FROM payments WHERE status != 'paid'`
    );
    const pendingDues = Number(pendingRes.rows[0]?.sum || 0);

    // Overdue summary
    const overdueRes = await db.query(
      `SELECT COUNT(*) as count, SUM((amountDue + lateFee) - amountPaid) as sum FROM payments WHERE status = 'overdue'`
    );
    const overdueCount = Number(overdueRes.rows[0]?.count || 0);
    const overdueAmount = Number(overdueRes.rows[0]?.sum || 0);

    // Billed Students
    const billedStudentsRes = await db.query(`SELECT COUNT(DISTINCT studentId) as count FROM payments`);
    const paidStudentsRes = await db.query(`SELECT COUNT(DISTINCT studentId) as count FROM payments WHERE status = 'paid'`);

    res.status(200).json({
      success: true,
      stats: {
        totalCollected,
        thisMonth,
        pendingDues,
        overdueCount,
        overdueAmount,
        billedStudentsCount: Number(billedStudentsRes.rows[0]?.count || 0),
        paidStudentsCount: Number(paidStudentsRes.rows[0]?.count || 0)
      }
    });
  } catch (err) {
    console.error('Get Payment Stats Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * 8. GENERATE MONTHLY FEE INVOICES (Admin Portal - Automatic & Idempotent)
 * Endpoint: POST /api/payments/admin/generate-monthly
 */
async function generateMonthlyFee(req, res) {
  try {
    const db = await getDb();
    let { billingMonth } = req.body; // Optional 'YYYY-MM'

    if (!billingMonth) {
      billingMonth = getIstIsoDate().slice(0, 7);
    }

    if (!/^\d{4}-\d{2}$/.test(billingMonth)) {
      return res.status(400).json({ success: false, message: 'Valid billing month (YYYY-MM) is required.' });
    }

    // 1. Fetch billing settings
    const { rows: settingsRows } = await db.query(
      `SELECT key, value FROM hostelSettings WHERE key IN ('billingCycleType', 'rentDueDay')`
    );
    const settings = {};
    settingsRows.forEach(r => { settings[r.key] = r.value; });

    const cycleType = settings.billingCycleType || 'CALENDAR_MONTH';
    const dueDayNum = Math.min(Math.max(parseInt(settings.rentDueDay || 5, 10), 1), 28);

    // 2. Query all active allocated students along with room rent fallback
    const { rows: students } = await db.query(
      `SELECT s.id, s.studentName, s.monthlyRent, s.joinDate, s.checkInDate, r.monthlyFee AS "roomMonthlyFee"
       FROM students s
       LEFT JOIN rooms r ON s.roomId = r.id
       WHERE s.status = 'active' AND s.roomId IS NOT NULL`
    );

    if (students.length === 0) {
      return res.status(400).json({ success: false, message: 'No active allocated students found to bill.' });
    }

    const [yearStr, monthStr] = billingMonth.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10); // 1-12
    const monthDisplayLabel = formatBillingMonthLabel(billingMonth);

    let generatedCount = 0;
    let advanceGeneratedCount = 0;
    let skippedCount = 0;
    const generatedInvoices = [];

    await db.query('BEGIN');

    try {
      for (const stud of students) {
        const rentAmount = parseFloat(stud.monthlyRent ?? stud.monthlyrent ?? stud.roomMonthlyFee ?? stud.roommonthlyfee ?? 0);

        // Idempotently ensure single Advance Fee (= 1 full monthlyRent) if none generated yet
        if (rentAmount > 0) {
          const advRes = await ensureAdvanceFeeInvoice(db, stud.id, rentAmount);
          if (advRes.created) advanceGeneratedCount++;
        }

        // Prevent duplicate invoice generation for the same student and month
        const { rows: existingRows } = await db.query(
          `SELECT id, invoiceNumber FROM payments WHERE studentId = $1 AND billingMonth = $2`,
          [stud.id, billingMonth]
        );

        if (existingRows.length > 0) {
          skippedCount++;
          continue;
        }

        if (Number.isNaN(rentAmount) || rentAmount <= 0) {
          skippedCount++;
          continue;
        }

        // Determine cycle dates and due date without timezone day-shift
        let cycleStartStr, cycleEndStr, dueDateStr;

        if (cycleType === 'JOINING_DATE') {
          const refDate = stud.checkInDate ? new Date(stud.checkInDate) : (stud.joinDate ? new Date(stud.joinDate) : new Date(Date.UTC(year, month - 1, 1)));
          const dayOfJoin = Math.min(refDate.getUTCDate(), 28);
          cycleStartStr = formatIsoCalendarDate(year, month, dayOfJoin);
          const nextM = new Date(Date.UTC(year, month, dayOfJoin - 1));
          cycleEndStr = nextM.toISOString().split('T')[0];
          const dueUtc = new Date(Date.UTC(year, month - 1, dayOfJoin + dueDayNum));
          dueDateStr = dueUtc.toISOString().split('T')[0];
        } else {
          // Calendar month
          cycleStartStr = formatIsoCalendarDate(year, month, 1);
          const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
          cycleEndStr = formatIsoCalendarDate(year, month, lastDay);
          dueDateStr = formatIsoCalendarDate(year, month, dueDayNum);
        }

        const cleanMonth = billingMonth.replace('-', '');
        const randomSalt = Math.floor(1000 + Math.random() * 9000);
        const invoiceNumber = `INV-${cleanMonth}-${String(stud.id).padStart(4, '0')}-${randomSalt}`;

        const { rows: inserted } = await db.query(
          `INSERT INTO payments (
            studentId, billingMonth, amountDue, amountPaid, lateFee, lateFeeApplied,
            status, dueDate, billingCycleType, cycleStartDate, cycleEndDate, invoiceNumber
          ) VALUES ($1, $2, $3, 0, 0, FALSE, 'pending', $4, $5, $6, $7, $8)
          RETURNING id, invoiceNumber, amountDue`,
          [
            stud.id,
            billingMonth,
            rentAmount,
            dueDateStr,
            cycleType,
            cycleStartStr,
            cycleEndStr,
            invoiceNumber
          ]
        );

        await db.query(
          `UPDATE students SET paymentStatus = 'unpaid', updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
          [stud.id]
        );

        generatedCount++;
        generatedInvoices.push(inserted[0]);
      }

      if (generatedCount > 0 || advanceGeneratedCount > 0) {
        await db.query(
          `INSERT INTO notifications (type, message) VALUES ($1, $2)`,
          ['payment_due', `Generated ${generatedCount} monthly rent invoice(s) (${monthDisplayLabel}) and ${advanceGeneratedCount} advance fee invoice(s).`]
        );
      }

      await db.query('COMMIT');

      res.status(200).json({
        success: true,
        message: `Billing run complete for ${monthDisplayLabel}. ${generatedCount} monthly invoice(s) generated${advanceGeneratedCount > 0 ? `, ${advanceGeneratedCount} advance fee(s) created` : ''}, ${skippedCount} skipped (already billed).`,
        generatedCount,
        advanceGeneratedCount,
        skippedCount,
        billingMonth,
        billingMonthLabel: monthDisplayLabel,
        cycleType
      });
    } catch (txErr) {
      await db.query('ROLLBACK');
      throw txErr;
    }
  } catch (err) {
    console.error('Generate Monthly Fee Error:', err);
    res.status(500).json({ success: false, message: `Failed to generate monthly fee: ${err.message}` });
  }
}

/**
 * 9. RECORD PAYMENT (Partial, Full, and Advance Payments)
 * Endpoint: POST /api/payments/:id/record
 */
async function recordPayment(req, res) {
  try {
    const { id } = req.params;
    const { amount, paymentMode, referenceNumber, notes, waiveLateFee } = req.body;

    if (!amount || !paymentMode) {
      return res.status(400).json({ success: false, message: 'Amount and payment mode are required.' });
    }

    const payAmt = parseFloat(amount);
    if (isNaN(payAmt) || payAmt <= 0) {
      return res.status(400).json({ success: false, message: 'Payment amount must be greater than zero.' });
    }

    const db = await getDb();
    const { rows: paymentRows } = await db.query(
      `SELECT p.*, s.studentName, s.phone, r.roomNumber, b.bedNumber 
       FROM payments p
       JOIN students s ON p.studentId = s.id
       LEFT JOIN rooms r ON s.roomId = r.id
       LEFT JOIN beds b ON s.bedId = b.id
       WHERE p.id = $1`,
      [id]
    );
    const payment = paymentRows[0];

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment invoice record not found.' });
    }

    const targetStudentId = payment.studentId || payment.studentid;

    // Enforce global UTR uniqueness if admin supplies a real payment reference / UTR
    const rawRef = referenceNumber ? String(referenceNumber).trim() : '';
    const normManualRef = rawRef && rawRef.toUpperCase() !== 'MANUAL' ? rawRef.toUpperCase() : '';
    if (normManualRef) {
      const { conflict } = await findGlobalUtrConflict(db, normManualRef, targetStudentId, null);
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: 'This UPI Transaction ID / Reference Number has already been used for another payment and cannot be reused.'
        });
      }
    }

    let lateFee = parseFloat(payment.lateFee || payment.latefee || 0);
    if (waiveLateFee === true || waiveLateFee === 'true') {
      lateFee = 0;
    }

    const amountDue = parseFloat(payment.amountDue || payment.amountdue || 0);
    const currentPaid = parseFloat(payment.amountPaid || payment.amountpaid || 0);
    const totalEffectiveDue = amountDue + lateFee;
    const remainingDue = Math.max(0, totalEffectiveDue - currentPaid);

    // Enforce Akshaya Deluxe Full Monthly Payment Only policy (partial payments not accepted)
    if (remainingDue > 0 && payAmt + 0.01 < remainingDue) {
      return res.status(400).json({
        success: false,
        message: `Partial payments are not accepted. Full pending settlement of ₹${remainingDue.toLocaleString('en-IN')} is required.`
      });
    }

    const newTotalPaid = currentPaid + payAmt;
    let nextStatus = 'pending';
    let advanceAmount = 0;

    if (newTotalPaid + 0.01 >= totalEffectiveDue) {
      nextStatus = 'paid';
      advanceAmount = Math.max(0, newTotalPaid - totalEffectiveDue);
    }

    const receiptNumber = `HFR-${new Date().getFullYear()}-${String(payment.id).padStart(6, '0')}`;
    const recordedBy = (req.user && req.user.name) ? req.user.name : 'Hostel Management';

    await db.query('BEGIN');

    try {
      // 1. Update Payment invoice
      await db.query(
        `UPDATE payments 
         SET amountPaid = $1, lateFee = $2, status = $3, 
             advancePaid = advancePaid + $4, paidAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP
         WHERE id = $5`,
        [newTotalPaid, lateFee, nextStatus, advanceAmount, id]
      );

      // 2. Insert into paymentHistory ledger
      const modeToSave = (paymentMode || 'online').toLowerCase();
      await db.query(
        `INSERT INTO paymentHistory (paymentId, amount, paymentDate, paymentMode, referenceNumber, notes)
         VALUES ($1, $2, CURRENT_TIMESTAMP, $3, $4, $5)`,
        [id, payAmt, modeToSave, normManualRef || 'MANUAL', notes || `Recorded by ${recordedBy}`]
      );

      // 3. Upsert Receipt record
      await db.query(
        `INSERT INTO receipts (receiptNumber, studentId, feeId, amount, utrNumber, paymentMethod, approvedBy, generatedAt)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
         ON CONFLICT (receiptNumber) DO NOTHING`,
        [receiptNumber, targetStudentId, id, payAmt, normManualRef || null, modeToSave, recordedBy]
      );

      // 4. Update student overall payment status
      if (nextStatus === 'paid') {
        // Check if student has any other pending/overdue invoices
        const { rows: otherUnpaid } = await db.query(
          `SELECT id FROM payments WHERE studentId = $1 AND id != $2 AND status != 'paid'`,
          [targetStudentId, id]
        );
        const overallStatus = otherUnpaid.length === 0 ? 'paid' : 'unpaid';
        await db.query(
          `UPDATE students SET paymentStatus = $1, updatedAt = CURRENT_TIMESTAMP WHERE id = $2`,
          [overallStatus, targetStudentId]
        );
      }

      await db.query(
        `INSERT INTO notifications (type, message) VALUES ($1, $2)`,
        [
          'payment_received',
          `Payment of ₹${payAmt.toLocaleString('en-IN')} recorded for ${payment.studentName || payment.studentname} (${formatBillingMonthLabel(payment.billingMonth || payment.billingmonth)}). Status: ${nextStatus.toUpperCase()}.`
        ]
      );

      await db.query('COMMIT');

      res.status(200).json({
        success: true,
        message: `Successfully recorded payment of ₹${payAmt.toLocaleString('en-IN')}. Status: ${nextStatus.toUpperCase()}`,
        receiptNumber,
        status: nextStatus,
        amountPaid: payAmt,
        totalPaid: newTotalPaid,
        remainingBalance: Math.max(0, totalEffectiveDue - newTotalPaid),
        advanceAmount
      });
    } catch (txErr) {
      await db.query('ROLLBACK');
      if (txErr && txErr.code === '23505') {
        return res.status(409).json({
          success: false,
          message: 'This UPI Transaction ID / Reference Number has already been used for another payment and cannot be reused.'
        });
      }
      throw txErr;
    }
  } catch (err) {
    console.error('Record Payment Error:', err);
    res.status(500).json({ success: false, message: `Failed to record payment: ${err.message}` });
  }
}

/**
 * 10. GET PAYMENT RECEIPT DETAILS (Student/Admin API JSON)
 * Endpoint: GET /api/payments/:id/receipt
 */
async function getPaymentReceipt(req, res) {
  try {
    const { id } = req.params;
    const db = await getDb();

    const { rows: paymentRows } = await db.query(
      `SELECT p.*, s.studentName, s.phone, s.studentCustomId, r.roomNumber, b.bedNumber, rm.receiptNumber
       FROM payments p
       JOIN students s ON p.studentId = s.id
       LEFT JOIN rooms r ON s.roomId = r.id
       LEFT JOIN beds b ON s.bedId = b.id
       LEFT JOIN receipts rm ON rm.feeId = p.id
       WHERE p.id = $1`,
      [id]
    );
    const payment = paymentRows[0];

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment invoice not found.' });
    }

    const { rows: history } = await db.query(
      `SELECT id, amount, paymentDate, paymentMode, referenceNumber, notes 
       FROM paymentHistory 
       WHERE paymentId = $1 
       ORDER BY id DESC`,
      [id]
    );

    const receiptNo = payment.receiptNumber || payment.receiptnumber || `HFR-${new Date().getFullYear()}-${String(payment.id).padStart(6, '0')}`;

    res.status(200).json({
      success: true,
      receipt: {
        receiptNo,
        invoiceNumber: payment.invoiceNumber || payment.invoicenumber,
        date: payment.updatedAt ? new Date(payment.updatedAt).toLocaleDateString('en-IN') : 'N/A',
        studentName: payment.studentName,
        phone: payment.phone,
        studentCustomId: payment.studentCustomId,
        roomNumber: payment.roomNumber || 'Unassigned',
        bedNumber: payment.bedNumber || 'Unassigned',
        billingMonth: payment.billingMonth,
        amountDue: parseFloat(payment.amountDue || 0),
        lateFee: parseFloat(payment.lateFee || 0),
        amountPaid: parseFloat(payment.amountPaid || 0),
        advancePaid: parseFloat(payment.advancePaid || 0),
        status: payment.status,
        dueDate: payment.dueDate ? new Date(payment.dueDate).toLocaleDateString('en-IN') : null,
        transactions: history
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * 11. GET BILLING & RENT CONFIGURATION SETTINGS
 * Endpoint: GET /api/payments/admin/settings
 */
async function getBillingSettings(req, res) {
  try {
    const db = await getDb();
    const { rows } = await db.query(
      `SELECT key, value FROM hostelSettings 
       WHERE key IN ('billingCycleType', 'rentDueDay', 'lateFeeType', 'lateFeeAmount', 'gracePeriodDays', 'autoReminderEnabled', 'autoReminderDaysBeforeDue')`
    );

    const settings = {
      billingCycleType: 'CALENDAR_MONTH',
      rentDueDay: '5',
      lateFeeType: 'FIXED',
      lateFeeAmount: '200',
      gracePeriodDays: '3',
      autoReminderEnabled: 'true',
      autoReminderDaysBeforeDue: '2'
    };

    rows.forEach(r => { settings[r.key] = r.value; });

    res.status(200).json({ success: true, settings });
  } catch (err) {
    console.error('Get Billing Settings Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * 12. UPDATE BILLING & RENT CONFIGURATION SETTINGS
 * Endpoint: PUT /api/payments/admin/settings
 */
async function updateBillingSettings(req, res) {
  try {
    const db = await getDb();
    const {
      billingCycleType,
      rentDueDay,
      lateFeeType,
      lateFeeAmount,
      gracePeriodDays,
      autoReminderEnabled,
      autoReminderDaysBeforeDue
    } = req.body;

    const updates = [
      { key: 'billingCycleType', value: billingCycleType || 'CALENDAR_MONTH' },
      { key: 'rentDueDay', value: String(rentDueDay || '5') },
      { key: 'lateFeeType', value: lateFeeType || 'FIXED' },
      { key: 'lateFeeAmount', value: String(lateFeeAmount || '200') },
      { key: 'gracePeriodDays', value: String(gracePeriodDays || '3') },
      { key: 'autoReminderEnabled', value: String(autoReminderEnabled ?? 'true') },
      { key: 'autoReminderDaysBeforeDue', value: String(autoReminderDaysBeforeDue || '2') }
    ];

    await db.query('BEGIN');
    for (const u of updates) {
      await db.query(
        `INSERT INTO hostelSettings (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [u.key, u.value]
      );
    }
    await db.query('COMMIT');

    res.status(200).json({ success: true, message: 'Hostel rent billing settings updated successfully.' });
  } catch (err) {
    console.error('Update Billing Settings Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * 13. GET STUDENT-WISE RENT HISTORY (Admin Portal)
 * Endpoint: GET /api/payments/admin/student/:studentId
 */
async function getStudentRentHistory(req, res) {
  try {
    const { studentId } = req.params;
    const db = await getDb();

    // Verify student
    const { rows: studentRows } = await db.query(
      `SELECT s.*, r.roomNumber, b.bedLabel, b.bedNumber 
       FROM students s
       LEFT JOIN rooms r ON s.roomId = r.id
       LEFT JOIN beds b ON s.bedId = b.id
       WHERE s.id = $1`,
      [studentId]
    );
    const student = studentRows[0];
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }

    // Run live overdue check
    await checkAndApplyOverdueLateFees(db);

    // Fetch all student invoices chronologically (monthly descending, then Advance Fee)
    const { rows: rawInvoices } = await db.query(
      `SELECT p.*, r.receiptNumber 
       FROM payments p
       LEFT JOIN receipts r ON r.feeId = p.id
       WHERE p.studentId = $1
       ORDER BY CASE WHEN p.billingMonth ~ '^\\d{4}-\\d{2}$' THEN 1 ELSE 0 END DESC, p.billingMonth DESC, p.id DESC`,
      [studentId]
    );

    // Fetch all payment transactions
    const { rows: rawTransactions } = await db.query(
      `SELECT ph.*, p.billingMonth, p.invoiceNumber 
       FROM paymentHistory ph
       JOIN payments p ON ph.paymentId = p.id
       WHERE p.studentId = $1
       ORDER BY ph.paymentDate DESC, ph.id DESC`,
      [studentId]
    );

    let totalBilled = 0;
    let totalPaid = 0;
    let totalPending = 0;

    const invoices = rawInvoices.map(inv => {
      const due = parseFloat(inv.amountDue ?? inv.amountdue ?? 0);
      const late = parseFloat(inv.lateFee ?? inv.latefee ?? 0);
      const paid = parseFloat(inv.amountPaid ?? inv.amountpaid ?? 0);
      const bMonth = inv.billingMonth || inv.billingmonth || '';
      totalBilled += (due + late);
      totalPaid += paid;
      totalPending += Math.max(0, (due + late) - paid);
      return {
        ...inv,
        invoiceNumber: inv.invoiceNumber || inv.invoicenumber || `INV-${String(inv.id).padStart(5, '0')}`,
        billingMonth: bMonth,
        billingMonthLabel: formatBillingMonthLabel(bMonth),
        amountDue: due,
        lateFee: late,
        amountPaid: paid,
        dueDate: inv.dueDate || inv.duedate || null,
        status: inv.status || 'pending',
        receiptNumber: inv.receiptNumber || inv.receiptnumber || null
      };
    });

    const transactions = rawTransactions.map(tx => {
      const bMonth = tx.billingMonth || tx.billingmonth || '';
      return {
        ...tx,
        billingMonth: bMonth,
        billingMonthLabel: formatBillingMonthLabel(bMonth),
        paymentDate: tx.paymentDate || tx.paymentdate || tx.createdAt || tx.createdat,
        paymentMode: tx.paymentMode || tx.paymentmode || 'Manual',
        referenceNumber: tx.referenceNumber || tx.referencenumber || '—',
        amount: parseFloat(tx.amount ?? 0)
      };
    });

    const fullName = String(student.studentName || student.studentname || 'Student').trim() || 'Student';
    const customId = student.studentCustomId || student.studentcustomid || student.applicationId || student.applicationid || `AKS${String(student.id).padStart(6, '0')}`;
    const roomNum = student.roomNumber || student.roomnumber || null;
    const bedNum = student.bedNumber ?? student.bednumber ?? null;
    const bedLbl = student.bedLabel || student.bedlabel || (bedNum ? `Bed ${bedNum}` : null);
    const monthlyRentVal = parseFloat(student.monthlyRent ?? student.monthlyrent ?? 0);

    res.status(200).json({
      success: true,
      student: {
        id: student.id,
        name: fullName,
        studentName: fullName,
        phone: student.phone || '—',
        customId,
        roomNumber: roomNum || 'Unassigned',
        bedLabel: bedLbl || 'Unassigned',
        monthlyRent: Number.isNaN(monthlyRentVal) ? 0 : monthlyRentVal
      },
      summary: {
        totalBilled,
        totalPaid,
        totalPending,
        invoiceCount: invoices.length
      },
      invoices,
      transactions
    });
  } catch (err) {
    console.error('Get Student Rent History Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * 14. AUTOMATED PAYMENT REMINDERS (Admin 1-Click Reminder for Due/Overdue)
 * Endpoint: POST /api/payments/admin/send-reminders
 */
async function sendDueReminders(req, res) {
  try {
    const db = await getDb();
    await checkAndApplyOverdueLateFees(db);

    // Query all students with pending or overdue invoices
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
      const bMonthLabel = formatBillingMonthLabel(bMonth);
      const curStatus = (item.status || 'pending').toUpperCase();
      const fullAmt = parseFloat(item.amountDue || item.amountdue || 0) + parseFloat(item.lateFee || item.latefee || 0);
      const dueStr = (item.dueDate || item.duedate) ? new Date(item.dueDate || item.duedate).toLocaleDateString('en-IN') : 'immediate';
      const msg = `Dear ${sName}, your hostel rent of ₹${fullAmt.toLocaleString('en-IN')} for ${bMonthLabel} is ${curStatus} (${dueStr}). Please complete your payment to avoid late fees. - Akshaya Deluxe Boys Hostel`;

      await db.query(
        `INSERT INTO reminders (studentId, title, message, channel, status, rentMonth, reminderStage, recipientRole, outstandingAmount)
         VALUES ($1, $2, $3, 'whatsapp', 'sent', $4, 'MANUAL', 'PARENT', $5)`,
        [sId, `Rent ${curStatus}: ${bMonthLabel}`, msg, bMonth, fullAmt]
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

// ============================================================
// ADMIN-CONTROLLED QR PAYMENT, OCR UTR & FRAUD PREVENTION WORKFLOW
// ============================================================

const QR_STATUS_LABELS = {
  PENDING: 'Payment Pending',
  PENDING_REVIEW: 'Pending Admin Review',
  UNDER_REVIEW: 'Receipt Submitted – Under Admin Review',
  VERIFICATION_REQUIRED: 'Verification Required',
  REUPLOAD_REQUIRED: 'Receipt Re-upload Required',
  REJECTED: 'Payment Rejected',
  PARTIAL: 'Partially Paid',
  APPROVED: 'Payment Verified – Receipt Generated'
};

const PENDING_PAYMENT_REVIEW_STATUSES = ['PENDING_REVIEW', 'UNDER_REVIEW', 'VERIFICATION_REQUIRED'];

function toStoredFileUrl(fileObj) {
  if (!fileObj) return '';
  if (fileObj.path && /^https?:\/\//i.test(fileObj.path)) {
    return fileObj.path;
  }
  if (fileObj.filename) {
    return `/uploads/${fileObj.filename}`;
  }
  return fileObj.path || '';
}

function removeLocalTempFile(fileObj) {
  try {
    if (fileObj && fileObj.path && !/^https?:\/\//i.test(fileObj.path) && fs.existsSync(fileObj.path)) {
      fs.unlinkSync(fileObj.path);
    }
  } catch (_) {}
}

function computeLocalFileHash(fileObj) {
  if (!fileObj || !fileObj.path || /^https?:\/\//i.test(fileObj.path)) return null;
  if (!fs.existsSync(fileObj.path)) return null;
  const buf = fs.readFileSync(fileObj.path);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const ACTIVE_UTR_STATUSES = ['PENDING', 'PENDING_REVIEW', 'UNDER_REVIEW', 'VERIFICATION_REQUIRED', 'VERIFIED', 'APPROVED'];
const VERIFIED_UTR_STATUSES = ['VERIFIED', 'APPROVED'];

const UTR_MESSAGES = {
  INVALID_FORMAT: 'UPI Transaction ID (UTR) must be exactly 12 numeric digits.',
  VERIFIED_CONFLICT: 'This UPI Transaction ID (UTR) has already been verified for a payment and cannot be reused.',
  SAME_STUDENT_CONFLICT: 'You have already submitted this UPI Transaction ID (UTR). Please verify your transaction details and upload a unique receipt.',
  OTHER_STUDENT_CONFLICT: 'This UPI Transaction ID has already been submitted for another payment. Please verify your transaction details and upload the correct receipt.'
};

function normalizeUtr(raw) {
  if (!raw) return '';
  return String(raw).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeAndValidateUtr(raw) {
  const cleaned = raw !== undefined && raw !== null ? String(raw).trim().toUpperCase() : '';
  if (!cleaned || !/^\d{12}$/.test(cleaned)) {
    return { valid: false, utr: cleaned, message: UTR_MESSAGES.INVALID_FORMAT };
  }
  return { valid: true, utr: cleaned, message: null };
}

/**
 * Global duplicate UTR lookup across ALL payment tables and ALL submission statuses
 * (PENDING, UNDER_REVIEW, VERIFICATION_REQUIRED, REUPLOAD_REQUIRED, REJECTED, VERIFIED, APPROVED).
 * Never returns another student's private info in conflict messages.
 */
async function findGlobalUtrConflict(db, normUtr, currentStudentId, excludeSubmissionId = null) {
  const { rows: existingSubs } = await db.query(
    `SELECT id, studentId, status
     FROM qr_payment_submissions
     WHERE ($2::int IS NULL OR id <> $2)
       AND (
         UPPER(TRIM(COALESCE(utr_number, ''))) = $1 OR
         UPPER(TRIM(COALESCE(normalizedUtr, ''))) = $1 OR
         UPPER(TRIM(COALESCE(referenceNumber, ''))) = $1
       )
     ORDER BY CASE WHEN status IN ('VERIFIED', 'APPROVED') THEN 0 ELSE 1 END, id ASC
     LIMIT 1`,
    [normUtr, excludeSubmissionId]
  );

  if (existingSubs[0]) {
    const row = existingSubs[0];
    const rowStatus = String(row.status || '').toUpperCase();
    const rowStudentId = Number(row.studentId ?? row.studentid);
    let message = UTR_MESSAGES.OTHER_STUDENT_CONFLICT;
    if (VERIFIED_UTR_STATUSES.includes(rowStatus)) {
      message = UTR_MESSAGES.VERIFIED_CONFLICT;
    } else if (currentStudentId && rowStudentId === Number(currentStudentId)) {
      message = UTR_MESSAGES.SAME_STUDENT_CONFLICT;
    }
    return {
      conflict: true,
      conflictSubmissionId: row.id,
      message
    };
  }

  const { rows: histRows } = await db.query(
    `SELECT id FROM paymentHistory
     WHERE UPPER(TRIM(COALESCE(referenceNumber, ''))) = $1
     LIMIT 1`,
    [normUtr]
  );
  if (histRows[0]) {
    return {
      conflict: true,
      conflictSubmissionId: null,
      message: UTR_MESSAGES.VERIFIED_CONFLICT
    };
  }

  const { rows: recRows } = await db.query(
    `SELECT id, submissionId FROM receipts
     WHERE UPPER(TRIM(COALESCE(utrNumber, ''))) = $1
       AND ($2::int IS NULL OR submissionId IS DISTINCT FROM $2)
     LIMIT 1`,
    [normUtr, excludeSubmissionId]
  );
  if (recRows[0]) {
    return {
      conflict: true,
      conflictSubmissionId: recRows[0].submissionid ?? recRows[0].submissionId ?? null,
      message: UTR_MESSAGES.VERIFIED_CONFLICT
    };
  }

  return { conflict: false, conflictSubmissionId: null, message: null };
}

async function logDuplicateUtrAttempt(db, {
  submissionId = null,
  feeId = null,
  studentId,
  attemptedUtr,
  conflictSubmissionId = null,
  action = 'DUPLICATE_UTR_BLOCKED',
  adminId = null,
  adminName = null,
  remarks = ''
}) {
  if (!studentId) return;
  try {
    await db.query(
      `INSERT INTO payment_verification_logs
        (submissionId, feeId, studentId, previousStatus, newStatus, action, adminId, adminName, bankVerified, remarks, attemptedUtr, conflictSubmissionId)
       VALUES ($1, $2, $3, NULL, 'BLOCKED', $4, $5, $6, FALSE, $7, $8, $9)`,
      [submissionId, feeId, studentId, action, adminId, adminName, remarks, attemptedUtr, conflictSubmissionId]
    );
  } catch (_) {}
}

/**
 * Deterministic UTR / UPI Transaction ID extraction helper from OCR text
 * Handles labeled UPI refs, alphanumeric refs, O/0 and I/1 correction hints,
 * and regex /\b\d{12}\b/ fallback while filtering amounts, dates, phones, and account numbers.
 */
function extractUtrCandidatesFromText(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { primary: null, candidates: [], hasAmbiguity: false };
  }

  const text = rawText.replace(/\r/g, '');
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const candidatesMap = new Map();

  const addCandidate = (value, score, source, suggestedFix = null) => {
    const clean = String(value || '').trim().replace(/[^A-Za-z0-9]/g, '');
    if (clean.length < 8 || clean.length > 35) return;
    if (!/\d/.test(clean)) return; // Transaction IDs always contain digits
    // Exclude obvious dates YYYYMMDD / DDMMYYYY only if 8 digits
    if (/^(19|20)\d{6}$/.test(clean) || /^\d{2}(0[1-9]|1[0-2])(19|20)\d{2}$/.test(clean)) return;
    // Exclude Indian 10-digit mobile numbers & +91 numbers
    if (/^[6-9]\d{9}$/.test(clean) || /^91[6-9]\d{9}$/.test(clean)) return;

    const key = clean.toUpperCase();
    const existing = candidatesMap.get(key);
    if (!existing || score > existing.score) {
      candidatesMap.set(key, {
        value: clean.toUpperCase(),
        raw: value,
        score,
        source,
        suggestedFix
      });
    }
  };

  // 1. High-confidence label patterns
  const labelPatterns = [
    /(?:UPI\s*(?:Transaction|Txn)\s*ID|UPI\s*Ref(?:erence)?\s*(?:No|Number|ID)?|Transaction\s*(?:ID|Reference)|Txn\s*(?:ID|Ref)|Reference\s*(?:No|Number|ID)|UTR\s*(?:No|Number)?)\s*[:\-#=]?\s*([A-Za-z0-9][A-Za-z0-9\-]{6,34})/gi
  ];

  for (const line of lines) {
    // Skip lines clearly referring to masked bank account numbers or amounts alone
    const lowerLine = line.toLowerCase();
    for (const pattern of labelPatterns) {
      pattern.lastIndex = 0;
      let m;
      while ((m = pattern.exec(line)) !== null) {
        let token = (m[1] || '').trim();
        // Check if token looks like 12-char OCR-noisy numeric (contains O/o/I/l with digits)
        const fixedOi = token.replace(/[Oo]/g, '0').replace(/[Il]/g, '1');
        if (fixedOi !== token && /^\d{12}$/.test(fixedOi)) {
          addCandidate(token, 85, 'label_raw', fixedOi);
          addCandidate(fixedOi, 95, 'label_ocr_corrected', null);
        } else {
          addCandidate(token, 100, 'label_match', null);
        }
      }
    }

    // Also inspect next line after standalone labels ("UPI transaction ID\n412345678901")
    if (/(?:upi\s*transaction\s*id|upi\s*ref|utr|transaction\s*id|reference\s*number)/i.test(lowerLine)) {
      const idx = lines.indexOf(line);
      const nextLine = idx >= 0 ? lines[idx + 1] : null;
      if (nextLine && /^[A-Za-z0-9\-]{8,35}$/.test(nextLine.trim()) && !/account|a\/c|mobile|phone|rs|inr/i.test(nextLine)) {
        const nextTok = nextLine.trim();
        const fixedOi = nextTok.replace(/[Oo]/g, '0').replace(/[Il]/g, '1');
        if (fixedOi !== nextTok && /^\d{12}$/.test(fixedOi)) {
          addCandidate(nextTok, 80, 'next_line_raw', fixedOi);
          addCandidate(fixedOi, 90, 'next_line_ocr_corrected', null);
        } else {
          addCandidate(nextTok, 92, 'next_line_label', null);
        }
      }
    }
  }

  // 2. Fallback strict 12-digit numeric UTR pattern: /\b\d{12}\b/
  for (const line of lines) {
    const isPhoneOrAcctLine = /(?:mobile|phone|call|\+91|a\/c|account\s*no|ifsc|₹|rs\.?|inr\s*\d)/i.test(line);
    const cleanedLine = line.replace(/(?:₹|rs\.?|inr)\s*[\d,]+(?:\.\d{1,2})?/gi, ' ');
    const twelveMatches = cleanedLine.match(/\b\d{12}\b/g) || [];
    for (const num of twelveMatches) {
      if (isPhoneOrAcctLine && /^91[6-9]\d{9}$/.test(num)) continue;
      addCandidate(num, isPhoneOrAcctLine ? 55 : 75, 'regex_12_digit');
    }
  }

  const candidates = Array.from(candidatesMap.values())
    .sort((a, b) => b.score - a.score)
    .map(c => c.value);

  return {
    primary: candidates[0] || null,
    candidates,
    hasAmbiguity: candidates.length > 1
  };
}

async function upsertHostelSetting(db, key, value) {
  await db.query(
    `INSERT INTO hostelSettings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value == null ? '' : String(value)]
  );
}

async function syncActiveQrToSettings(db, activeRow) {
  if (activeRow) {
    await upsertHostelSetting(db, 'paymentQrUrl', activeRow.qrImageUrl || activeRow.qrimageurl || '');
    await upsertHostelSetting(db, 'paymentQrUpiId', activeRow.upiId || activeRow.upiid || '');
    await upsertHostelSetting(db, 'paymentQrMerchantName', activeRow.merchantName || activeRow.merchantname || 'Akshaya Deluxe Boys Hostel');
    await upsertHostelSetting(db, 'paymentQrInstructions', activeRow.instructions || '');
    await upsertHostelSetting(db, 'paymentQrUpdatedAt', new Date().toISOString());
  } else {
    await upsertHostelSetting(db, 'paymentQrUrl', '');
    await upsertHostelSetting(db, 'paymentQrUpdatedAt', new Date().toISOString());
  }
}

function formatQrConfigRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    versionNumber: row.versionNumber ?? row.versionnumber ?? 1,
    qrImageUrl: row.qrImageUrl || row.qrimageurl || '',
    upiId: row.upiId || row.upiid || '',
    merchantName: row.merchantName || row.merchantname || 'Akshaya Deluxe Boys Hostel',
    instructions: row.instructions || '',
    isActive: row.isActive ?? row.isactive ?? false,
    activatedAt: row.activatedAt || row.activatedat || null,
    deactivatedAt: row.deactivatedAt || row.deactivatedat || null,
    createdByName: row.createdByName || row.createdbyname || null,
    createdAt: row.createdAt || row.createdat || null,
    updatedAt: row.updatedAt || row.updatedat || null
  };
}

async function getQrSettingsMap(db) {
  // Check payment_qr_configs first for active versioned QR
  const { rows: configRows } = await db.query(
    `SELECT * FROM payment_qr_configs ORDER BY isActive DESC, versionNumber DESC, id DESC`
  );

  const keys = [
    'paymentQrUrl',
    'paymentQrUpiId',
    'paymentQrMerchantName',
    'paymentQrInstructions',
    'paymentQrUpdatedAt'
  ];
  const { rows: settingRows } = await db.query(
    `SELECT key, value FROM hostelSettings WHERE key = ANY($1)`,
    [keys]
  );
  const map = {};
  settingRows.forEach(r => { map[r.key] = r.value; });

  // Backfill v1 from hostelSettings if payment_qr_configs empty and URL exists
  if (configRows.length === 0 && (map.paymentQrUrl || '').trim()) {
    const { rows: [seeded] } = await db.query(
      `INSERT INTO payment_qr_configs (versionNumber, qrImageUrl, upiId, merchantName, instructions, isActive, activatedAt, createdByName)
       VALUES (1, $1, $2, $3, $4, TRUE, CURRENT_TIMESTAMP, 'System Migration')
       RETURNING *`,
      [
        (map.paymentQrUrl || '').trim(),
        (map.paymentQrUpiId || '').trim(),
        (map.paymentQrMerchantName || 'Akshaya Deluxe Boys Hostel').trim(),
        (map.paymentQrInstructions || '').trim()
      ]
    );
    if (seeded) configRows.push(seeded);
  }

  const activeConfig = configRows.find(c => (c.isActive ?? c.isactive) === true) || null;
  if (activeConfig) {
    const formatted = formatQrConfigRow(activeConfig);
    return {
      qrConfigId: formatted.id,
      versionNumber: formatted.versionNumber,
      qrImageUrl: formatted.qrImageUrl,
      upiId: formatted.upiId,
      merchantName: formatted.merchantName,
      instructions: formatted.instructions || 'Scan the QR code using any UPI app, complete the payment, and upload your screenshot or PDF receipt below for admin verification.',
      activatedAt: formatted.activatedAt,
      updatedAt: formatted.updatedAt || map.paymentQrUpdatedAt || null,
      isActive: true,
      hasQr: Boolean(formatted.qrImageUrl)
    };
  }

  return {
    qrConfigId: null,
    versionNumber: null,
    qrImageUrl: '',
    upiId: (map.paymentQrUpiId || '').trim(),
    merchantName: (map.paymentQrMerchantName || 'Akshaya Deluxe Boys Hostel').trim(),
    instructions: (map.paymentQrInstructions || 'Scan the QR code using any UPI app, complete the payment, and upload your screenshot or PDF receipt below for admin verification.').trim(),
    activatedAt: null,
    updatedAt: map.paymentQrUpdatedAt || null,
    isActive: false,
    hasQr: false
  };
}

function formatQrSubmissionRow(row) {
  if (!row) return null;
  const status = row.status || 'PENDING_REVIEW';
  const rawBillingCycle = String(row.billingMonth || row.billingmonth || row.paymentBillingMonth || row.paymentbillingmonth || '').trim();
  const upperCycle = rawBillingCycle.toUpperCase();
  const paymentType = (!rawBillingCycle || upperCycle === 'ADMISSION' || upperCycle === 'ADVANCE_FEE' || upperCycle === 'ADVANCE FEE')
    ? 'Advance Fee'
    : 'Monthly Rent';
  let parsedCandidates = [];
  let parsedFlags = [];
  try {
    const rawC = row.ocrCandidates || row.ocrcandidates;
    if (rawC) parsedCandidates = typeof rawC === 'string' ? JSON.parse(rawC) : rawC;
  } catch (_) {}
  try {
    const rawF = row.fraudFlags || row.fraudflags;
    if (rawF) parsedFlags = typeof rawF === 'string' ? JSON.parse(rawF) : rawF;
  } catch (_) {}

  return {
    id: row.id,
    submissionNumber: row.submissionNumber || row.submissionnumber,
    qrConfigId: row.qrConfigId ?? row.qrconfigid ?? null,
    studentId: row.studentId ?? row.studentid,
    studentName: row.studentName || row.studentname || null,
    studentCustomId: row.studentCustomId || row.studentcustomid || null,
    phone: row.phone || null,
    roomNumber: row.roomNumber || row.roomnumber || null,
    bedNumber: row.bedNumber || row.bednumber || null,
    feeId: row.feeId ?? row.feeid ?? null,
    invoiceNumber: row.invoiceNumber || row.invoicenumber || null,
    billingMonth: rawBillingCycle || null,
    paymentType,
    isPendingReview: PENDING_PAYMENT_REVIEW_STATUSES.includes(status),
    feeStatus: row.feeStatus || row.feestatus || null,
    expectedAmount: row.expectedAmount != null ? parseFloat(row.expectedAmount) : (row.expectedamount != null ? parseFloat(row.expectedamount) : null),
    amountDue: row.amountDue != null ? parseFloat(row.amountDue) : (row.amountdue != null ? parseFloat(row.amountdue) : null),
    amountPaidOnInvoice: row.amountPaid != null ? parseFloat(row.amountPaid) : (row.amountpaid != null ? parseFloat(row.amountpaid) : null),
    amount: parseFloat(row.amount || 0),
    amountStatus: row.amountStatus || row.amountstatus || 'EXACT',
    paymentDate: row.paymentDate || row.paymentdate,
    referenceNumber: row.referenceNumber || row.referencenumber || null,
    utrNumber: row.utr_number || row.referenceNumber || row.referencenumber || null,
    normalizedUtr: row.normalizedUtr || row.normalizedutr || null,
    ocrExtractedUtr: row.ocrExtractedUtr || row.ocrextractedutr || null,
    ocrCandidates: Array.isArray(parsedCandidates) ? parsedCandidates : [],
    utrConfirmedByStudent: Boolean(row.utrConfirmedByStudent ?? row.utrconfirmedbystudent),
    receiptFileHash: row.receiptFileHash || row.receiptfilehash || null,
    fileHash: row.file_hash || row.receiptFileHash || row.receiptfilehash || null,
    isDuplicateFile: Boolean(row.is_duplicate_file),
    bankVerified: Boolean(row.bankVerified ?? row.bankverified),
    fraudFlags: Array.isArray(parsedFlags) ? parsedFlags : [],
    notes: row.notes || null,
    receiptUrl: row.receiptUrl || row.receipturl,
    status,
    statusLabel: QR_STATUS_LABELS[status] || row.statusLabel || row.statuslabel || status,
    adminRemarks: row.adminRemarks || row.adminremarks || null,
    reviewedBy: row.reviewedBy || row.reviewedby || null,
    reviewedById: row.reviewedById ?? row.reviewedbyid ?? null,
    reviewedAt: row.reviewedAt || row.reviewedat || null,
    officialReceiptNumber: row.officialReceiptNumber || row.officialreceiptnumber || null,
    submittedAt: row.submittedAt || row.submittedat || row.createdAt || row.createdat
  };
}

/**
 * GET /api/payments/qr
 * Fetch currently active Admin QR code & UPI details (Admin & Student)
 */
async function getActivePaymentQr(req, res) {
  try {
    const db = await getDb();
    const qr = await getQrSettingsMap(db);
    res.status(200).json({ success: true, qr });
  } catch (err) {
    console.error('Get Active Payment QR Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * GET /api/payments/admin/qr/history
 * Admin retrieves all QR versions with activation/deactivation audit dates
 */
async function getAdminQrHistory(req, res) {
  try {
    const db = await getDb();
    const qr = await getQrSettingsMap(db);
    const { rows } = await db.query(
      `SELECT q.*, COUNT(s.id) AS "linkedSubmissionsCount"
       FROM payment_qr_configs q
       LEFT JOIN qr_payment_submissions s ON s.qrConfigId = q.id
       GROUP BY q.id
       ORDER BY q.versionNumber DESC, q.id DESC`
    );
    const history = rows.map(r => ({
      ...formatQrConfigRow(r),
      linkedSubmissionsCount: parseInt(r.linkedSubmissionsCount || r.linkedsubmissionscount || 0, 10)
    }));
    res.status(200).json({ success: true, qr, history });
  } catch (err) {
    console.error('Get Admin QR History Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * POST /api/payments/admin/qr  &  PUT /api/payments/admin/qr
 * Admin uploads, replaces, or edits QR code details (versioned in PostgreSQL + Cloudinary)
 */
async function upsertAdminPaymentQr(req, res) {
  try {
    const db = await getDb();
    const currentQr = await getQrSettingsMap(db);
    const adminName = req.user.name || req.user.username || req.user.email || 'Hostel Admin';

    let newQrUrl = null;
    if (req.file) {
      const ext = path.extname(req.file.originalname || '').toLowerCase();
      const isImageMime = /^image\/(jpeg|jpg|png|webp|gif)$/i.test(req.file.mimetype || '');
      const isImageExt = /\.(jpeg|jpg|png|webp)$/.test(ext);
      if (!isImageMime || !isImageExt) {
        removeLocalTempFile(req.file);
        return res.status(400).json({ success: false, message: 'QR code must be a valid image file (PNG, JPG, JPEG).' });
      }
      await syncReqFilesToCloudinary(req);
      newQrUrl = toStoredFileUrl(req.file);
    }

    if (req.method === 'POST' && !newQrUrl && !currentQr.hasQr) {
      return res.status(400).json({ success: false, message: 'Please select a QR code image file to upload.' });
    }

    const upiId = req.body.upiId !== undefined ? String(req.body.upiId).trim() : currentQr.upiId;
    const merchantName = req.body.merchantName !== undefined
      ? (String(req.body.merchantName).trim() || 'Akshaya Deluxe Boys Hostel')
      : (currentQr.merchantName || 'Akshaya Deluxe Boys Hostel');
    const instructions = req.body.instructions !== undefined
      ? String(req.body.instructions).trim()
      : (currentQr.instructions || '');

    if (newQrUrl) {
      // Versioned replacement: deactivate previous active QR versions (preserving history & audit trail)
      const { rows: [maxRow] } = await db.query('SELECT COALESCE(MAX(versionNumber), 0) AS maxv FROM payment_qr_configs');
      const nextVersion = parseInt(maxRow?.maxv || 0, 10) + 1;

      await db.query(
        `UPDATE payment_qr_configs
         SET isActive = FALSE, deactivatedAt = COALESCE(deactivatedAt, CURRENT_TIMESTAMP), updatedAt = CURRENT_TIMESTAMP
         WHERE isActive = TRUE`
      );

      const { rows: [insertedQr] } = await db.query(
        `INSERT INTO payment_qr_configs (versionNumber, qrImageUrl, upiId, merchantName, instructions, isActive, activatedAt, createdBy, createdByName)
         VALUES ($1, $2, $3, $4, $5, TRUE, CURRENT_TIMESTAMP, $6, $7)
         RETURNING *`,
        [nextVersion, newQrUrl, upiId, merchantName, instructions, req.user.id, adminName]
      );
      await syncActiveQrToSettings(db, insertedQr);
    } else if (currentQr.qrConfigId) {
      const { rows: [updatedQr] } = await db.query(
        `UPDATE payment_qr_configs
         SET upiId = $1, merchantName = $2, instructions = $3, updatedAt = CURRENT_TIMESTAMP
         WHERE id = $4
         RETURNING *`,
        [upiId, merchantName, instructions, currentQr.qrConfigId]
      );
      await syncActiveQrToSettings(db, updatedQr);
    } else {
      await upsertHostelSetting(db, 'paymentQrUpiId', upiId);
      await upsertHostelSetting(db, 'paymentQrMerchantName', merchantName);
      await upsertHostelSetting(db, 'paymentQrInstructions', instructions);
      await upsertHostelSetting(db, 'paymentQrUpdatedAt', new Date().toISOString());
    }

    const qr = await getQrSettingsMap(db);
    try {
      broadcastAdminEvent('qr_updated', qr);
    } catch (_) {}

    res.status(200).json({
      success: true,
      message: newQrUrl
        ? `Payment QR code v${qr.versionNumber} uploaded and activated. Previous QR versions archived.`
        : 'Payment QR details updated successfully.',
      qr
    });
  } catch (err) {
    removeLocalTempFile(req.file);
    console.error('Upsert Admin Payment QR Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * PATCH /api/payments/admin/qr/:id/toggle
 * Activate or deactivate a specific QR code version
 */
async function toggleAdminQrVersion(req, res) {
  try {
    const db = await getDb();
    const qrId = parseInt(req.params.id, 10);
    if (!Number.isInteger(qrId) || qrId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid QR config ID.' });
    }

    const { rows: [target] } = await db.query('SELECT * FROM payment_qr_configs WHERE id = $1', [qrId]);
    if (!target) {
      return res.status(404).json({ success: false, message: 'QR configuration not found.' });
    }

    const wantActive = req.body.isActive !== undefined
      ? Boolean(req.body.isActive === true || req.body.isActive === 'true')
      : !(target.isActive ?? target.isactive);

    if (wantActive) {
      await db.query(
        `UPDATE payment_qr_configs
         SET isActive = FALSE, deactivatedAt = COALESCE(deactivatedAt, CURRENT_TIMESTAMP), updatedAt = CURRENT_TIMESTAMP
         WHERE isActive = TRUE AND id <> $1`,
        [qrId]
      );
      const { rows: [activated] } = await db.query(
        `UPDATE payment_qr_configs
         SET isActive = TRUE, activatedAt = CURRENT_TIMESTAMP, deactivatedAt = NULL, updatedAt = CURRENT_TIMESTAMP
         WHERE id = $1 RETURNING *`,
        [qrId]
      );
      await syncActiveQrToSettings(db, activated);
    } else {
      await db.query(
        `UPDATE payment_qr_configs
         SET isActive = FALSE, deactivatedAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [qrId]
      );
      const { rows: [remainingActive] } = await db.query(
        `SELECT * FROM payment_qr_configs WHERE isActive = TRUE ORDER BY versionNumber DESC LIMIT 1`
      );
      await syncActiveQrToSettings(db, remainingActive || null);
    }

    const qr = await getQrSettingsMap(db);
    try { broadcastAdminEvent('qr_updated', qr); } catch (_) {}

    res.status(200).json({
      success: true,
      message: wantActive ? `QR v${target.versionnumber || target.versionNumber} activated.` : `QR v${target.versionnumber || target.versionNumber} deactivated.`,
      qr
    });
  } catch (err) {
    console.error('Toggle Admin QR Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * DELETE /api/payments/admin/qr & DELETE /api/payments/admin/qr/:id
 * Deactivates active QR or removes unreferenced QR version cleanly while preserving audit history
 */
async function deleteAdminPaymentQr(req, res) {
  try {
    const db = await getDb();
    const targetId = req.params.id ? parseInt(req.params.id, 10) : null;

    if (targetId) {
      const { rows: [target] } = await db.query('SELECT * FROM payment_qr_configs WHERE id = $1', [targetId]);
      if (!target) {
        return res.status(404).json({ success: false, message: 'QR version not found.' });
      }
      const { rows: [refCountRow] } = await db.query(
        'SELECT COUNT(*) AS cnt FROM qr_payment_submissions WHERE qrConfigId = $1',
        [targetId]
      );
      if (parseInt(refCountRow?.cnt || 0, 10) > 0) {
        // Soft-deactivate so historical payments keep audit trail
        await db.query(
          `UPDATE payment_qr_configs SET isActive = FALSE, deactivatedAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
          [targetId]
        );
      } else {
        const imgUrl = target.qrImageUrl || target.qrimageurl;
        await db.query('DELETE FROM payment_qr_configs WHERE id = $1', [targetId]);
        if (imgUrl) await deleteFile(imgUrl).catch(() => {});
      }
    } else {
      const currentQr = await getQrSettingsMap(db);
      if (currentQr.qrConfigId) {
        const { rows: [refCountRow] } = await db.query(
          'SELECT COUNT(*) AS cnt FROM qr_payment_submissions WHERE qrConfigId = $1',
          [currentQr.qrConfigId]
        );
        if (parseInt(refCountRow?.cnt || 0, 10) > 0) {
          await db.query(
            `UPDATE payment_qr_configs SET isActive = FALSE, deactivatedAt = CURRENT_TIMESTAMP, updatedAt = CURRENT_TIMESTAMP WHERE id = $1`,
            [currentQr.qrConfigId]
          );
        } else {
          await db.query('DELETE FROM payment_qr_configs WHERE id = $1', [currentQr.qrConfigId]);
          if (currentQr.qrImageUrl) await deleteFile(currentQr.qrImageUrl).catch(() => {});
        }
      } else if (currentQr.qrImageUrl) {
        await deleteFile(currentQr.qrImageUrl).catch(() => {});
      }
    }

    const { rows: [remainingActive] } = await db.query(
      `SELECT * FROM payment_qr_configs WHERE isActive = TRUE ORDER BY versionNumber DESC LIMIT 1`
    );
    await syncActiveQrToSettings(db, remainingActive || null);

    const qr = await getQrSettingsMap(db);
    try {
      broadcastAdminEvent('qr_updated', qr);
    } catch (_) {}

    res.status(200).json({
      success: true,
      message: 'Payment QR code deactivated/removed successfully.',
      qr
    });
  } catch (err) {
    console.error('Delete Admin Payment QR Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * POST /api/payments/qr/submit
 * Student uploads screenshot / PDF receipt + confirmed UTR -> strictly UNDER_REVIEW
 * Enforces fraud checks: duplicate UTR, reused screenshot hash, invoice ownership, amount eligibility
 */
async function submitQrPaymentReceipt(req, res) {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'Please upload your payment screenshot or receipt (JPG, PNG, or PDF).' });
    }

    const db = await getDb();

    // Compute SHA-256 hash BEFORE Cloudinary sync deletes/replaces local temp file
    const receiptFileHash = computeLocalFileHash(req.file);

    // 1. Always derive student identity strictly from authenticated session
    const { rows: sRows } = await db.query(
      `SELECT s.*, rm.roomNumber, b.bedNumber
       FROM students s
       LEFT JOIN rooms rm ON s.roomId = rm.id
       LEFT JOIN beds b ON s.bedId = b.id
       WHERE s.userId = $1`,
      [req.user.id]
    );
    const student = sRows[0];
    if (!student) {
      removeLocalTempFile(req.file);
      return res.status(404).json({ success: false, message: 'Student profile not found.' });
    }

    // 2. Validate payment amount
    const amount = parseFloat(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      removeLocalTempFile(req.file);
      return res.status(400).json({ success: false, message: 'Valid positive payment amount is required.' });
    }

    // 3. Validate payment date
    let paymentDateStr = new Date().toISOString().split('T')[0];
    if (req.body.paymentDate && String(req.body.paymentDate).trim()) {
      const parsedDt = new Date(String(req.body.paymentDate).trim());
      if (Number.isNaN(parsedDt.getTime())) {
        removeLocalTempFile(req.file);
        return res.status(400).json({ success: false, message: 'Invalid payment date provided.' });
      }
      paymentDateStr = parsedDt.toISOString().split('T')[0];
    }

    // 4. Validate Transaction ID / UTR & confirmation
    const rawUtrInput = req.body.referenceNumber ?? req.body.utr ?? '';
    const utrCheck = normalizeAndValidateUtr(rawUtrInput);
    if (!utrCheck.valid) {
      removeLocalTempFile(req.file);
      return res.status(400).json({
        success: false,
        message: utrCheck.message
      });
    }
    const normUtr = utrCheck.utr;
    const referenceNumber = normUtr;

    if (req.body.utrConfirmed === 'false' || req.body.utrConfirmed === false) {
      removeLocalTempFile(req.file);
      return res.status(400).json({
        success: false,
        message: 'Please review and confirm your Transaction ID / UTR before submitting.'
      });
    }

    const ocrExtractedUtr = req.body.ocrExtractedUtr ? String(req.body.ocrExtractedUtr).trim() : null;
    let ocrCandidatesJson = null;
    if (req.body.ocrCandidates) {
      try {
        const parsed = typeof req.body.ocrCandidates === 'string' ? JSON.parse(req.body.ocrCandidates) : req.body.ocrCandidates;
        if (Array.isArray(parsed)) ocrCandidatesJson = JSON.stringify(parsed.slice(0, 10));
      } catch (_) {}
    }

    // Check optional submissionId if student is updating their own existing mutable submission
    let updateSubId = null;
    let existingMutableSub = null;
    if (req.body.submissionId !== undefined && req.body.submissionId !== null && String(req.body.submissionId).trim() !== '') {
      updateSubId = parseInt(req.body.submissionId, 10);
      if (!Number.isInteger(updateSubId) || updateSubId <= 0) {
        removeLocalTempFile(req.file);
        return res.status(400).json({ success: false, message: 'Invalid submission ID.' });
      }
      const { rows: exRows } = await db.query(
        'SELECT * FROM qr_payment_submissions WHERE id = $1 AND studentId = $2',
        [updateSubId, student.id]
      );
      existingMutableSub = exRows[0] || null;
      if (!existingMutableSub) {
        removeLocalTempFile(req.file);
        return res.status(404).json({ success: false, message: 'Original payment submission was not found for your account.' });
      }
      const exStatus = String(existingMutableSub.status || '').toUpperCase();
      if (!['PENDING_REVIEW', 'UNDER_REVIEW', 'VERIFICATION_REQUIRED', 'REUPLOAD_REQUIRED'].includes(exStatus)) {
        removeLocalTempFile(req.file);
        return res.status(409).json({
          success: false,
          message: 'This payment submission can no longer be modified.'
        });
      }
    }

    // 5. Global UTR Uniqueness Check (across ALL students & ALL statuses including rejected)
    const activeConflict = await findGlobalUtrConflict(db, normUtr, student.id, updateSubId);
    if (activeConflict.conflict) {
      removeLocalTempFile(req.file);
      const parsedFeeId = req.body.feeId ? parseInt(req.body.feeId, 10) : null;
      await logDuplicateUtrAttempt(db, {
        submissionId: updateSubId,
        feeId: Number.isInteger(parsedFeeId) && parsedFeeId > 0 ? parsedFeeId : null,
        studentId: student.id,
        attemptedUtr: normUtr,
        conflictSubmissionId: activeConflict.conflictSubmissionId,
        action: 'DUPLICATE_UTR_BLOCKED',
        remarks: `Blocked duplicate UTR submission (${normUtr}): ${activeConflict.message}`
      });
      return res.status(409).json({
        success: false,
        message: activeConflict.message
      });
    }

    // 6. Duplicate File Detection via SHA-256 bytes hash (non-blocking: flags for admin review)
    let isDuplicateFile = false;
    let duplicateFileMatch = null;
    if (receiptFileHash) {
      const { rows: dupHashRows } = await db.query(
        `SELECT id, submissionNumber, status FROM qr_payment_submissions
         WHERE ($2::int IS NULL OR id <> $2)
           AND (file_hash = $1 OR receiptFileHash = $1)
         ORDER BY id ASC
         LIMIT 1`,
        [receiptFileHash, updateSubId]
      );
      if (dupHashRows[0]) {
        isDuplicateFile = true;
        duplicateFileMatch = dupHashRows[0];
      }
    }

    // 7. Validate invoice ownership & amount eligibility
    let feeId = req.body.feeId ? parseInt(req.body.feeId, 10) : null;
    if (req.body.feeId && (!Number.isInteger(feeId) || feeId <= 0)) {
      removeLocalTempFile(req.file);
      return res.status(400).json({ success: false, message: 'Invalid invoice fee ID.' });
    }

    let billingMonth = req.body.billingMonth ? String(req.body.billingMonth).trim() : null;
    let feeRow = null;

    if (feeId) {
      const { rows: fRows } = await db.query(
        'SELECT * FROM payments WHERE id = $1 AND studentId = $2',
        [feeId, student.id]
      );
      feeRow = fRows[0];
      if (!feeRow) {
        removeLocalTempFile(req.file);
        return res.status(404).json({ success: false, message: 'Selected fee invoice was not found for your account.' });
      }
      if (!billingMonth) {
        billingMonth = feeRow.billingMonth || feeRow.billingmonth;
      }
    } else if (billingMonth) {
      const { rows: fRows } = await db.query(
        'SELECT * FROM payments WHERE studentId = $1 AND billingMonth = $2 LIMIT 1',
        [student.id, billingMonth]
      );
      if (fRows[0]) {
        feeRow = fRows[0];
        feeId = feeRow.id;
      }
    }

    const fraudFlags = [];
    let expectedAmount = amount;
    let amountStatus = 'EXACT';

    if (feeRow) {
      const curFeeStatus = (feeRow.status || '').toLowerCase();
      if (curFeeStatus === 'paid') {
        removeLocalTempFile(req.file);
        return res.status(409).json({ success: false, message: 'This invoice is already marked as Paid. Duplicate submission is not allowed.' });
      }
      const due = parseFloat(feeRow.amountDue || feeRow.amountdue || 0);
      const late = parseFloat(feeRow.lateFee || feeRow.latefee || 0);
      const paid = parseFloat(feeRow.amountPaid || feeRow.amountpaid || 0);
      expectedAmount = Math.max(0, (due + late) - paid);

      if (amount > expectedAmount + 0.01) {
        removeLocalTempFile(req.file);
        return res.status(400).json({
          success: false,
          message: `Claimed amount (₹${amount.toLocaleString('en-IN')}) exceeds the invoice remaining balance (₹${expectedAmount.toLocaleString('en-IN')}).`
        });
      }

      if (amount < expectedAmount - 0.01) {
        amountStatus = 'UNDERPAYMENT';
        fraudFlags.push(`UNDERPAYMENT: Claimed ₹${amount} vs expected balance ₹${expectedAmount}`);
      }

      const { rows: dupRows } = await db.query(
        `SELECT id, submissionNumber FROM qr_payment_submissions
         WHERE studentId = $1 AND feeId = $2 AND status IN ('PENDING_REVIEW', 'UNDER_REVIEW', 'VERIFICATION_REQUIRED')
           AND ($3::int IS NULL OR id <> $3)
         LIMIT 1`,
        [student.id, feeId, updateSubId]
      );
      if (dupRows[0]) {
        removeLocalTempFile(req.file);
        return res.status(409).json({
          success: false,
          message: `A payment receipt (${dupRows[0].submissionnumber || dupRows[0].submissionNumber}) for this invoice is already awaiting admin verification.`
        });
      }
    } else if (billingMonth) {
      const { rows: dupMonthRows } = await db.query(
        `SELECT id, submissionNumber FROM qr_payment_submissions
         WHERE studentId = $1 AND billingMonth = $2 AND status IN ('PENDING_REVIEW', 'UNDER_REVIEW', 'VERIFICATION_REQUIRED')
           AND ($3::int IS NULL OR id <> $3)
         LIMIT 1`,
        [student.id, billingMonth, updateSubId]
      );
      if (dupMonthRows[0]) {
        removeLocalTempFile(req.file);
        return res.status(409).json({
          success: false,
          message: `A payment receipt (${dupMonthRows[0].submissionnumber || dupMonthRows[0].submissionNumber}) for ${billingMonth} is already awaiting admin verification.`
        });
      }
    }

    if (ocrExtractedUtr && normalizeUtr(ocrExtractedUtr) !== normUtr) {
      fraudFlags.push(`UTR_MODIFIED_BY_STUDENT: OCR extracted "${ocrExtractedUtr}", confirmed "${referenceNumber}"`);
    }

    // Flag duplicate file hash clearly for admin review (non-blocking)
    if (isDuplicateFile && duplicateFileMatch) {
      fraudFlags.push(
        `DUPLICATE_FILE: Uploaded receipt file matches earlier submission ${duplicateFileMatch.submissionnumber || duplicateFileMatch.submissionNumber} (${duplicateFileMatch.status})`
      );
    }

    // 8. Upload proof securely via Cloudinary (with local disk fallback)
    await syncReqFilesToCloudinary(req);
    const receiptUrl = toStoredFileUrl(req.file);

    const activeQr = await getQrSettingsMap(db);
    const now = new Date();
    const submissionNumber = `QR-${now.getFullYear()}-${String(Date.now()).slice(-6)}${Math.floor(10 + Math.random() * 89)}`;
    const notes = req.body.notes ? String(req.body.notes).trim() : null;

    // Strict backend-enforced initial status (never accept approved/verified/paid status from student request)
    const enforcedStatus = 'PENDING_REVIEW';
    const enforcedLabel = QR_STATUS_LABELS.PENDING_REVIEW;

    let insertedRows;
    try {
      if (updateSubId && existingMutableSub) {
        const updateRes = await db.query(
          `UPDATE qr_payment_submissions
           SET qrConfigId = $1,
               feeId = $2,
               billingMonth = $3,
               expectedAmount = $4,
               amount = $5,
               amountStatus = $6,
               paymentDate = $7,
               referenceNumber = $8,
               normalizedUtr = $9,
               utr_number = $10,
               ocrExtractedUtr = $11,
               ocrCandidates = $12,
               utrConfirmedByStudent = TRUE,
               receiptFileHash = $13,
               file_hash = $14,
               is_duplicate_file = $15,
               fraudFlags = $16,
               notes = $17,
               receiptUrl = $18,
               status = $19,
               statusLabel = $20,
               submittedAt = CURRENT_TIMESTAMP,
               updatedAt = CURRENT_TIMESTAMP
           WHERE id = $21 AND studentId = $22
           RETURNING *`,
          [
            activeQr.qrConfigId || null,
            feeId,
            billingMonth,
            expectedAmount,
            amount,
            amountStatus,
            paymentDateStr,
            referenceNumber,
            normUtr,
            normUtr,
            ocrExtractedUtr,
            ocrCandidatesJson,
            receiptFileHash,
            receiptFileHash,
            isDuplicateFile,
            fraudFlags.length ? JSON.stringify(fraudFlags) : null,
            notes,
            receiptUrl,
            enforcedStatus,
            enforcedLabel,
            updateSubId,
            student.id
          ]
        );
        insertedRows = updateRes.rows;
      } else {
        const insertRes = await db.query(
          `INSERT INTO qr_payment_submissions
            (submissionNumber, qrConfigId, studentId, feeId, billingMonth, expectedAmount, amount, amountStatus, paymentDate,
             referenceNumber, normalizedUtr, utr_number, ocrExtractedUtr, ocrCandidates, utrConfirmedByStudent,
             receiptFileHash, file_hash, is_duplicate_file, fraudFlags, notes, receiptUrl, status, statusLabel,
             submittedAt, createdAt, updatedAt)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, TRUE, $15, $16, $17, $18, $19, $20, $21, $22,
                   CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           RETURNING *`,
          [
            submissionNumber,
            activeQr.qrConfigId || null,
            student.id,
            feeId,
            billingMonth,
            expectedAmount,
            amount,
            amountStatus,
            paymentDateStr,
            referenceNumber,
            normUtr,
            normUtr,
            ocrExtractedUtr,
            ocrCandidatesJson,
            receiptFileHash,
            receiptFileHash,
            isDuplicateFile,
            fraudFlags.length ? JSON.stringify(fraudFlags) : null,
            notes,
            receiptUrl,
            enforcedStatus,
            enforcedLabel
          ]
        );
        insertedRows = insertRes.rows;
      }
    } catch (insertErr) {
      if (insertErr && insertErr.code === '23505') {
        removeLocalTempFile(req.file);
        if (receiptUrl) await deleteFile(receiptUrl).catch(() => {});
        const raceConflict = await findGlobalUtrConflict(db, normUtr, student.id, updateSubId).catch(() => ({
          conflict: true,
          conflictSubmissionId: null,
          message: UTR_MESSAGES.OTHER_STUDENT_CONFLICT
        }));
        await logDuplicateUtrAttempt(db, {
          submissionId: updateSubId,
          feeId,
          studentId: student.id,
          attemptedUtr: normUtr,
          conflictSubmissionId: raceConflict.conflictSubmissionId,
          action: 'DUPLICATE_UTR_RACE_BLOCKED',
          remarks: `Blocked concurrent duplicate UTR (${normUtr}) via DB unique constraint`
        });
        return res.status(409).json({
          success: false,
          message: raceConflict.message || UTR_MESSAGES.OTHER_STUDENT_CONFLICT
        });
      }
      throw insertErr;
    }

    const inserted = insertedRows[0];
    if (updateSubId && existingMutableSub && existingMutableSub.receipturl && existingMutableSub.receipturl !== receiptUrl) {
      await deleteFile(existingMutableSub.receipturl).catch(() => {});
    }

    await db.query(
      `INSERT INTO payment_verification_logs (submissionId, feeId, studentId, previousStatus, newStatus, action, remarks)
       VALUES ($1, $2, $3, $4, 'PENDING_REVIEW', $5, $6)`,
      [
        inserted.id,
        feeId,
        student.id,
        existingMutableSub ? existingMutableSub.status : null,
        existingMutableSub ? 'RESUBMITTED' : 'SUBMITTED',
        `Student confirmed UTR ${referenceNumber}${ocrExtractedUtr ? ' (OCR: ' + ocrExtractedUtr + ')' : ''}`
      ]
    ).catch(() => {});

    const submission = formatQrSubmissionRow({
      ...inserted,
      studentName: student.studentName || student.studentname,
      studentCustomId: student.studentCustomId || student.studentcustomid,
      phone: student.phone,
      roomNumber: student.roomNumber || student.roomnumber,
      bedNumber: student.bedNumber || student.bednumber,
      invoiceNumber: feeRow ? (feeRow.invoiceNumber || feeRow.invoicenumber) : null
    });

    // Notify Admin & Student + Broadcast SSE
    try {
      await createNotification({
        targetRole: 'admin',
        type: 'qr_payment_submitted',
        title: `New QR Receipt Submitted: ₹${amount.toLocaleString('en-IN')}`,
        message: `${submission.studentName || 'Student'} submitted UTR ${referenceNumber} (${submissionNumber}) for ${billingMonth || 'Hostel Fee'} — waiting bank/UPI verification.`,
        category: 'payment',
        channel: 'in_app',
        studentId: student.id
      });
      await createNotification({
        targetRole: 'student',
        userId: req.user.id,
        studentId: student.id,
        type: 'payment_under_review',
        title: 'Payment Proof Submitted – Pending Admin Review',
        message: `Your payment proof (${submissionNumber}, UTR: ${referenceNumber}) for ₹${amount.toLocaleString('en-IN')} is currently under review by the administration.`,
        category: 'payment',
        channel: 'in_app'
      });
    } catch (_) {}

    try {
      broadcastAdminEvent('qr_payment_submitted', submission);
    } catch (_) {}

    res.status(201).json({
      success: true,
      message: 'Your payment proof has been submitted successfully and is currently under review by the administration. Your payment will be confirmed once the admin verifies and approves it.',
      submission
    });
  } catch (err) {
    removeLocalTempFile(req.file);
    if (err && err.code === '23505') {
      return res.status(409).json({
        success: false,
        message: 'Duplicate Transaction ID / UTR detected. This transaction reference is already pending or verified.'
      });
    }
    console.error('Submit QR Payment Receipt Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * GET /api/payments/qr/my
 * Student retrieves their submitted QR payment receipts and verification statuses
 */
async function getMyQrSubmissions(req, res) {
  try {
    const db = await getDb();
    const { rows: sRows } = await db.query('SELECT id FROM students WHERE userId = $1', [req.user.id]);
    const student = sRows[0];
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student profile not found.' });
    }

    const { rows } = await db.query(
      `SELECT qs.*, p.invoiceNumber AS "invoiceNumber", p.billingMonth AS "paymentBillingMonth", p.status AS "feeStatus"
       FROM qr_payment_submissions qs
       LEFT JOIN payments p ON qs.feeId = p.id
       WHERE qs.studentId = $1
       ORDER BY qs.submittedAt DESC, qs.id DESC`,
      [student.id]
    );

    res.status(200).json({
      success: true,
      submissions: rows.map(formatQrSubmissionRow)
    });
  } catch (err) {
    console.error('Get My QR Submissions Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * GET /api/payments/admin/qr-submissions
 * Admin fetches all submitted student receipts with verification logs, filters & stats
 */
async function getAdminQrSubmissions(req, res) {
  try {
    const { status, search } = req.query;
    const db = await getDb();

    let whereConditions = [];
    const params = [];
    let paramIdx = 1;

    if (status && status !== 'all') {
      const upperStatus = String(status).trim().toUpperCase();
      if (upperStatus === 'PENDING_REVIEWS') {
        whereConditions.push(`qs.status IN ('PENDING_REVIEW', 'UNDER_REVIEW', 'VERIFICATION_REQUIRED')`);
      } else if (upperStatus === 'PENDING_REVIEW') {
        whereConditions.push(`qs.status IN ('PENDING_REVIEW', 'UNDER_REVIEW')`);
      } else if (upperStatus === 'APPROVED') {
        whereConditions.push(`qs.status IN ('APPROVED', 'VERIFIED')`);
      } else {
        whereConditions.push(`qs.status = $${paramIdx++}`);
        params.push(upperStatus);
      }
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      whereConditions.push(`(
        s.studentName ILIKE $${paramIdx} OR
        s.studentCustomId ILIKE $${paramIdx} OR
        s.phone ILIKE $${paramIdx} OR
        qs.submissionNumber ILIKE $${paramIdx} OR
        qs.referenceNumber ILIKE $${paramIdx} OR
        qs.ocrExtractedUtr ILIKE $${paramIdx} OR
        qs.officialReceiptNumber ILIKE $${paramIdx} OR
        p.invoiceNumber ILIKE $${paramIdx}
      )`);
      params.push(q);
      paramIdx++;
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    const { rows } = await db.query(
      `SELECT qs.*, s.studentName, s.studentCustomId, s.phone,
              rm.roomNumber, b.bedNumber,
              p.invoiceNumber, p.amountDue, p.amountPaid, p.status AS "feeStatus"
       FROM qr_payment_submissions qs
       JOIN students s ON qs.studentId = s.id
       LEFT JOIN rooms rm ON s.roomId = rm.id
       LEFT JOIN beds b ON s.bedId = b.id
       LEFT JOIN payments p ON qs.feeId = p.id
       ${whereClause}
       ORDER BY
         CASE qs.status
           WHEN 'PENDING_REVIEW' THEN 0
           WHEN 'UNDER_REVIEW' THEN 0
           WHEN 'VERIFICATION_REQUIRED' THEN 1
           WHEN 'REUPLOAD_REQUIRED' THEN 2
           WHEN 'REJECTED' THEN 3
           ELSE 4
         END,
         qs.submittedAt DESC,
         qs.id DESC`,
      params
    );

    const { rows: summaryRows } = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('PENDING_REVIEW', 'UNDER_REVIEW', 'VERIFICATION_REQUIRED')) AS pendingreviewcount,
         COUNT(*) FILTER (WHERE status IN ('PENDING_REVIEW', 'UNDER_REVIEW')) AS underreviewcount,
         COUNT(*) FILTER (WHERE status = 'VERIFICATION_REQUIRED') AS verreqcount,
         COUNT(*) FILTER (WHERE status IN ('APPROVED', 'VERIFIED')) AS approvedcount,
         COUNT(*) FILTER (WHERE status = 'REJECTED') AS rejectedcount,
         COUNT(*) FILTER (WHERE status = 'REUPLOAD_REQUIRED') AS reuploadcount,
         COALESCE(SUM(amount) FILTER (WHERE status IN ('PENDING_REVIEW', 'UNDER_REVIEW', 'VERIFICATION_REQUIRED')), 0) AS pendingamount
       FROM qr_payment_submissions`
    );
    const sum = summaryRows[0] || {};
    const activeQr = await getQrSettingsMap(db);

    const subIds = rows.map(r => r.id);
    const logsBySub = {};
    if (subIds.length > 0) {
      const { rows: logRows } = await db.query(
        `SELECT * FROM payment_verification_logs WHERE submissionId = ANY($1) ORDER BY createdAt DESC, id DESC`,
        [subIds]
      );
      logRows.forEach(l => {
        const sid = l.submissionId ?? l.submissionid;
        if (!logsBySub[sid]) logsBySub[sid] = [];
        logsBySub[sid].push({
          id: l.id,
          previousStatus: l.previousStatus || l.previousstatus,
          newStatus: l.newStatus || l.newstatus,
          action: l.action,
          adminName: l.adminName || l.adminname,
          bankVerified: Boolean(l.bankVerified ?? l.bankverified),
          remarks: l.remarks,
          createdAt: l.createdAt || l.createdat
        });
      });
    }

    res.status(200).json({
      success: true,
      submissions: rows.map(r => ({
        ...formatQrSubmissionRow(r),
        verificationLogs: logsBySub[r.id] || []
      })),
      summary: {
        pendingReviewCount: parseInt(sum.pendingreviewcount || 0, 10),
        underReviewCount: parseInt(sum.underreviewcount || 0, 10),
        verificationRequiredCount: parseInt(sum.verreqcount || 0, 10),
        approvedCount: parseInt(sum.approvedcount || 0, 10),
        rejectedCount: parseInt(sum.rejectedcount || 0, 10),
        reuploadRequiredCount: parseInt(sum.reuploadcount || 0, 10),
        pendingAmount: parseFloat(sum.pendingamount || 0)
      },
      activeQr
    });
  } catch (err) {
    console.error('Get Admin QR Submissions Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * POST /api/payments/admin/qr-submissions/:id/review
 * Admin verifies uploaded receipt:
 * APPROVE | VERIFICATION_REQUIRED | REQUEST_REUPLOAD | REJECT
 */
async function reviewQrPaymentSubmission(req, res) {
  const db = await getDb();
  let client = null;
  try {
    const subId = parseInt(req.params.id, 10);
    if (!Number.isInteger(subId) || subId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid submission ID.' });
    }

    const action = String(req.body.action || '').trim().toUpperCase();
    if (!['APPROVE', 'VERIFICATION_REQUIRED', 'REJECT', 'REQUEST_REUPLOAD'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid action. Use APPROVE, VERIFICATION_REQUIRED, REJECT, or REQUEST_REUPLOAD.'
      });
    }

    const bankVerified = Boolean(req.body.bankVerified === true || req.body.bankVerified === 'true');
    if (action === 'APPROVE' && !bankVerified) {
      return res.status(400).json({
        success: false,
        message: 'Before approving payment, admin must confirm that the actual bank/UPI transaction and UTR were checked.'
      });
    }

    const rawRemarks = req.body.remarks != null ? String(req.body.remarks).trim() : '';
    if (action === 'REJECT' && !rawRemarks) {
      return res.status(400).json({
        success: false,
        message: 'A rejection reason is required when rejecting a payment submission.'
      });
    }
    const reviewerName = req.user.name || req.user.username || req.user.email || 'Hostel Admin';

    client = await db.connect();
    await client.query('BEGIN');

    const { rows: subRows } = await client.query(
      `SELECT qs.*, s.userId AS "studentUserId", s.studentName, s.studentCustomId, s.phone, u.email AS "studentEmail",
              s.collegeName, s.monthlyRent, rm.roomNumber, rm.floor, b.bedNumber
       FROM qr_payment_submissions qs
       JOIN students s ON qs.studentId = s.id
       LEFT JOIN rooms rm ON s.roomId = rm.id
       LEFT JOIN beds b ON s.bedId = b.id
       LEFT JOIN users u ON s.userId = u.id
       WHERE qs.id = $1
       FOR UPDATE OF qs`,
      [subId]
    );
    const sub = subRows[0];
    if (!sub) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'QR payment submission not found.' });
    }

    const previousStatus = sub.status;
    if (previousStatus === 'APPROVED') {
      await client.query('ROLLBACK');
      return res.status(409).json({
        success: false,
        message: `This payment receipt is already approved and receipted (${sub.officialReceiptNumber || sub.officialreceiptnumber}). Verified records cannot be modified.`
      });
    }

    const studentId = sub.studentId ?? sub.studentid;
    const studentUserId = sub.studentUserId ?? sub.studentuserid;
    const submissionNumber = sub.submissionNumber || sub.submissionnumber;
    const payAmt = parseFloat(sub.amount || 0);

    if (action === 'REJECT' || action === 'REQUEST_REUPLOAD' || action === 'VERIFICATION_REQUIRED') {
      const nextStatus = action === 'REJECT'
        ? 'REJECTED'
        : (action === 'VERIFICATION_REQUIRED' ? 'VERIFICATION_REQUIRED' : 'REUPLOAD_REQUIRED');
      const nextLabel = QR_STATUS_LABELS[nextStatus];
      const defaultRemarks = {
        REJECT: 'Transaction could not be verified against bank/UPI statement. Please contact office or submit valid proof.',
        REQUEST_REUPLOAD: 'Uploaded receipt screenshot is unclear or missing transaction details. Please re-upload a clear screenshot.',
        VERIFICATION_REQUIRED: 'Additional bank/UPI verification is needed before approval.'
      };
      const finalRemarks = rawRemarks || defaultRemarks[action];

      const { rows: updatedRows } = await client.query(
        `UPDATE qr_payment_submissions
         SET status = $1,
             statusLabel = $2,
             adminRemarks = $3,
             reviewedBy = $4,
             reviewedById = $5,
             reviewedAt = CURRENT_TIMESTAMP,
             updatedAt = CURRENT_TIMESTAMP
         WHERE id = $6
         RETURNING *`,
        [nextStatus, nextLabel, finalRemarks, reviewerName, req.user.id, subId]
      );

      await client.query(
        `INSERT INTO payment_verification_logs (submissionId, feeId, studentId, previousStatus, newStatus, action, adminId, adminName, bankVerified, remarks)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, $9)`,
        [subId, sub.feeId ?? sub.feeid ?? null, studentId, previousStatus, nextStatus, action, req.user.id, reviewerName, finalRemarks]
      );

      await client.query('COMMIT');
      client.release();
      client = null;

      try {
        await createNotification({
          targetRole: 'student',
          userId: studentUserId,
          studentId,
          type: action === 'REJECT' ? 'payment_rejected' : (action === 'VERIFICATION_REQUIRED' ? 'payment_verification_required' : 'payment_reupload_required'),
          title: nextLabel,
          message: `Receipt ${submissionNumber} (₹${payAmt.toLocaleString('en-IN')}): ${finalRemarks}`,
          category: 'payment',
          channel: 'in_app'
        });
        broadcastAdminEvent('qr_payment_updated', { id: subId, previousStatus, status: nextStatus, statusLabel: nextLabel });
      } catch (_) {}

      return res.status(200).json({
        success: true,
        previousStatus,
        newStatus: nextStatus,
        message: `Status updated to "${nextLabel}".`,
        submission: formatQrSubmissionRow({
          ...updatedRows[0],
          studentName: sub.studentName || sub.studentname,
          studentCustomId: sub.studentCustomId || sub.studentcustomid,
          phone: sub.phone,
          roomNumber: sub.roomNumber || sub.roomnumber,
          bedNumber: sub.bedNumber || sub.bednumber
        })
      });
    }

    // APPROVE path: Re-verify global UTR uniqueness across approved payments, paymentHistory, and official receipts BEFORE ledger updates
    const rawApprovalRef = sub.utr_number || sub.normalizedUtr || sub.normalizedutr || sub.referenceNumber || sub.referencenumber || '';
    const normApprovalUtr = String(rawApprovalRef).trim().toUpperCase();
    if (normApprovalUtr) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('approve_utr:' || $1))`, [normApprovalUtr]);

      const { rows: otherApprovedSubs } = await client.query(
        `SELECT id, submissionNumber, officialReceiptNumber FROM qr_payment_submissions
         WHERE id <> $1
           AND status IN ('APPROVED', 'VERIFIED')
           AND (
             UPPER(TRIM(COALESCE(utr_number, ''))) = $2 OR
             UPPER(TRIM(COALESCE(normalizedUtr, ''))) = $2 OR
             UPPER(TRIM(COALESCE(referenceNumber, ''))) = $2
           )
         LIMIT 1`,
        [subId, normApprovalUtr]
      );
      const { rows: existingHist } = await client.query(
        `SELECT id FROM paymentHistory WHERE UPPER(TRIM(COALESCE(referenceNumber, ''))) = $1 LIMIT 1`,
        [normApprovalUtr]
      );
      const { rows: existingRec } = await client.query(
        `SELECT id, submissionId FROM receipts
         WHERE UPPER(TRIM(COALESCE(utrNumber, ''))) = $1 OR submissionId = $2
         LIMIT 1`,
        [normApprovalUtr, subId]
      );

      if (otherApprovedSubs[0] || existingHist[0] || existingRec[0]) {
        const conflictSubId = otherApprovedSubs[0]?.id ?? existingRec[0]?.submissionid ?? existingRec[0]?.submissionId ?? null;
        await client.query('ROLLBACK');
        client.release();
        client = null;
        await logDuplicateUtrAttempt(db, {
          submissionId: subId,
          feeId: sub.feeId ?? sub.feeid ?? null,
          studentId,
          attemptedUtr: normApprovalUtr,
          conflictSubmissionId: conflictSubId,
          action: 'DUPLICATE_APPROVAL_BLOCKED',
          adminId: req.user.id,
          adminName: reviewerName,
          remarks: `Blocked duplicate admin approval for UTR ${normApprovalUtr}`
        });
        return res.status(409).json({
          success: false,
          message: 'Duplicate approval blocked: This UPI Transaction ID (UTR) already has an approved payment or official receipt.'
        });
      }
    }

    // Atomically update fee ledger + insert paymentHistory + generate single official receipt + log audit
    let targetFee = null;
    let feeId = sub.feeId ?? sub.feeid ?? null;
    const subBillingMonth = sub.billingMonth || sub.billingmonth || new Date(sub.paymentDate || sub.paymentdate || Date.now()).toISOString().slice(0, 7);

    if (feeId) {
      const { rows: fRows } = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [feeId]);
      targetFee = fRows[0];
    }

    if (!targetFee && subBillingMonth) {
      const { rows: fRows } = await client.query(
        'SELECT * FROM payments WHERE studentId = $1 AND billingMonth = $2 FOR UPDATE',
        [studentId, subBillingMonth]
      );
      targetFee = fRows[0];
      if (targetFee) feeId = targetFee.id;
    }

    if (!targetFee) {
      const invNo = `INV-${subBillingMonth.replace(/[^A-Za-z0-9]/g, '')}-${String(studentId).padStart(4, '0')}-${subId}`;
      const { rows: newFeeRows } = await client.query(
        `INSERT INTO payments (studentId, invoiceNumber, billingMonth, amountDue, amountPaid, dueDate, status, notes, createdAt, updatedAt)
         VALUES ($1, $2, $3, $4, 0, $5, 'pending', $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         RETURNING *`,
        [studentId, invNo, subBillingMonth, payAmt, sub.paymentDate || sub.paymentdate || new Date().toISOString().split('T')[0], `Auto-created via QR receipt ${submissionNumber}`]
      );
      targetFee = newFeeRows[0];
      feeId = targetFee.id;
    }

    // Verify invoice belongs to submission student
    if (Number(targetFee.studentId ?? targetFee.studentid) !== Number(studentId)) {
      await client.query('ROLLBACK');
      client.release();
      client = null;
      return res.status(400).json({
        success: false,
        message: 'Invoice ownership mismatch: submission cannot approve another student invoice.'
      });
    }

    // Re-check invoice payment eligibility inside row lock
    const curDue = parseFloat(targetFee.amountDue || targetFee.amountdue || 0);
    const curLate = parseFloat(targetFee.lateFee || targetFee.latefee || 0);
    const curPaid = parseFloat(targetFee.amountPaid || targetFee.amountpaid || 0);
    const totalTarget = curDue + curLate;
    const newPaid = curPaid + payAmt;
    if (curPaid >= totalTarget && totalTarget > 0) {
      await client.query('ROLLBACK');
      client.release();
      client = null;
      return res.status(409).json({
        success: false,
        message: 'Linked invoice is already completely paid. Duplicate payment approval prevented.'
      });
    }
    if (totalTarget > 0 && newPaid + 0.01 < totalTarget) {
      const remainingDue = Math.max(0, totalTarget - curPaid);
      await client.query('ROLLBACK');
      client.release();
      client = null;
      return res.status(400).json({
        success: false,
        message: `Partial payments cannot be approved. Submitted amount (₹${payAmt.toLocaleString('en-IN')}) is less than the pending balance due (₹${remainingDue.toLocaleString('en-IN')}). Please reject this submission with an underpayment reason.`
      });
    }
    const newFeeStatus = 'paid';

    await client.query(
      `UPDATE payments
       SET amountPaid = $1,
           status = $2,
           paidAt = COALESCE(paidAt, CURRENT_TIMESTAMP),
           updatedAt = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [newPaid, newFeeStatus, feeId]
    );

    const { rows: otherUnpaid } = await client.query(
      `SELECT id FROM payments WHERE studentId = $1 AND id <> $2 AND status <> 'paid'`,
      [studentId, feeId]
    );
    const overallStudentPayStatus = otherUnpaid.length === 0 ? 'paid' : 'unpaid';
    await client.query(
      `UPDATE students SET paymentStatus = $1, updatedAt = CURRENT_TIMESTAMP WHERE id = $2`,
      [overallStudentPayStatus, studentId]
    );

    const refNo = normApprovalUtr || sub.referenceNumber || sub.referencenumber || submissionNumber;
    const histNotes = rawRemarks || `QR/UPI payment verified by ${reviewerName} (${submissionNumber})`;

    try {
      await client.query(
        `INSERT INTO paymentHistory (paymentId, amount, paymentDate, paymentMode, referenceNumber, notes)
         VALUES ($1, $2, $3, 'upi', $4, $5)`,
        [feeId, payAmt, sub.paymentDate || sub.paymentdate || new Date(), refNo, histNotes]
      );

      const year = new Date().getFullYear();
      var officialReceiptNumber = `HFR-${year}-${String(feeId).padStart(6, '0')}`;
      const { rows: existingReceiptRows } = await client.query(
        'SELECT id FROM receipts WHERE receiptNumber = $1',
        [officialReceiptNumber]
      );
      if (existingReceiptRows.length > 0) {
        officialReceiptNumber = `HFR-${year}-${String(feeId).padStart(6, '0')}-${subId}`;
      }

      var officialReceiptUrl = `/api/payments/receipt/${officialReceiptNumber}/pdf`;
      await client.query(
        `INSERT INTO receipts (receiptNumber, submissionId, feeId, studentId, amount, receiptUrl, utrNumber, paymentMethod, approvedBy, approvedById, generatedAt)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'QR / UPI', $8, $9, CURRENT_TIMESTAMP)`,
        [officialReceiptNumber, subId, feeId, studentId, payAmt, officialReceiptUrl, refNo, reviewerName, req.user.id]
      );
    } catch (approveConstraintErr) {
      if (approveConstraintErr && approveConstraintErr.code === '23505') {
        await client.query('ROLLBACK');
        client.release();
        client = null;
        await logDuplicateUtrAttempt(db, {
          submissionId: subId,
          feeId,
          studentId,
          attemptedUtr: refNo,
          action: 'DUPLICATE_APPROVAL_BLOCKED',
          adminId: req.user.id,
          adminName: reviewerName,
          remarks: `Blocked duplicate UTR approval (${refNo}) via database unique constraint`
        });
        return res.status(409).json({
          success: false,
          message: 'Duplicate approval blocked: This UPI Transaction ID (UTR) already has an approved payment or official receipt.'
        });
      }
      throw approveConstraintErr;
    }

    const finalRemarks = rawRemarks || 'Bank/UPI transaction verified and approved.';
    const { rows: updatedSubRows } = await client.query(
      `UPDATE qr_payment_submissions
       SET status = 'APPROVED',
           statusLabel = $1,
           feeId = $2,
           officialReceiptNumber = $3,
           adminRemarks = $4,
           reviewedBy = $5,
           reviewedById = $6,
           bankVerified = TRUE,
           reviewedAt = CURRENT_TIMESTAMP,
           updatedAt = CURRENT_TIMESTAMP
       WHERE id = $7
       RETURNING *`,
      [QR_STATUS_LABELS.APPROVED, feeId, officialReceiptNumber, finalRemarks, reviewerName, req.user.id, subId]
    );

    await client.query(
      `INSERT INTO payment_verification_logs (submissionId, feeId, studentId, previousStatus, newStatus, action, adminId, adminName, bankVerified, remarks)
       VALUES ($1, $2, $3, $4, 'APPROVED', 'APPROVE', $5, $6, TRUE, $7)`,
      [subId, feeId, studentId, previousStatus, req.user.id, reviewerName, finalRemarks]
    );

    await client.query('COMMIT');
    client.release();
    client = null;

    // Generate PDF buffer and dispatch email asynchronously
    try {
      const pdfBuffer = await generateReceiptPDF({
        receiptNumber: officialReceiptNumber,
        invoiceNumber: targetFee.invoiceNumber || targetFee.invoicenumber,
        date: new Date().toISOString().split('T')[0],
        paymentDate: sub.paymentDate || sub.paymentdate ? new Date(sub.paymentDate || sub.paymentdate).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
        status: newFeeStatus === 'paid' ? 'PAID' : 'PARTIALLY PAID',
        studentId: sub.studentCustomId || sub.studentcustomid || studentId,
        studentName: sub.studentName || sub.studentname,
        phone: sub.phone,
        roomNumber: sub.roomNumber || sub.roomnumber || 'Unassigned',
        bedNumber: sub.bedNumber || sub.bednumber || 'Unassigned',
        floor: sub.floor || 'Ground Floor',
        collegeName: sub.collegeName || sub.collegename,
        billingMonth: subBillingMonth,
        amountDue: curDue,
        amountPaid: payAmt,
        paymentMethod: 'QR / UPI (Admin Verified)',
        referenceNumber: refNo,
        reviewedBy: reviewerName,
        reviewedAt: new Date().toLocaleString('en-IN')
      });

      const recipientEmail = sub.studentEmail || sub.studentemail;
      if (recipientEmail) {
        sendPaymentReceiptEmail({
          email: recipientEmail,
          studentName: sub.studentName || sub.studentname,
          receiptNumber: officialReceiptNumber,
          billingMonth: subBillingMonth,
          amountPaid: payAmt,
          paymentId: refNo,
          date: new Date().toLocaleDateString('en-IN')
        }, pdfBuffer).catch(() => {});
      }
    } catch (pdfErr) {
      console.warn('Post-approval PDF generation warning:', pdfErr.message);
    }

    try {
      await createNotification({
        targetRole: 'student',
        userId: studentUserId,
        studentId,
        type: 'payment_confirmed',
        title: QR_STATUS_LABELS.APPROVED,
        message: `Your QR payment of ₹${payAmt.toLocaleString('en-IN')} (UTR: ${refNo}) has been verified by ${reviewerName}. Official Receipt: ${officialReceiptNumber}.`,
        category: 'payment',
        channel: 'in_app'
      });
      broadcastAdminEvent('qr_payment_updated', {
        id: subId,
        previousStatus,
        status: 'APPROVED',
        statusLabel: QR_STATUS_LABELS.APPROVED,
        officialReceiptNumber
      });
    } catch (_) {}

    res.status(200).json({
      success: true,
      previousStatus,
      newStatus: 'APPROVED',
      message: `${QR_STATUS_LABELS.APPROVED}. Official receipt ${officialReceiptNumber} generated.`,
      receiptNumber: officialReceiptNumber,
      receiptUrl: officialReceiptUrl,
      submission: formatQrSubmissionRow({
        ...updatedSubRows[0],
        studentName: sub.studentName || sub.studentname,
        studentCustomId: sub.studentCustomId || sub.studentcustomid,
        phone: sub.phone,
        roomNumber: sub.roomNumber || sub.roomnumber,
        bedNumber: sub.bedNumber || sub.bednumber,
        invoiceNumber: targetFee.invoiceNumber || targetFee.invoicenumber
      })
    });
  } catch (err) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      try { client.release(); } catch (_) {}
    }
    console.error('Review QR Payment Submission Error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
}

/**
 * GET /api/student/check-utr?utr=<utr>
 * Advisory availability check for student UTR input (does not leak other students' details).
 */
async function checkUtrAvailability(req, res) {
  try {
    const rawUtr = req.query.utr ?? '';
    const utrCheck = normalizeAndValidateUtr(rawUtr);
    if (!utrCheck.valid) {
      return res.status(400).json({
        available: false,
        message: utrCheck.message
      });
    }

    const db = await getDb();
    const { rows: stuRows } = await db.query(
      'SELECT id FROM students WHERE userId = $1 LIMIT 1',
      [req.user.id]
    );
    const rawExcludeId = req.query.excludeId ? parseInt(req.query.excludeId, 10) : null;
    const excludeSubmissionId = Number.isInteger(rawExcludeId) && rawExcludeId > 0 ? rawExcludeId : null;
    const currentStudentId = stuRows[0] ? stuRows[0].id : null;

    const conflict = await findGlobalUtrConflict(db, utrCheck.utr, currentStudentId, excludeSubmissionId);
    if (conflict.conflict) {
      return res.status(200).json({
        available: false,
        message: conflict.message
      });
    }

    return res.status(200).json({
      available: true
    });
  } catch (err) {
    console.error('Check UTR Availability Error:', err);
    return res.status(500).json({
      available: false,
      message: 'Unable to verify UTR availability right now.'
    });
  }
}

module.exports = {
  createOrder,
  verifyPayment,
  handleWebhook,
  downloadReceiptPdf,
  getStudentFees,
  getAllPayments,
  getPaymentStats,
  generateMonthlyFee,
  recordPayment,
  getPaymentReceipt,
  getBillingSettings,
  updateBillingSettings,
  getStudentRentHistory,
  sendDueReminders,
  getActivePaymentQr,
  upsertAdminPaymentQr,
  deleteAdminPaymentQr,
  submitQrPaymentReceipt,
  checkUtrAvailability,
  getMyQrSubmissions,
  getAdminQrSubmissions,
  reviewQrPaymentSubmission,
  getAdminQrHistory,
  toggleAdminQrVersion,
  extractUtrCandidatesFromText
};
