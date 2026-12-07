const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

let pool = null;

async function getDb() {
  if (pool) return pool;

  if (!process.env.DATABASE_URL) {
    throw new Error("FATAL: DATABASE_URL is not defined in the environment. Please configure your PostgreSQL connection string.");
  }

  pool = new Pool({
    connectionString: (function() {
      try { 
        const u = new URL(process.env.DATABASE_URL); 
        u.searchParams.set('sslmode', 'verify-full'); 
        return u.toString(); 
      } catch(e) { 
        return process.env.DATABASE_URL; 
      } 
    })(),
    ssl: {
      rejectUnauthorized: false
    },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });

  pool.on('error', (err) => {
    console.error('Unexpected pool error:', err.message);
  });

  let retries = 5;
  while (retries > 0) {
    try {
      await initializeDatabase(pool);
      break;
    } catch (err) {
      retries--;
      console.warn(`Database connection attempt failed (${err.message}). Retrying in 2 seconds... (${retries} attempts left)`);
      if (retries === 0) throw err;
      await new Promise(res => setTimeout(res, 2000));
    }
  }

  return pool;
}

async function initializeDatabase(db) {
  // 1. Users Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      phone VARCHAR(255) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      role VARCHAR(255) NOT NULL CHECK(role IN ('admin', 'student', 'manager')),
      status VARCHAR(255) DEFAULT 'active',
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS status VARCHAR(255) DEFAULT 'active'`).catch(() => {});

  // 2. Rooms Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS rooms (
      id SERIAL PRIMARY KEY,
      roomNumber VARCHAR(255) UNIQUE NOT NULL,
      capacity INTEGER NOT NULL,
      monthlyFee NUMERIC NOT NULL,
      floor VARCHAR(255) NOT NULL DEFAULT 'Ground Floor',
      block VARCHAR(255) NOT NULL DEFAULT 'Block A',
      roomType VARCHAR(255) NOT NULL DEFAULT 'Triple Sharing',
      status VARCHAR(255) NOT NULL DEFAULT 'active',
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    ALTER TABLE rooms ADD COLUMN IF NOT EXISTS floor VARCHAR(255) NOT NULL DEFAULT 'Ground Floor';
    ALTER TABLE rooms ADD COLUMN IF NOT EXISTS block VARCHAR(255) NOT NULL DEFAULT 'Block A';
    ALTER TABLE rooms ADD COLUMN IF NOT EXISTS roomType VARCHAR(255) NOT NULL DEFAULT 'Triple Sharing';
    ALTER TABLE rooms ADD COLUMN IF NOT EXISTS status VARCHAR(255) NOT NULL DEFAULT 'active';
  `).catch(() => {});

  // 3. Beds Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS beds (
      id SERIAL PRIMARY KEY,
      roomId INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      bedNumber INTEGER NOT NULL,
      bedLabel VARCHAR(255),
      status VARCHAR(255) NOT NULL DEFAULT 'vacant',
      userId INTEGER UNIQUE REFERENCES users(id) ON DELETE SET NULL,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (roomId, bedNumber)
    )
  `);

  await db.query(`
    ALTER TABLE beds ADD COLUMN IF NOT EXISTS bedLabel VARCHAR(255);
    ALTER TABLE beds ADD COLUMN IF NOT EXISTS blockedReason TEXT;
    ALTER TABLE beds ADD COLUMN IF NOT EXISTS reservedFor VARCHAR(255);
  `).catch(() => {});

  // 4. Students Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS students (
      id SERIAL PRIMARY KEY,
      userId INTEGER UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      studentCustomId VARCHAR(255) UNIQUE,
      applicationId VARCHAR(255) UNIQUE,
      applicationStatus VARCHAR(255) NOT NULL DEFAULT 'PENDING',
      rejectionReason TEXT,
      correctionReason TEXT,
      studentName VARCHAR(255) NOT NULL,
      phone VARCHAR(255) NOT NULL,
      parentName VARCHAR(255) NOT NULL,
      parentPhone VARCHAR(255) NOT NULL,
      guardianRelationship VARCHAR(255),
      emergencyContact VARCHAR(255),
      aadhaarNumber VARCHAR(255) UNIQUE,
      dateOfBirth DATE,
      gender VARCHAR(255),
      collegeName VARCHAR(255) NOT NULL,
      course VARCHAR(255) NOT NULL,
      branch VARCHAR(255),
      rollNumber VARCHAR(255),
      year VARCHAR(255) NOT NULL,
      address TEXT,
      city VARCHAR(255),
      state VARCHAR(255),
      pincode VARCHAR(255),
      preferredRoomType VARCHAR(255),
      stayDuration INTEGER,
      photo TEXT,
      idProof TEXT,
      joinDate DATE NOT NULL,
      status VARCHAR(255) NOT NULL DEFAULT 'active',
      monthlyRent NUMERIC NOT NULL,
      depositAmount NUMERIC NOT NULL,
      roomId INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
      bedId INTEGER REFERENCES beds(id) ON DELETE SET NULL,
      paymentStatus VARCHAR(255) NOT NULL DEFAULT 'paid',
      submittedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    ALTER TABLE students
      ADD COLUMN IF NOT EXISTS submittedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      ADD COLUMN IF NOT EXISTS studentCustomId VARCHAR(255),
      ADD COLUMN IF NOT EXISTS applicationId VARCHAR(255),
      ADD COLUMN IF NOT EXISTS applicationStatus VARCHAR(255) NOT NULL DEFAULT 'PENDING',
      ADD COLUMN IF NOT EXISTS rejectionReason TEXT,
      ADD COLUMN IF NOT EXISTS correctionReason TEXT,
      ADD COLUMN IF NOT EXISTS guardianRelationship VARCHAR(255),
      ADD COLUMN IF NOT EXISTS dateOfBirth DATE,
      ADD COLUMN IF NOT EXISTS gender VARCHAR(255),
      ADD COLUMN IF NOT EXISTS bloodGroup VARCHAR(50),
      ADD COLUMN IF NOT EXISTS emergencyContact VARCHAR(255),
      ADD COLUMN IF NOT EXISTS emergencyName VARCHAR(255),
      ADD COLUMN IF NOT EXISTS emergencyRelationship VARCHAR(255),
      ADD COLUMN IF NOT EXISTS emergencyMobile VARCHAR(255),
      ADD COLUMN IF NOT EXISTS branch VARCHAR(255),
      ADD COLUMN IF NOT EXISTS rollNumber VARCHAR(255),
      ADD COLUMN IF NOT EXISTS academicYear VARCHAR(100),
      ADD COLUMN IF NOT EXISTS collegeAddress TEXT,
      ADD COLUMN IF NOT EXISTS guardianEmail VARCHAR(255),
      ADD COLUMN IF NOT EXISTS city VARCHAR(255),
      ADD COLUMN IF NOT EXISTS state VARCHAR(255),
      ADD COLUMN IF NOT EXISTS pincode VARCHAR(255),
      ADD COLUMN IF NOT EXISTS preferredRoomType VARCHAR(255),
      ADD COLUMN IF NOT EXISTS preferredFloor VARCHAR(100),
      ADD COLUMN IF NOT EXISTS preferredSharingType VARCHAR(100),
      ADD COLUMN IF NOT EXISTS foodPreference VARCHAR(100),
      ADD COLUMN IF NOT EXISTS expectedDuration INTEGER,
      ADD COLUMN IF NOT EXISTS stayDuration INTEGER,
      ADD COLUMN IF NOT EXISTS applicationRemarks TEXT,
      ADD COLUMN IF NOT EXISTS whatsappStatus VARCHAR(50) DEFAULT 'NONE',
      ADD COLUMN IF NOT EXISTS whatsappSentAt TIMESTAMP,
      ADD COLUMN IF NOT EXISTS whatsappMessageId VARCHAR(255),
      ADD COLUMN IF NOT EXISTS whatsappError TEXT,
      ADD COLUMN IF NOT EXISTS checkInDate TIMESTAMP,
      ADD COLUMN IF NOT EXISTS checkOutDate TIMESTAMP,
      ADD COLUMN IF NOT EXISTS stayStatus VARCHAR(50) DEFAULT 'NOT_CHECKED_IN',
      ADD COLUMN IF NOT EXISTS expectedCheckOutDate DATE,
      ADD COLUMN IF NOT EXISTS checkInRemarks TEXT,
      ADD COLUMN IF NOT EXISTS checkOutReason TEXT,
      ADD COLUMN IF NOT EXISTS checkOutRemarks TEXT,
      DROP CONSTRAINT IF EXISTS students_status_check;
    UPDATE students SET submittedAt = createdAt WHERE submittedAt IS NULL;
    UPDATE students 
    SET stayStatus = 'CHECKED_IN',
        checkInDate = COALESCE(checkInDate, joinDate, createdAt)
    WHERE roomId IS NOT NULL AND (stayStatus IS NULL OR stayStatus = 'NOT_CHECKED_IN') AND status = 'active';
  `).catch((err) => { console.error('Migration notice:', err.message); });

  // 5. Documents Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS documents (
      id SERIAL PRIMARY KEY,
      studentId INTEGER REFERENCES students(id) ON DELETE CASCADE,
      documentType VARCHAR(255) NOT NULL,
      fileName VARCHAR(255) NOT NULL,
      storagePath TEXT NOT NULL,
      mimeType VARCHAR(255),
      fileSize INTEGER,
      verificationStatus VARCHAR(255) NOT NULL DEFAULT 'PENDING',
      adminRemarks TEXT,
      uploadedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    ALTER TABLE documents
      ADD COLUMN IF NOT EXISTS studentId INTEGER,
      ADD COLUMN IF NOT EXISTS documentType VARCHAR(255),
      ADD COLUMN IF NOT EXISTS name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS fileName VARCHAR(255),
      ADD COLUMN IF NOT EXISTS filePath TEXT,
      ADD COLUMN IF NOT EXISTS fileType VARCHAR(255),
      ADD COLUMN IF NOT EXISTS storagePath TEXT,
      ADD COLUMN IF NOT EXISTS mimeType VARCHAR(255),
      ADD COLUMN IF NOT EXISTS fileSize INTEGER,
      ADD COLUMN IF NOT EXISTS verificationStatus VARCHAR(255) DEFAULT 'PENDING',
      ADD COLUMN IF NOT EXISTS adminRemarks TEXT;
  `).catch(() => {});

  await db.query(`ALTER TABLE documents ALTER COLUMN name DROP NOT NULL;`).catch(() => {});

  await db.query(`CREATE TABLE IF NOT EXISTS password_resets (id SERIAL PRIMARY KEY, userId INTEGER REFERENCES users(id) ON DELETE CASCADE, token VARCHAR(255) NOT NULL, expiresAt TIMESTAMP NOT NULL, isUsed BOOLEAN DEFAULT false, createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`).catch(() => {});
  
  // 6. Password Reset Requests Table (Non-OTP)
  await db.query(`
    CREATE TABLE IF NOT EXISTS password_reset_requests (
      id SERIAL PRIMARY KEY,
      studentId INTEGER REFERENCES students(id) ON DELETE CASCADE,
      phone VARCHAR(255) NOT NULL,
      status VARCHAR(255) NOT NULL DEFAULT 'PENDING',
      requestedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 6b. Secure Token-Based Password Resets Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS password_resets (
      id SERIAL PRIMARY KEY,
      userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
      token VARCHAR(255) NOT NULL,
      expiresAt TIMESTAMP NOT NULL,
      isUsed BOOLEAN DEFAULT false,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_password_resets_token ON password_resets(token);`).catch(() => {});
  await db.query(`CREATE INDEX IF NOT EXISTS idx_password_resets_userid ON password_resets(userId);`).catch(() => {});

  // Drop legacy OTP table if present (OTP System Completely Removed)
  await db.query(`DROP TABLE IF EXISTS otps;`).catch(() => {});

  // 5. Allocations Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS allocations (
      id SERIAL PRIMARY KEY,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      roomId INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      bedId INTEGER NOT NULL REFERENCES beds(id) ON DELETE CASCADE,
      allocatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      vacatedAt TIMESTAMP,
      status VARCHAR(255) NOT NULL DEFAULT 'active'
    )
  `);

  await db.query(`
    ALTER TABLE allocations
      ADD COLUMN IF NOT EXISTS fromRoomId INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS fromBedId INTEGER REFERENCES beds(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS reason TEXT,
      ADD COLUMN IF NOT EXISTS notes TEXT,
      ADD COLUMN IF NOT EXISTS paymentMode VARCHAR(50) DEFAULT 'Cash';
    CREATE INDEX IF NOT EXISTS idx_allocations_student ON allocations(studentId);
    CREATE INDEX IF NOT EXISTS idx_allocations_room ON allocations(roomId);
    CREATE INDEX IF NOT EXISTS idx_allocations_bed ON allocations(bedId);
    CREATE INDEX IF NOT EXISTS idx_allocations_status ON allocations(status);
  `).catch(() => {});

  // 6. Payments Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id SERIAL PRIMARY KEY,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      billingMonth VARCHAR(255) NOT NULL,
      amountDue NUMERIC NOT NULL,
      amountPaid NUMERIC NOT NULL DEFAULT 0,
      status VARCHAR(255) NOT NULL DEFAULT 'pending',
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (studentId, billingMonth)
    )
  `);

  // Phase 3: Monthly Rent Management schema enhancements
  await db.query(`
    ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status_check;
    ALTER TABLE payments ADD CONSTRAINT payments_status_check CHECK (status IN ('paid', 'pending', 'partial', 'late', 'overdue'));
  `);

  await db.query(`
    ALTER TABLE paymenthistory DROP CONSTRAINT IF EXISTS paymenthistory_paymentmode_check;
    ALTER TABLE paymenthistory ADD CONSTRAINT paymenthistory_paymentmode_check 
      CHECK (LOWER(paymentmode) IN ('cash', 'upi', 'online', 'bank transfer', 'card', 'debit/credit card', 'cheque'));
  `);

  await db.query(`
    ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS invoiceNumber VARCHAR(255),
      ADD COLUMN IF NOT EXISTS dueDate TIMESTAMP,
      ADD COLUMN IF NOT EXISTS paidAt TIMESTAMP,
      ADD COLUMN IF NOT EXISTS lateFee NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS lateFeeApplied BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS billingCycleType VARCHAR(50) NOT NULL DEFAULT 'CALENDAR_MONTH',
      ADD COLUMN IF NOT EXISTS cycleStartDate DATE,
      ADD COLUMN IF NOT EXISTS cycleEndDate DATE,
      ADD COLUMN IF NOT EXISTS advancePaid NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS notes TEXT
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_payments_student ON payments(studentId);
    CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status);
    CREATE INDEX IF NOT EXISTS idx_payments_month ON payments(billingMonth);
  `);

  // Backfill invoice numbers for existing payments where missing
  await db.query(`
    UPDATE payments 
    SET invoiceNumber = CASE 
      WHEN billingMonth = 'ADMISSION' THEN 'INV-ADM-' || LPAD(id::text, 5, '0')
      ELSE 'INV-' || REPLACE(billingMonth, '-', '') || '-' || LPAD(studentId::text, 4, '0') || '-' || LPAD(id::text, 4, '0')
    END
    WHERE invoiceNumber IS NULL
  `);

  // Ensure unique index on invoiceNumber
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_invoicenumber ON payments(invoiceNumber);
  `);

  // Phase 3: Seed default billing settings if not present
  const defaultBillingSettings = [
    { key: 'billingCycleType', value: 'CALENDAR_MONTH' }, // 'CALENDAR_MONTH' or 'JOINING_DATE'
    { key: 'rentDueDay', value: '5' },                    // 5th of each month
    { key: 'lateFeeType', value: 'FIXED' },               // 'FIXED' or 'PERCENTAGE'
    { key: 'lateFeeAmount', value: '200' },               // ₹200 or 5%
    { key: 'gracePeriodDays', value: '3' },               // Grace days past due date before late fee applies
    { key: 'autoReminderEnabled', value: 'true' },        // Automatic reminders enabled
    { key: 'autoReminderDaysBeforeDue', value: '2' },     // Days before due date to remind
    { key: 'paymentQrUrl', value: '' },                   // Admin uploaded payment QR code image URL
    { key: 'paymentQrUpiId', value: '' },                 // Optional UPI ID / VPA for QR payments
    { key: 'paymentQrMerchantName', value: 'Akshaya Deluxe Boys Hostel' },
    { key: 'paymentQrInstructions', value: 'Scan the QR code using any UPI app, complete the payment, and upload your screenshot or PDF receipt below for admin verification.' },
    { key: 'paymentQrUpdatedAt', value: '' }
  ];
  for (const bs of defaultBillingSettings) {
    await db.query(`
      INSERT INTO hostelSettings (key, value)
      VALUES ($1, $2)
      ON CONFLICT (key) DO NOTHING
    `, [bs.key, bs.value]);
  }

  // 7. Payment History Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS paymentHistory (
      id SERIAL PRIMARY KEY,
      paymentId INTEGER NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
      amount NUMERIC NOT NULL,
      paymentDate TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      paymentMode VARCHAR(255) NOT NULL,
      referenceNumber VARCHAR(255),
      notes TEXT
    )
  `);

  // 7b. Payment Transactions Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS paymentTransactions (
      id SERIAL PRIMARY KEY,
      feeId INTEGER REFERENCES payments(id) ON DELETE SET NULL,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      amount NUMERIC NOT NULL,
      currency VARCHAR(20) NOT NULL DEFAULT 'INR',
      gatewayOrderId VARCHAR(255),
      gatewayPaymentId VARCHAR(255),
      gatewaySignature VARCHAR(255),
      paymentMethod VARCHAR(100) DEFAULT 'razorpay',
      status VARCHAR(50) NOT NULL DEFAULT 'created',
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 7c. Admin-Controlled QR Payment Submissions Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS qr_payment_submissions (
      id SERIAL PRIMARY KEY,
      submissionNumber VARCHAR(100) UNIQUE NOT NULL,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      feeId INTEGER REFERENCES payments(id) ON DELETE SET NULL,
      billingMonth VARCHAR(50),
      amount NUMERIC NOT NULL,
      paymentDate DATE NOT NULL,
      referenceNumber VARCHAR(255),
      notes TEXT,
      receiptUrl TEXT NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'PENDING_REVIEW',
      statusLabel VARCHAR(120) NOT NULL DEFAULT 'Pending Admin Review',
      adminRemarks TEXT,
      reviewedBy VARCHAR(255),
      reviewedById INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewedAt TIMESTAMP,
      officialReceiptNumber VARCHAR(100),
      submittedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_qr_sub_student ON qr_payment_submissions(studentId);
    CREATE INDEX IF NOT EXISTS idx_qr_sub_fee ON qr_payment_submissions(feeId);
    CREATE INDEX IF NOT EXISTS idx_qr_sub_status ON qr_payment_submissions(status);
  `);

  await db.query(`ALTER TABLE qr_payment_submissions ALTER COLUMN status SET DEFAULT 'PENDING_REVIEW'`).catch(() => {});
  await db.query(`ALTER TABLE qr_payment_submissions ALTER COLUMN statusLabel SET DEFAULT 'Pending Admin Review'`).catch(() => {});

  // 7d. Official Payment Receipts Table (generated ONLY for verified/approved payments)
  await db.query(`
    CREATE TABLE IF NOT EXISTS receipts (
      id SERIAL PRIMARY KEY,
      receiptNumber VARCHAR(100) UNIQUE NOT NULL,
      transactionId INTEGER REFERENCES paymentTransactions(id) ON DELETE SET NULL,
      submissionId INTEGER REFERENCES qr_payment_submissions(id) ON DELETE SET NULL,
      feeId INTEGER NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      amount NUMERIC NOT NULL,
      generatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`ALTER TABLE receipts ALTER COLUMN transactionId DROP NOT NULL`).catch(() => {});
  await db.query(`ALTER TABLE receipts ADD COLUMN IF NOT EXISTS submissionId INTEGER REFERENCES qr_payment_submissions(id) ON DELETE SET NULL`).catch(() => {});

  // 7e. Payment QR Version History Table (Module 1 Audit & Active/Inactive Management)
  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_qr_configs (
      id SERIAL PRIMARY KEY,
      versionNumber INTEGER NOT NULL DEFAULT 1,
      qrImageUrl TEXT NOT NULL,
      upiId VARCHAR(255),
      merchantName VARCHAR(255),
      instructions TEXT,
      isActive BOOLEAN NOT NULL DEFAULT TRUE,
      activatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      deactivatedAt TIMESTAMP,
      createdBy INTEGER REFERENCES users(id) ON DELETE SET NULL,
      createdByName VARCHAR(255),
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Extend qr_payment_submissions for OCR extraction, UTR normalization, file hashing & verification metadata
  await db.query(`
    ALTER TABLE qr_payment_submissions
      ADD COLUMN IF NOT EXISTS qrConfigId INTEGER REFERENCES payment_qr_configs(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS expectedAmount NUMERIC,
      ADD COLUMN IF NOT EXISTS amountStatus VARCHAR(40) DEFAULT 'EXACT',
      ADD COLUMN IF NOT EXISTS ocrExtractedUtr VARCHAR(255),
      ADD COLUMN IF NOT EXISTS ocrCandidates TEXT,
      ADD COLUMN IF NOT EXISTS utrConfirmedByStudent BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS normalizedUtr VARCHAR(120),
      ADD COLUMN IF NOT EXISTS receiptFileHash VARCHAR(64),
      ADD COLUMN IF NOT EXISTS bankVerified BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS fraudFlags TEXT,
      ADD COLUMN IF NOT EXISTS utr_number VARCHAR(255),
      ADD COLUMN IF NOT EXISTS file_hash VARCHAR(64),
      ADD COLUMN IF NOT EXISTS is_duplicate_file BOOLEAN NOT NULL DEFAULT FALSE
  `).catch(() => {});

  await db.query(`
    UPDATE qr_payment_submissions
    SET normalizedUtr = UPPER(REGEXP_REPLACE(TRIM(referenceNumber), '\\s+', '', 'g'))
    WHERE normalizedUtr IS NULL AND referenceNumber IS NOT NULL AND TRIM(referenceNumber) <> ''
  `).catch(() => {});

  await db.query(`
    UPDATE qr_payment_submissions
    SET utr_number = UPPER(TRIM(COALESCE(normalizedUtr, referenceNumber)))
    WHERE utr_number IS NULL AND COALESCE(normalizedUtr, referenceNumber) IS NOT NULL AND TRIM(COALESCE(normalizedUtr, referenceNumber)) <> ''
  `).catch(() => {});

  await db.query(`
    UPDATE qr_payment_submissions
    SET file_hash = receiptFileHash
    WHERE file_hash IS NULL AND receiptFileHash IS NOT NULL AND TRIM(receiptFileHash) <> ''
  `).catch(() => {});

  // Pre-index conflict check: report ANY duplicate normalized UTRs across ALL statuses without auto-deleting or modifying records
  try {
    const conflictCheck = await db.query(`
      SELECT UPPER(TRIM(utr_number)) AS norm_utr, COUNT(*)::int AS cnt,
             ARRAY_AGG(id ORDER BY id ASC) AS submission_ids,
             ARRAY_AGG(status ORDER BY id ASC) AS statuses
      FROM qr_payment_submissions
      WHERE utr_number IS NOT NULL AND TRIM(utr_number) <> ''
      GROUP BY UPPER(TRIM(utr_number))
      HAVING COUNT(*) > 1
    `);

    if (conflictCheck.rows.length > 0) {
      console.warn('[DB Migration] Duplicate UTR conflicts detected across submissions; preserving records and skipping idx_qr_unique_global_utr until resolved:', conflictCheck.rows);
    } else {
      // Upgrade partial UTR indexes to full global uniqueness (covers pending, under review, approved, AND rejected)
      await db.query(`DROP INDEX IF EXISTS idx_qr_unique_active_utr`).catch(() => {});
      await db.query(`DROP INDEX IF EXISTS idx_qr_unique_active_utr_norm`).catch(() => {});

      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_qr_unique_global_utr
        ON qr_payment_submissions (UPPER(TRIM(utr_number)))
        WHERE utr_number IS NOT NULL AND TRIM(utr_number) <> '';
      `).catch((err) => {
        console.warn('[DB Migration] Could not create idx_qr_unique_global_utr:', err.message);
      });

      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_qr_unique_global_normalizedutr
        ON qr_payment_submissions (UPPER(TRIM(normalizedUtr)))
        WHERE normalizedUtr IS NOT NULL AND TRIM(normalizedUtr) <> '';
      `).catch(() => {});
    }
  } catch (err) {
    console.warn('[DB Migration] Global UTR conflict inspection skipped:', err.message);
  }

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_qr_sub_filehash ON qr_payment_submissions(receiptFileHash);
  `).catch(() => {});

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_qr_sub_file_hash ON qr_payment_submissions(file_hash);
  `).catch(() => {});

  // Extend receipts table for official metadata & one-receipt-per-submission / per-UTR guarantee
  await db.query(`
    ALTER TABLE receipts
      ADD COLUMN IF NOT EXISTS receiptUrl TEXT,
      ADD COLUMN IF NOT EXISTS utrNumber VARCHAR(255),
      ADD COLUMN IF NOT EXISTS paymentMethod VARCHAR(100),
      ADD COLUMN IF NOT EXISTS approvedBy VARCHAR(255),
      ADD COLUMN IF NOT EXISTS approvedById INTEGER REFERENCES users(id) ON DELETE SET NULL
  `).catch(() => {});

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_unique_submission
    ON receipts (submissionId)
    WHERE submissionId IS NOT NULL;
  `).catch(() => {});

  try {
    const recDupCheck = await db.query(`
      SELECT UPPER(TRIM(utrNumber)) AS norm_utr, COUNT(*)::int AS cnt
      FROM receipts
      WHERE utrNumber IS NOT NULL AND TRIM(utrNumber) <> ''
      GROUP BY UPPER(TRIM(utrNumber))
      HAVING COUNT(*) > 1
    `);
    if (recDupCheck.rows.length > 0) {
      console.warn('[DB Migration] Duplicate UTRs detected in receipts; preserving rows and skipping idx_receipts_unique_utr:', recDupCheck.rows);
    } else {
      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_unique_utr
        ON receipts (UPPER(TRIM(utrNumber)))
        WHERE utrNumber IS NOT NULL AND TRIM(utrNumber) <> '';
      `).catch((err) => {
        console.warn('[DB Migration] Could not create idx_receipts_unique_utr:', err.message);
      });
    }
  } catch (err) {
    console.warn('[DB Migration] Receipts UTR conflict check skipped:', err.message);
  }

  try {
    const histDupCheck = await db.query(`
      SELECT UPPER(TRIM(referenceNumber)) AS norm_ref, COUNT(*)::int AS cnt
      FROM paymentHistory
      WHERE referenceNumber IS NOT NULL AND TRIM(referenceNumber) <> '' AND UPPER(TRIM(referenceNumber)) <> 'MANUAL'
      GROUP BY UPPER(TRIM(referenceNumber))
      HAVING COUNT(*) > 1
    `);
    if (histDupCheck.rows.length > 0) {
      console.warn('[DB Migration] Duplicate referenceNumbers detected in paymentHistory; preserving rows and skipping idx_paymenthistory_unique_utr:', histDupCheck.rows);
    } else {
      await db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_paymenthistory_unique_utr
        ON paymentHistory (UPPER(TRIM(referenceNumber)))
        WHERE referenceNumber IS NOT NULL AND TRIM(referenceNumber) <> '' AND UPPER(TRIM(referenceNumber)) <> 'MANUAL';
      `).catch((err) => {
        console.warn('[DB Migration] Could not create idx_paymenthistory_unique_utr:', err.message);
      });
    }
  } catch (err) {
    console.warn('[DB Migration] paymentHistory UTR conflict check skipped:', err.message);
  }

  // 7f. Admin Verification & Duplicate Attempt Audit Trail Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_verification_logs (
      id SERIAL PRIMARY KEY,
      submissionId INTEGER REFERENCES qr_payment_submissions(id) ON DELETE CASCADE,
      feeId INTEGER REFERENCES payments(id) ON DELETE SET NULL,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      previousStatus VARCHAR(50),
      newStatus VARCHAR(50) NOT NULL,
      action VARCHAR(50) NOT NULL,
      adminId INTEGER REFERENCES users(id) ON DELETE SET NULL,
      adminName VARCHAR(255),
      bankVerified BOOLEAN NOT NULL DEFAULT FALSE,
      remarks TEXT,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`ALTER TABLE payment_verification_logs ALTER COLUMN submissionId DROP NOT NULL`).catch(() => {});
  await db.query(`
    ALTER TABLE payment_verification_logs
      ADD COLUMN IF NOT EXISTS attemptedUtr VARCHAR(120),
      ADD COLUMN IF NOT EXISTS conflictSubmissionId INTEGER REFERENCES qr_payment_submissions(id) ON DELETE SET NULL
  `).catch(() => {});

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_pay_ver_logs_sub ON payment_verification_logs(submissionId);
  `).catch(() => {});

  // 8. Reminders Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS reminders (
      id SERIAL PRIMARY KEY,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      title VARCHAR(255) NOT NULL,
      message TEXT NOT NULL,
      channel VARCHAR(255) NOT NULL,
      sentAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      status VARCHAR(255) NOT NULL DEFAULT 'sent'
    )
  `);

  await db.query(`
    ALTER TABLE reminders DROP CONSTRAINT IF EXISTS reminders_channel_check;
    ALTER TABLE reminders DROP CONSTRAINT IF EXISTS reminders_status_check;
    ALTER TABLE reminders ADD CONSTRAINT reminders_channel_check
      CHECK (LOWER(channel) IN ('gmail', 'email', 'whatsapp', 'sms', 'in_app', 'in-app'));
    ALTER TABLE reminders ADD CONSTRAINT reminders_status_check
      CHECK (LOWER(status) IN ('sent', 'failed', 'skipped', 'scheduled', 'pending', 'pending_provider_setup'));
  `).catch((err) => { console.warn('Reminders constraint update notice:', err.message); });

  await db.query(`
    ALTER TABLE reminders
      ADD COLUMN IF NOT EXISTS rentMonth VARCHAR(20),
      ADD COLUMN IF NOT EXISTS reminderStage VARCHAR(30),
      ADD COLUMN IF NOT EXISTS recipientRole VARCHAR(30),
      ADD COLUMN IF NOT EXISTS recipientContact VARCHAR(255),
      ADD COLUMN IF NOT EXISTS outstandingAmount NUMERIC DEFAULT 0,
      ADD COLUMN IF NOT EXISTS providerMessageId VARCHAR(255),
      ADD COLUMN IF NOT EXISTS providerResponse TEXT,
      ADD COLUMN IF NOT EXISTS failureReason TEXT,
      ADD COLUMN IF NOT EXISTS retryCount INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS scheduledFor TIMESTAMP,
      ADD COLUMN IF NOT EXISTS updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

    CREATE INDEX IF NOT EXISTS idx_reminders_rent_month ON reminders(rentMonth);
    CREATE INDEX IF NOT EXISTS idx_reminders_stage ON reminders(reminderStage);
    CREATE INDEX IF NOT EXISTS idx_reminders_status ON reminders(status);
  `).catch((err) => { console.warn('Reminders upgrade notice:', err.message); });

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_reminders_unique_rent_stage
    ON reminders (studentId, rentMonth, reminderStage, channel, recipientRole)
    WHERE rentMonth IS NOT NULL
      AND reminderStage IS NOT NULL
      AND recipientRole IS NOT NULL
      AND LOWER(status) IN ('sent', 'scheduled');

    CREATE INDEX IF NOT EXISTS idx_reminders_lookup ON reminders(studentId, rentMonth, reminderStage, channel);
    CREATE INDEX IF NOT EXISTS idx_reminders_sentat ON reminders(sentAt DESC);
  `).catch((err) => { console.warn('Reminders unique index notice:', err.message); });

  // 8b. Automatic Monthly Rent Reminder Settings Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS rent_reminder_settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      dueDay INTEGER NOT NULL DEFAULT 5,
      advanceDaysBefore INTEGER NOT NULL DEFAULT 3,
      sendAdvanceReminder BOOLEAN NOT NULL DEFAULT TRUE,
      sendDueDateReminder BOOLEAN NOT NULL DEFAULT TRUE,
      overdueDaysAfter INTEGER NOT NULL DEFAULT 2,
      sendOverdueReminder BOOLEAN NOT NULL DEFAULT TRUE,
      sendHour INTEGER NOT NULL DEFAULT 10,
      sendMinute INTEGER NOT NULL DEFAULT 0,
      timezone VARCHAR(100) NOT NULL DEFAULT 'Asia/Kolkata',
      recipients VARCHAR(30) NOT NULL DEFAULT 'BOTH',
      channels VARCHAR(30) NOT NULL DEFAULT 'GMAIL',
      advanceSubject VARCHAR(255) NOT NULL DEFAULT 'Upcoming Hostel Rent Reminder - {{rent_month}}',
      advanceTemplate TEXT NOT NULL DEFAULT 'Dear {{parent_name}},\n\nThis is a friendly reminder that the monthly hostel rent for {{student_name}} for {{rent_month}} is Rs. {{rent_amount}} and is due on {{due_date}}.\n\nPlease complete the full monthly rent payment of Rs. {{pending_amount}} through the Student Portal or Hostel QR on time.\n\nRegards,\n{{hostel_name}}',
      dueSubject VARCHAR(255) NOT NULL DEFAULT 'Hostel Rent Due Today ({{due_date}}) - {{rent_month}}',
      dueTemplate TEXT NOT NULL DEFAULT 'Dear {{parent_name}},\n\nThe monthly hostel rent for {{student_name}} for {{rent_month}} (Rs. {{rent_amount}}) is due today ({{due_date}}).\n\nPlease complete the full monthly rent payment of Rs. {{pending_amount}} today via the Student Portal or Hostel QR to avoid late fees.\n\nRegards,\n{{hostel_name}}',
      overdueSubject VARCHAR(255) NOT NULL DEFAULT 'URGENT: Overdue Hostel Rent Notice - {{rent_month}}',
      overdueTemplate TEXT NOT NULL DEFAULT 'Dear {{parent_name}},\n\nThis is an urgent notice that the monthly hostel rent for {{student_name}} for {{rent_month}} (Rs. {{rent_amount}}, due on {{due_date}}) is currently OVERDUE.\n\nPlease complete the full pending monthly rent payment of Rs. {{pending_amount}} immediately via the Student Portal or contact the hostel office.\n\nRegards,\n{{hostel_name}}',
      whatsappTemplateName VARCHAR(255) DEFAULT '',
      lastRunAt TIMESTAMP,
      lastRunStatus VARCHAR(50),
      lastRunSummary TEXT,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    INSERT INTO rent_reminder_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
    UPDATE rent_reminder_settings SET channels = 'GMAIL' WHERE id = 1 AND UPPER(COALESCE(channels, '')) <> 'GMAIL';
  `).catch(() => {});

  // Clean up legacy {{paid_amount}} placeholder from existing templates for full-monthly-payment policy
  await db.query(`
    UPDATE rent_reminder_settings
    SET advanceTemplate = CASE
          WHEN advanceTemplate ILIKE '%paid_amount%' THEN 'Dear {{parent_name}},\n\nThis is a friendly reminder that the monthly hostel rent for {{student_name}} for {{rent_month}} is Rs. {{rent_amount}} and is due on {{due_date}}.\n\nPlease complete the full monthly rent payment of Rs. {{pending_amount}} through the Student Portal or Hostel QR on time.\n\nRegards,\n{{hostel_name}}'
          ELSE advanceTemplate
        END,
        dueTemplate = CASE
          WHEN dueTemplate ILIKE '%paid_amount%' THEN 'Dear {{parent_name}},\n\nThe monthly hostel rent for {{student_name}} for {{rent_month}} (Rs. {{rent_amount}}) is due today ({{due_date}}).\n\nPlease complete the full monthly rent payment of Rs. {{pending_amount}} today via the Student Portal or Hostel QR to avoid late fees.\n\nRegards,\n{{hostel_name}}'
          ELSE dueTemplate
        END,
        overdueTemplate = CASE
          WHEN overdueTemplate ILIKE '%paid_amount%' THEN 'Dear {{parent_name}},\n\nThis is an urgent notice that the monthly hostel rent for {{student_name}} for {{rent_month}} (Rs. {{rent_amount}}, due on {{due_date}}) is currently OVERDUE.\n\nPlease complete the full pending monthly rent payment of Rs. {{pending_amount}} immediately via the Student Portal or contact the hostel office.\n\nRegards,\n{{hostel_name}}'
          ELSE overdueTemplate
        END
    WHERE id = 1
      AND (advanceTemplate ILIKE '%paid_amount%' OR dueTemplate ILIKE '%paid_amount%' OR overdueTemplate ILIKE '%paid_amount%')
  `).catch(() => {});

  // 8c. Reminder Scheduler Execution Audit Log Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS reminder_scheduler_runs (
      id SERIAL PRIMARY KEY,
      triggerSource VARCHAR(40) NOT NULL DEFAULT 'AUTO_TICK',
      status VARCHAR(40) NOT NULL DEFAULT 'RUNNING',
      eligibleCount INTEGER NOT NULL DEFAULT 0,
      sentCount INTEGER NOT NULL DEFAULT 0,
      failedCount INTEGER NOT NULL DEFAULT 0,
      skippedCount INTEGER NOT NULL DEFAULT 0,
      errorMessage TEXT,
      details TEXT,
      startedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      finishedAt TIMESTAMP
    )
  `);

  // 9. Notifications Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY,
      type VARCHAR(255) NOT NULL,
      message TEXT NOT NULL,
      isRead INTEGER NOT NULL DEFAULT 0,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check`).catch(() => {});

  // Phase 10: Notifications table upgrade
  await db.query(`
    ALTER TABLE notifications
      ADD COLUMN IF NOT EXISTS userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS studentId INTEGER REFERENCES students(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS title VARCHAR(255),
      ADD COLUMN IF NOT EXISTS category VARCHAR(100) DEFAULT 'GENERAL',
      ADD COLUMN IF NOT EXISTS channel VARCHAR(50) DEFAULT 'IN_APP',
      ADD COLUMN IF NOT EXISTS metadata JSONB,
      ADD COLUMN IF NOT EXISTS readAt TIMESTAMP;

    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(userId);
    CREATE INDEX IF NOT EXISTS idx_notifications_student ON notifications(studentId);
    CREATE INDEX IF NOT EXISTS idx_notifications_category ON notifications(category);
    CREATE INDEX IF NOT EXISTS idx_notifications_isread ON notifications(isRead);
    CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(createdAt DESC);
  `).catch((err) => { console.error('Notifications migration notice:', err.message); });

  // 10. Hostel Settings Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS hostelSettings (
      key VARCHAR(255) PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  // 11. OTP Verification Table
  await db.query(`
    CREATE TABLE IF NOT EXISTS otps (
      id SERIAL PRIMARY KEY,
      phone VARCHAR(255) UNIQUE NOT NULL,
      otpHash VARCHAR(255) NOT NULL,
      expiresAt TIMESTAMP NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      verified BOOLEAN NOT NULL DEFAULT FALSE,
      verifiedToken VARCHAR(512),
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 12. Student Stay History Table (Phase 2)
  await db.query(`
    CREATE TABLE IF NOT EXISTS stay_history (
      id SERIAL PRIMARY KEY,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      roomId INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
      bedId INTEGER REFERENCES beds(id) ON DELETE SET NULL,
      checkInDate TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      checkOutDate TIMESTAMP,
      expectedCheckOutDate DATE,
      stayDurationMonths INTEGER,
      status VARCHAR(50) NOT NULL DEFAULT 'ACTIVE',
      checkInRemarks TEXT,
      checkOutReason TEXT,
      checkOutRemarks TEXT,
      noticePeriodServed BOOLEAN DEFAULT TRUE,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_stay_history_student ON stay_history(studentId);
    CREATE INDEX IF NOT EXISTS idx_stay_history_status ON stay_history(status);
  `).catch(() => {});

  // 13. Checkout Settlements Table (Phase 2)
  await db.query(`
    CREATE TABLE IF NOT EXISTS settlements (
      id SERIAL PRIMARY KEY,
      settlementNumber VARCHAR(100) UNIQUE NOT NULL,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      stayId INTEGER REFERENCES stay_history(id) ON DELETE SET NULL,
      checkOutDate TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      securityDepositHeld NUMERIC NOT NULL DEFAULT 0,
      pendingRentAmount NUMERIC NOT NULL DEFAULT 0,
      maintenanceCharges NUMERIC NOT NULL DEFAULT 0,
      damageCharges NUMERIC NOT NULL DEFAULT 0,
      otherCharges NUMERIC NOT NULL DEFAULT 0,
      totalDeductions NUMERIC NOT NULL DEFAULT 0,
      netPayableAmount NUMERIC NOT NULL DEFAULT 0,
      refundAmount NUMERIC NOT NULL DEFAULT 0,
      amountCollected NUMERIC NOT NULL DEFAULT 0,
      refundMode VARCHAR(50),
      paymentReference VARCHAR(255),
      status VARCHAR(50) NOT NULL DEFAULT 'COMPLETED',
      notes TEXT,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_settlements_student ON settlements(studentId);
  `).catch(() => {});

  // 14. Security Deposits Table (Phase 4)
  await db.query(`
    CREATE TABLE IF NOT EXISTS security_deposits (
      id SERIAL PRIMARY KEY,
      depositNumber VARCHAR(100) UNIQUE NOT NULL,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      transactionType VARCHAR(50) NOT NULL CHECK (transactionType IN ('COLLECTION', 'REFUND', 'DEDUCTION', 'ADJUSTMENT')),
      category VARCHAR(100) NOT NULL DEFAULT 'ADMISSION_DEPOSIT',
      amount NUMERIC NOT NULL,
      balanceAfter NUMERIC NOT NULL DEFAULT 0,
      paymentMode VARCHAR(50) NOT NULL DEFAULT 'UPI',
      referenceNumber VARCHAR(255),
      reason TEXT,
      status VARCHAR(50) NOT NULL DEFAULT 'COMPLETED' CHECK (status IN ('COMPLETED', 'PENDING', 'CANCELLED')),
      settlementId INTEGER REFERENCES settlements(id) ON DELETE SET NULL,
      recordedBy VARCHAR(255) DEFAULT 'Hostel Management',
      transactionDate TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    ALTER TABLE students
      ADD COLUMN IF NOT EXISTS depositStatus VARCHAR(50) NOT NULL DEFAULT 'HELD',
      ADD COLUMN IF NOT EXISTS depositRefundedAmount NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS depositDeductionsAmount NUMERIC NOT NULL DEFAULT 0;

    CREATE INDEX IF NOT EXISTS idx_security_deposits_student ON security_deposits(studentId);
    CREATE INDEX IF NOT EXISTS idx_security_deposits_type ON security_deposits(transactionType);
    CREATE INDEX IF NOT EXISTS idx_security_deposits_status ON security_deposits(status);
    CREATE INDEX IF NOT EXISTS idx_security_deposits_date ON security_deposits(transactionDate DESC);
  `).catch((err) => { console.error('Deposit migration notice:', err.message); });

  // Backfill initial deposit collection records for active students with depositAmount > 0 if not present
  await db.query(`
    INSERT INTO security_deposits (depositNumber, studentId, transactionType, category, amount, balanceAfter, paymentMode, reason, status, transactionDate)
    SELECT 
      'DEP-COL-' || LPAD(s.id::text, 4, '0') || '-INIT',
      s.id,
      'COLLECTION',
      'ADMISSION_DEPOSIT',
      COALESCE(s.depositAmount, 3000),
      COALESCE(s.depositAmount, 3000),
      'Online/Admission',
      'Initial admission security deposit',
      'COMPLETED',
      COALESCE(s.joinDate, s.createdAt)
    FROM students s
    WHERE COALESCE(s.depositAmount, 0) > 0
    AND NOT EXISTS (SELECT 1 FROM security_deposits sd WHERE sd.studentId = s.id)
    ON CONFLICT (depositNumber) DO NOTHING;
  `).catch((err) => { console.error('Deposit backfill notice:', err.message); });

  // Phase 4: Seed default deposit settings if not present
  const defaultDepositSettings = [
    { key: 'depositAmount', value: '3000' },
    { key: 'depositRefundPolicy', value: 'Security deposits are fully refundable within 3-5 business days of checkout after room inspection and clearance of pending dues.' }
  ];
  for (const ds of defaultDepositSettings) {
    await db.query(`
      INSERT INTO hostelSettings (key, value)
      VALUES ($1, $2)
      ON CONFLICT (key) DO NOTHING
    `, [ds.key, ds.value]);
  }

  // Backfill initial active stay record for current residents if not yet tracked
  await db.query(`
    INSERT INTO stay_history (studentId, roomId, bedId, checkInDate, status, checkInRemarks)
    SELECT s.id, s.roomId, s.bedId, COALESCE(s.checkInDate, s.joinDate, s.createdAt), 'ACTIVE', 'Initial stay record'
    FROM students s
    WHERE s.roomId IS NOT NULL AND s.status = 'active'
    AND NOT EXISTS (SELECT 1 FROM stay_history sh WHERE sh.studentId = s.id AND sh.status = 'ACTIVE')
  `).catch(() => {});

  // 11. Create Performance Indexes
  // 15. Complaints & Maintenance Table (Phase 6)
  await db.query(`
    CREATE TABLE IF NOT EXISTS complaints (
      id SERIAL PRIMARY KEY,
      complaintNumber VARCHAR(100) UNIQUE NOT NULL,
      studentId INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      roomId INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
      bedId INTEGER REFERENCES beds(id) ON DELETE SET NULL,
      category VARCHAR(100) NOT NULL,
      title VARCHAR(255),
      description TEXT NOT NULL,
      imageUrl TEXT,
      priority VARCHAR(50) NOT NULL DEFAULT 'Medium',
      status VARCHAR(50) NOT NULL DEFAULT 'Open',
      assignedTo VARCHAR(255),
      assignedPhone VARCHAR(50),
      assignedAt TIMESTAMP,
      adminRemarks TEXT,
      resolutionNotes TEXT,
      resolvedAt TIMESTAMP,
      repairCost NUMERIC NOT NULL DEFAULT 0,
      costPaidBy VARCHAR(50) DEFAULT 'Hostel',
      invoiceRef VARCHAR(255),
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    ALTER TABLE complaints DROP CONSTRAINT IF EXISTS complaints_status_check;
    ALTER TABLE complaints
      ADD COLUMN IF NOT EXISTS complaintNumber VARCHAR(100),
      ADD COLUMN IF NOT EXISTS roomId INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS bedId INTEGER REFERENCES beds(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS title VARCHAR(255),
      ADD COLUMN IF NOT EXISTS imageUrl TEXT,
      ADD COLUMN IF NOT EXISTS priority VARCHAR(50) NOT NULL DEFAULT 'Medium',
      ADD COLUMN IF NOT EXISTS assignedTo VARCHAR(255),
      ADD COLUMN IF NOT EXISTS assignedPhone VARCHAR(50),
      ADD COLUMN IF NOT EXISTS assignedAt TIMESTAMP,
      ADD COLUMN IF NOT EXISTS adminRemarks TEXT,
      ADD COLUMN IF NOT EXISTS resolutionNotes TEXT,
      ADD COLUMN IF NOT EXISTS resolvedAt TIMESTAMP,
      ADD COLUMN IF NOT EXISTS repairCost NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS costPaidBy VARCHAR(50) DEFAULT 'Hostel',
      ADD COLUMN IF NOT EXISTS invoiceRef VARCHAR(255),
      ADD COLUMN IF NOT EXISTS createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      ADD COLUMN IF NOT EXISTS updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP;

    UPDATE complaints 
    SET complaintNumber = 'CMP-' || TO_CHAR(COALESCE(createdAt, CURRENT_TIMESTAMP), 'YYYY') || '-' || LPAD(id::text, 5, '0')
    WHERE complaintNumber IS NULL;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_complaints_number ON complaints(complaintNumber);
    CREATE INDEX IF NOT EXISTS idx_complaints_student ON complaints(studentId);
    CREATE INDEX IF NOT EXISTS idx_complaints_status ON complaints(status);
    CREATE INDEX IF NOT EXISTS idx_complaints_category ON complaints(category);
    CREATE INDEX IF NOT EXISTS idx_complaints_created ON complaints(createdAt DESC);
  `).catch((err) => { console.error('Complaints migration notice:', err.message); });

  // 16. Food & Mess Management Tables (Phase 9)
  await db.query(`
    CREATE TABLE IF NOT EXISTS food_menu (
      id SERIAL PRIMARY KEY,
      dayOfWeek VARCHAR(20) NOT NULL,
      mealType VARCHAR(50) NOT NULL,
      items TEXT NOT NULL,
      specialItem VARCHAR(255),
      timings VARCHAR(100) NOT NULL,
      isVegetarian BOOLEAN DEFAULT TRUE,
      status VARCHAR(50) NOT NULL DEFAULT 'PUBLISHED',
      updatedBy VARCHAR(255) DEFAULT 'Hostel Administration',
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (dayOfWeek, mealType)
    );

    CREATE TABLE IF NOT EXISTS student_food_preferences (
      id SERIAL PRIMARY KEY,
      studentId INTEGER NOT NULL UNIQUE REFERENCES students(id) ON DELETE CASCADE,
      dietaryType VARCHAR(50) NOT NULL DEFAULT 'NON_VEG',
      isMessOpted BOOLEAN NOT NULL DEFAULT TRUE,
      monthlyMessFee NUMERIC NOT NULL DEFAULT 0,
      allergies TEXT,
      specialInstructions TEXT,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_food_menu_day ON food_menu(dayOfWeek);
    CREATE INDEX IF NOT EXISTS idx_food_menu_status ON food_menu(status);
    CREATE INDEX IF NOT EXISTS idx_food_pref_student ON student_food_preferences(studentId);
    CREATE INDEX IF NOT EXISTS idx_food_pref_diet ON student_food_preferences(dietaryType);

    ALTER TABLE food_menu
      ADD COLUMN IF NOT EXISTS applicableDate DATE,
      ADD COLUMN IF NOT EXISTS imageUrl TEXT;

    CREATE TABLE IF NOT EXISTS food_menu_items (
      id SERIAL PRIMARY KEY,
      dayOfWeek VARCHAR(20) NOT NULL,
      mealType VARCHAR(50) NOT NULL,
      itemName VARCHAR(255) NOT NULL,
      description TEXT,
      applicableDate DATE,
      displayOrder INTEGER NOT NULL DEFAULT 1,
      imageUrl TEXT,
      isVegetarian BOOLEAN DEFAULT TRUE,
      isSpecial BOOLEAN DEFAULT FALSE,
      timings VARCHAR(100),
      status VARCHAR(50) NOT NULL DEFAULT 'PUBLISHED',
      createdBy VARCHAR(255) DEFAULT 'Hostel Administration',
      updatedBy VARCHAR(255) DEFAULT 'Hostel Administration',
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_food_items_day_meal ON food_menu_items(dayOfWeek, mealType);
    CREATE INDEX IF NOT EXISTS idx_food_items_date ON food_menu_items(applicableDate);
    CREATE INDEX IF NOT EXISTS idx_food_items_status ON food_menu_items(status);
    CREATE INDEX IF NOT EXISTS idx_food_items_order ON food_menu_items(displayOrder ASC, id ASC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_food_items_unique
      ON food_menu_items (LOWER(dayOfWeek), LOWER(mealType), LOWER(itemName), COALESCE(applicableDate, DATE '1970-01-01'));
  `).catch((err) => { console.error('Food tables creation notice:', err.message); });

  // Seed default 7-day food menu if empty
  const { rows: menuCountRows } = await db.query('SELECT COUNT(*) as count FROM food_menu');
  if (parseInt(menuCountRows[0].count) === 0) {
    const defaultWeeklyMenu = [
      // Monday
      { dayOfWeek: 'Monday', mealType: 'Breakfast', items: 'Idli, Medu Vada, Coconut Chutney & Hot Sambhar', specialItem: null, timings: '7:30 AM - 9:30 AM', isVegetarian: true },
      { dayOfWeek: 'Monday', mealType: 'Lunch', items: 'Steamed Rice, Tomato Dal, Bhendi Fry, Rasam & Curd', specialItem: null, timings: '12:30 PM - 2:30 PM', isVegetarian: true },
      { dayOfWeek: 'Monday', mealType: 'Dinner', items: 'Hot Chapatis, Mix Veg Kurma, Steamed Rice, Dal & Curd', specialItem: null, timings: '7:30 PM - 9:30 PM', isVegetarian: true },

      // Tuesday
      { dayOfWeek: 'Tuesday', mealType: 'Breakfast', items: 'Mysore Bonda / Puri Bhaji with Chutney', specialItem: null, timings: '7:30 AM - 9:30 AM', isVegetarian: true },
      { dayOfWeek: 'Tuesday', mealType: 'Lunch', items: 'Steamed Rice, Dosakaya Pappu, Aloo Fry, Sambar & Curd', specialItem: null, timings: '12:30 PM - 2:30 PM', isVegetarian: true },
      { dayOfWeek: 'Tuesday', mealType: 'Dinner', items: 'Steamed Rice, Palak Dal, Rasam, Boiled Eggs / Paneer Curry & Curd', specialItem: 'Boiled Eggs / Paneer Curry', timings: '7:30 PM - 9:30 PM', isVegetarian: false },

      // Wednesday
      { dayOfWeek: 'Wednesday', mealType: 'Breakfast', items: 'Upma / Semiya with Peanut Chutney & Tea/Coffee', specialItem: null, timings: '7:30 AM - 9:30 AM', isVegetarian: true },
      { dayOfWeek: 'Wednesday', mealType: 'Lunch', items: 'Steamed Rice, Majjiga Pulusu, Dondakaya Fry, Dal & Curd', specialItem: null, timings: '12:30 PM - 2:30 PM', isVegetarian: true },
      { dayOfWeek: 'Wednesday', mealType: 'Dinner', items: 'Special Chicken Curry / Paneer Butter Masala, Chapatis, Steamed Rice & Curd', specialItem: 'Special Chicken Curry / Paneer Butter Masala', timings: '7:30 PM - 9:30 PM', isVegetarian: false },

      // Thursday
      { dayOfWeek: 'Thursday', mealType: 'Breakfast', items: 'Masala Dosa, Karam Dosa with Sambhar & Chutney', specialItem: null, timings: '7:30 AM - 9:30 AM', isVegetarian: true },
      { dayOfWeek: 'Thursday', mealType: 'Lunch', items: 'Steamed Rice, Palakura Pappu, Gobi Fry, Rasam & Curd', specialItem: null, timings: '12:30 PM - 2:30 PM', isVegetarian: true },
      { dayOfWeek: 'Thursday', mealType: 'Dinner', items: 'Bagara Rice, Veg Korma / Egg Masala, Chapatis & Curd', specialItem: 'Bagara Rice & Egg Masala', timings: '7:30 PM - 9:30 PM', isVegetarian: true },

      // Friday
      { dayOfWeek: 'Friday', mealType: 'Breakfast', items: 'Uggani / Upma with Mirchi Bajji & Chutney', specialItem: null, timings: '7:30 AM - 9:30 AM', isVegetarian: true },
      { dayOfWeek: 'Friday', mealType: 'Lunch', items: 'Steamed Rice, Pappu Charu, Aratikaya Fry, Papad & Curd', specialItem: null, timings: '12:30 PM - 2:30 PM', isVegetarian: true },
      { dayOfWeek: 'Friday', mealType: 'Dinner', items: 'Chapatis, Egg Masala / Veg Kurma, Steamed Rice, Rasam & Curd', specialItem: 'Egg Masala / Veg Kurma', timings: '7:30 PM - 9:30 PM', isVegetarian: false },

      // Saturday
      { dayOfWeek: 'Saturday', mealType: 'Breakfast', items: 'Hot Poha / Chapatis with Aloo Kurma', specialItem: null, timings: '7:30 AM - 9:30 AM', isVegetarian: true },
      { dayOfWeek: 'Saturday', mealType: 'Lunch', items: 'Steamed Rice, Mudda Pappu, Avakaya Mango Pickle, Pure Ghee, Rasam & Curd', specialItem: 'Mudda Pappu & Avakaya with Ghee', timings: '12:30 PM - 2:30 PM', isVegetarian: true },
      { dayOfWeek: 'Saturday', mealType: 'Dinner', items: 'Steamed Rice, Sambhar, Meal Maker Curry, Papad & Curd', specialItem: null, timings: '7:30 PM - 9:30 PM', isVegetarian: true },

      // Sunday
      { dayOfWeek: 'Sunday', mealType: 'Breakfast', items: 'Onion Dosa with Hot Sambhar & Ginger Chutney', specialItem: null, timings: '7:30 AM - 9:30 AM', isVegetarian: true },
      { dayOfWeek: 'Sunday', mealType: 'Lunch', items: 'Special Chicken Dum Biryani / Veg Paneer Biryani, Mirchi Ka Salan, Onion Raitha & Sweet', specialItem: 'Special Sunday Biryani Feast', timings: '12:30 PM - 2:30 PM', isVegetarian: false },
      { dayOfWeek: 'Sunday', mealType: 'Dinner', items: 'Steamed Rice, Pepper Rasam, Aloo Fry & Curd', specialItem: null, timings: '7:30 PM - 9:30 PM', isVegetarian: true }
    ];

    for (const item of defaultWeeklyMenu) {
      await db.query(`
        INSERT INTO food_menu (dayOfWeek, mealType, items, specialItem, timings, isVegetarian, status)
        VALUES ($1, $2, $3, $4, $5, $6, 'PUBLISHED')
        ON CONFLICT (dayOfWeek, mealType) DO NOTHING
      `, [item.dayOfWeek, item.mealType, item.items, item.specialItem, item.timings, item.isVegetarian]);
    }
    console.log('Seeded standard 7-day South Indian weekly food menu.');
  }

  // Backfill structured individual items from food_menu if food_menu_items is empty
  try {
    const { rows: itemCntRows } = await db.query('SELECT COUNT(*)::int as count FROM food_menu_items');
    if (parseInt(itemCntRows[0]?.count || 0, 10) === 0) {
      const { rows: existingMenuRows } = await db.query('SELECT * FROM food_menu ORDER BY id ASC');
      for (const fm of existingMenuRows) {
        const day = fm.dayofweek || fm.dayOfWeek;
        const meal = fm.mealtype || fm.mealType;
        const rawItems = String(fm.items || '');
        const parts = rawItems
          .split(/,|\s+&\s+/)
          .map(s => s.trim())
          .filter(Boolean);
        let order = 1;
        for (const name of parts) {
          const specialTxt = (fm.specialitem || fm.specialItem || '').toLowerCase();
          const isSpec = specialTxt ? name.toLowerCase().includes(specialTxt.split('/')[0].trim()) : false;
          await db.query(`
            INSERT INTO food_menu_items (
              dayOfWeek, mealType, itemName, description, applicableDate,
              displayOrder, imageUrl, isVegetarian, isSpecial, timings, status, updatedBy
            ) VALUES ($1, $2, $3, NULL, NULL, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT DO NOTHING
          `, [
            day,
            meal,
            name,
            order++,
            fm.imageurl || fm.imageUrl || null,
            fm.isvegetarian !== false,
            isSpec,
            fm.timings || null,
            fm.status || 'PUBLISHED',
            fm.updatedby || fm.updatedBy || 'Hostel Administration'
          ]);
        }
      }
      console.log('Backfilled food_menu_items from weekly food_menu.');
    }
  } catch (err) {
    console.error('Food items backfill notice:', err.message);
  }

  // Seed default mess configuration settings
  const defaultMessSettings = [
    { key: 'messEnabled', value: 'true' },
    { key: 'messIncludedInRent', value: 'true' },
    { key: 'messMonthlyFee', value: '2500' },
    { key: 'breakfastTimings', value: '7:30 AM - 9:30 AM' },
    { key: 'lunchTimings', value: '12:30 PM - 2:30 PM' },
    { key: 'dinnerTimings', value: '7:30 PM - 9:30 PM' }
  ];
  for (const ms of defaultMessSettings) {
    await db.query(`
      INSERT INTO hostelSettings (key, value)
      VALUES ($1, $2)
      ON CONFLICT (key) DO NOTHING
    `, [ms.key, ms.value]).catch(() => {});
  }

  // 18. Announcements Table (Phase 10)
  await db.query(`
    CREATE TABLE IF NOT EXISTS announcements (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      content TEXT NOT NULL,
      category VARCHAR(100) NOT NULL DEFAULT 'HOSTEL',
      priority VARCHAR(50) NOT NULL DEFAULT 'Normal',
      targetAudience VARCHAR(50) NOT NULL DEFAULT 'ALL',
      isActive BOOLEAN NOT NULL DEFAULT TRUE,
      postedBy VARCHAR(255) DEFAULT 'Hostel Administration',
      startsAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      expiresAt TIMESTAMP,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_announcements_active ON announcements(isActive);
    CREATE INDEX IF NOT EXISTS idx_announcements_category ON announcements(category);
    CREATE INDEX IF NOT EXISTS idx_announcements_priority ON announcements(priority);
    CREATE INDEX IF NOT EXISTS idx_announcements_expires ON announcements(expiresAt);
    CREATE INDEX IF NOT EXISTS idx_announcements_created ON announcements(createdAt DESC);
  `).catch((err) => { console.error('Announcements migration notice:', err.message); });

  // Seed default announcements if empty
  const { rows: annCountRows } = await db.query('SELECT COUNT(*) as count FROM announcements');
  if (parseInt(annCountRows[0].count) === 0) {
    const defaultAnnouncements = [
      {
        title: '🍳 Sunday Special Biryani Timing Updated',
        content: 'Sunday Chicken Dum Biryani & Paneer Biryani lunch will be served from 12:30 PM to 2:30 PM. Please arrive on time in the dining block.',
        category: 'DINING',
        priority: 'Normal',
        targetAudience: 'ALL',
        postedBy: 'Mess Committee'
      },
      {
        title: '💧 Water Supply & Overhead Pipeline Maintenance',
        content: 'Scheduled overhead tank cleaning and pipeline maintenance this Saturday from 10:00 AM to 1:00 PM. Kindly plan your water usage accordingly.',
        category: 'MAINTENANCE',
        priority: 'Important',
        targetAudience: 'ALL',
        postedBy: 'Hostel Maintenance'
      },
      {
        title: '📶 High-Speed 300 Mbps Wi-Fi Upgraded',
        content: 'Local hostel optical fiber broadband has been upgraded to 300 Mbps across Floor 1, Floor 2, and Penthouse. Connect with the credentials posted in the block corridors.',
        category: 'HOSTEL',
        priority: 'Normal',
        targetAudience: 'ALL',
        postedBy: 'Hostel Administration'
      }
    ];

    for (const ann of defaultAnnouncements) {
      await db.query(`
        INSERT INTO announcements (title, content, category, priority, targetAudience, postedBy, isActive)
        VALUES ($1, $2, $3, $4, $5, $6, TRUE)
      `, [ann.title, ann.content, ann.category, ann.priority, ann.targetAudience, ann.postedBy]);
    }
    console.log('Seeded default hostel announcements.');
  }

  // 19. Expenses Table (Phase 5 & Phase 11: Hostel Expenses, Accounting & Reports)
  await db.query(`
    CREATE TABLE IF NOT EXISTS expenses (
      id SERIAL PRIMARY KEY,
      expenseNumber VARCHAR(100),
      category VARCHAR(100) NOT NULL,
      title VARCHAR(255) NOT NULL,
      amount NUMERIC(12, 2) NOT NULL,
      expenseDate DATE NOT NULL DEFAULT CURRENT_DATE,
      billingMonth VARCHAR(50),
      paymentMode VARCHAR(100) DEFAULT 'Cash',
      paidTo VARCHAR(255),
      vendorName VARCHAR(255),
      invoiceRef VARCHAR(255),
      referenceNumber VARCHAR(255),
      paymentStatus VARCHAR(50) NOT NULL DEFAULT 'paid',
      billUrl TEXT,
      billPublicId VARCHAR(255),
      notes TEXT,
      recordedBy VARCHAR(255) DEFAULT 'Hostel Administration',
      createdBy INTEGER REFERENCES users(id) ON DELETE SET NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expenseDate DESC);
    CREATE INDEX IF NOT EXISTS idx_expenses_month ON expenses(billingMonth);
    CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category);
    ALTER TABLE expenses
      ADD COLUMN IF NOT EXISTS expenseNumber VARCHAR(100),
      ADD COLUMN IF NOT EXISTS billingMonth VARCHAR(50),
      ADD COLUMN IF NOT EXISTS paidTo VARCHAR(255),
      ADD COLUMN IF NOT EXISTS vendorName VARCHAR(255),
      ADD COLUMN IF NOT EXISTS invoiceRef VARCHAR(255),
      ADD COLUMN IF NOT EXISTS referenceNumber VARCHAR(255),
      ADD COLUMN IF NOT EXISTS paymentStatus VARCHAR(50) DEFAULT 'paid',
      ADD COLUMN IF NOT EXISTS billUrl TEXT,
      ADD COLUMN IF NOT EXISTS billPublicId VARCHAR(255),
      ADD COLUMN IF NOT EXISTS recordedBy VARCHAR(255) DEFAULT 'Hostel Administration',
      ADD COLUMN IF NOT EXISTS createdBy INTEGER REFERENCES users(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_expenses_status ON expenses(paymentStatus);
  `).catch((err) => { console.error('Expenses table migration notice:', err.message); });

  // Seed default operating expenses if empty
  const { rows: expCountRows } = await db.query('SELECT COUNT(*) as count FROM expenses');
  if (parseInt(expCountRows[0].count) === 0) {
    const defaultExpenses = [
      {
        expenseNumber: 'EXP-2026-001',
        category: 'Electricity & Utilities',
        title: 'TSSPDCL Commercial Electricity Bill - Oct 2026',
        amount: 14850,
        expenseDate: '2026-10-10',
        billingMonth: '2026-10',
        paymentMode: 'NetBanking / UPI',
        paidTo: 'Telangana Southern Power Distribution Co Ltd',
        invoiceRef: 'TSSPDCL-OCT-8842',
        notes: 'Monthly power consumption for Block A, B and Penthouse.'
      },
      {
        expenseNumber: 'EXP-2026-002',
        category: 'Water Supply & Tankers',
        title: 'HMWSSB Water Tankers Refill (3 Loads)',
        amount: 3600,
        expenseDate: '2026-10-15',
        billingMonth: '2026-10',
        paymentMode: 'Cash / UPI',
        paidTo: 'Sri Laxmi Water Tanker Services',
        invoiceRef: 'SLW-412',
        notes: 'Overhead tank refilling during pipeline maintenance.'
      },
      {
        expenseNumber: 'EXP-2026-003',
        category: 'Food & Provisions',
        title: 'Wholesale Grocery & Rice Bags Supply',
        amount: 32400,
        expenseDate: '2026-10-02',
        billingMonth: '2026-10',
        paymentMode: 'Bank Transfer',
        paidTo: 'Balaji Wholesale Kirana & General Stores',
        invoiceRef: 'BWK-9921',
        notes: 'Sonamasuri raw rice 5 bags, dal, edible oil tins & spices for mess.'
      },
      {
        expenseNumber: 'EXP-2026-004',
        category: 'Internet & Wi-Fi',
        title: 'ACT Fibernet Commercial High-Speed 300 Mbps',
        amount: 2850,
        expenseDate: '2026-10-05',
        billingMonth: '2026-10',
        paymentMode: 'Auto-Debit',
        paidTo: 'Atria Convergence Technologies Ltd',
        invoiceRef: 'ACT-OCT-5510',
        notes: 'Dedicated 300Mbps fiber internet connection for all resident floors.'
      },
      {
        expenseNumber: 'EXP-2026-005',
        category: 'Repairs & Maintenance',
        title: 'Plumbing & Bathroom Fittings Repair',
        amount: 2400,
        expenseDate: '2026-10-18',
        billingMonth: '2026-10',
        paymentMode: 'UPI',
        paidTo: 'Srinivas Sanitary Works',
        invoiceRef: 'SAN-104',
        notes: 'Replaced floor 2 flush valves and tap washers.'
      },
      {
        expenseNumber: 'EXP-2026-006',
        category: 'Staff Salaries & Wages',
        title: 'Housekeeping Staff Monthly Wages',
        amount: 18000,
        expenseDate: '2026-10-05',
        billingMonth: '2026-10',
        paymentMode: 'Bank Transfer',
        paidTo: 'Hostel Maintenance Staff',
        invoiceRef: 'WAGE-OCT-26',
        notes: 'Monthly cleaning, cooking assistance and floor maintenance.'
      }
    ];

    for (const exp of defaultExpenses) {
      await db.query(`
        INSERT INTO expenses (expenseNumber, category, title, amount, expenseDate, billingMonth, paymentMode, paidTo, invoiceRef, notes)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `, [exp.expenseNumber, exp.category, exp.title, exp.amount, exp.expenseDate, exp.billingMonth, exp.paymentMode, exp.paidTo, exp.invoiceRef, exp.notes]);
    }
    console.log('Seeded default hostel operating expenses.');
  }

  // 20. Visitors Table (Phase 11: Reports & Analytics)
  await db.query(`
    CREATE TABLE IF NOT EXISTS visitors (
      id SERIAL PRIMARY KEY,
      studentId INTEGER REFERENCES students(id) ON DELETE SET NULL,
      visitorName VARCHAR(255) NOT NULL,
      phone VARCHAR(50) NOT NULL,
      relation VARCHAR(100) NOT NULL DEFAULT 'Parent',
      purpose VARCHAR(255) NOT NULL,
      entryTime TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      exitTime TIMESTAMP,
      idProofType VARCHAR(100) DEFAULT 'Aadhaar',
      idProofNumber VARCHAR(100),
      roomNumber VARCHAR(50),
      gatePassNumber VARCHAR(100),
      remarks TEXT,
      recordedBy VARCHAR(255) DEFAULT 'Main Gate Security',
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_visitors_entry ON visitors(entryTime DESC);
    CREATE INDEX IF NOT EXISTS idx_visitors_student ON visitors(studentId);
  `).catch((err) => { console.error('Visitors table migration notice:', err.message); });

  // Seed default visitor logs if empty
  const { rows: visCountRows } = await db.query('SELECT COUNT(*) as count FROM visitors');
  if (parseInt(visCountRows[0].count) === 0) {
    const { rows: firstStudent } = await db.query('SELECT s.id, r.roomNumber FROM students s LEFT JOIN rooms r ON s.roomId = r.id LIMIT 1');
    const sId = firstStudent[0]?.id || null;
    const rNo = firstStudent[0]?.roomnumber || '101';

    const defaultVisitors = [
      {
        studentId: sId,
        visitorName: 'M. Venkat Reddy',
        phone: '9848012345',
        relation: 'Father',
        purpose: 'Semester college fee payment & meeting ward',
        entryTime: '2026-10-18 10:15:00',
        exitTime: '2026-10-18 12:45:00',
        idProofType: 'Aadhaar Card',
        idProofNumber: 'XXXX-XXXX-4589',
        roomNumber: rNo,
        gatePassNumber: 'GP-2026-001',
        remarks: 'Allowed up to visitor lounge on Ground Floor.'
      },
      {
        studentId: sId,
        visitorName: 'R. Keshava Rao',
        phone: '9701234567',
        relation: 'Local Guardian',
        purpose: 'Handover medicine and winter clothing',
        entryTime: '2026-10-22 17:30:00',
        exitTime: '2026-10-22 18:20:00',
        idProofType: 'Driving License',
        idProofNumber: 'TS-08-DL-9821',
        roomNumber: rNo,
        gatePassNumber: 'GP-2026-002',
        remarks: 'Items verified at security desk.'
      },
      {
        studentId: sId,
        visitorName: 'S. Tarun Kumar',
        phone: '9123456780',
        relation: 'Friend / Classmate',
        purpose: 'Engineering Group Study & Project work',
        entryTime: '2026-10-25 14:00:00',
        exitTime: '2026-10-25 17:00:00',
        idProofType: 'College ID Card',
        idProofNumber: 'AURORA-24-CS-042',
        roomNumber: rNo,
        gatePassNumber: 'GP-2026-003',
        remarks: 'Study allowed in Library / Visitor Zone.'
      }
    ];

    for (const vis of defaultVisitors) {
      await db.query(`
        INSERT INTO visitors (studentId, visitorName, phone, relation, purpose, entryTime, exitTime, idProofType, idProofNumber, roomNumber, gatePassNumber, remarks)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      `, [vis.studentId, vis.visitorName, vis.phone, vis.relation, vis.purpose, vis.entryTime, vis.exitTime, vis.idProofType, vis.idProofNumber, vis.roomNumber, vis.gatePassNumber, vis.remarks]);
    }
    console.log('Seeded default visitor logs.');
  }

  // 21. Create Performance Indexes
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_beds_roomid ON beds(roomId);
    CREATE INDEX IF NOT EXISTS idx_beds_status ON beds(status);
    CREATE INDEX IF NOT EXISTS idx_beds_userid ON beds(userId);
    CREATE INDEX IF NOT EXISTS idx_students_roomid ON students(roomId);
    CREATE INDEX IF NOT EXISTS idx_students_bedid ON students(bedId);
    CREATE INDEX IF NOT EXISTS idx_students_userid ON students(userId);
    CREATE INDEX IF NOT EXISTS idx_students_submittedat ON students(submittedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_students_createdat ON students(createdAt DESC);
    CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(expenseDate);
    CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category);
    CREATE INDEX IF NOT EXISTS idx_expenses_status ON expenses(paymentStatus);
  `).catch((err) => { console.error('Index creation notice:', err.message); });

  // Seed or update default admin credentials
  const defaultAdminEmail = 'joelramireddy@gmail.com';
  const defaultAdminPassword = 'pardhusadhu5@gmail.com';
  const hashedAdminPassword = await bcrypt.hash(defaultAdminPassword, 10);

  const { rows: adminRows } = await db.query('SELECT * FROM users WHERE email = $1', [defaultAdminEmail]);
  if (!adminRows[0]) {
    await db.query(
      `INSERT INTO users (name, email, phone, password, role) VALUES ($1, $2, $3, $4, $5)`,
      ['Joel Ramireddy', defaultAdminEmail, '9885297517', hashedAdminPassword, 'admin']
    );
    console.log('Seeded admin account: ' + defaultAdminEmail);
  } else {
    // Keep admin password synchronized with configured credentials
    await db.query('UPDATE users SET password = $1, role = $2 WHERE email = $3', [hashedAdminPassword, 'admin', defaultAdminEmail]);
    console.log('Updated admin credentials for: ' + defaultAdminEmail);
  }

  // Check if standard rooms (101, 102, 201, 301, etc.) exist
  const { rows: existingRooms } = await db.query("SELECT COUNT(*) as count FROM rooms WHERE roomNumber = '101'");
  if (parseInt(existingRooms[0].count) === 0) {
    // Clear legacy unformatted rooms if any
    await db.query('DELETE FROM allocations');
    await db.query('UPDATE students SET roomId = NULL, bedId = NULL');
    await db.query('DELETE FROM beds');
    await db.query('DELETE FROM rooms');

    await db.query('BEGIN');
    try {
      const mockRooms = [
        // FLOOR 1 — 6 ROOMS
        { roomNumber: '101', capacity: 5, monthlyFee: 8500, floor: 'Floor 1', block: 'Main Block', roomType: '5 Sharing' },
        { roomNumber: '102', capacity: 5, monthlyFee: 8500, floor: 'Floor 1', block: 'Main Block', roomType: '5 Sharing' },
        { roomNumber: '103', capacity: 5, monthlyFee: 8500, floor: 'Floor 1', block: 'Main Block', roomType: '5 Sharing' },
        { roomNumber: '104', capacity: 5, monthlyFee: 8500, floor: 'Floor 1', block: 'Main Block', roomType: '5 Sharing' },
        { roomNumber: '105', capacity: 4, monthlyFee: 9000, floor: 'Floor 1', block: 'Main Block', roomType: '4 Sharing' },
        { roomNumber: '106', capacity: 4, monthlyFee: 9000, floor: 'Floor 1', block: 'Main Block', roomType: '4 Sharing' },

        // FLOOR 2 — 6 ROOMS
        { roomNumber: '201', capacity: 5, monthlyFee: 8500, floor: 'Floor 2', block: 'Main Block', roomType: '5 Sharing' },
        { roomNumber: '202', capacity: 5, monthlyFee: 8500, floor: 'Floor 2', block: 'Main Block', roomType: '5 Sharing' },
        { roomNumber: '203', capacity: 5, monthlyFee: 8500, floor: 'Floor 2', block: 'Main Block', roomType: '5 Sharing' },
        { roomNumber: '204', capacity: 5, monthlyFee: 8500, floor: 'Floor 2', block: 'Main Block', roomType: '5 Sharing' },
        { roomNumber: '205', capacity: 4, monthlyFee: 9000, floor: 'Floor 2', block: 'Main Block', roomType: '4 Sharing' },
        { roomNumber: '206', capacity: 4, monthlyFee: 9000, floor: 'Floor 2', block: 'Main Block', roomType: '4 Sharing' },

        // FLOOR 3 — PENTHOUSE — 3 ROOMS
        { roomNumber: '301', capacity: 4, monthlyFee: 9500, floor: 'Floor 3 — Penthouse', block: 'Penthouse', roomType: '4 Sharing' },
        { roomNumber: '302', capacity: 4, monthlyFee: 9500, floor: 'Floor 3 — Penthouse', block: 'Penthouse', roomType: '4 Sharing' },
        { roomNumber: '303', capacity: 5, monthlyFee: 9000, floor: 'Floor 3 — Penthouse', block: 'Penthouse', roomType: '5 Sharing' }
      ];

      function getBedLetter(index) {
        let letter = '';
        let i = parseInt(index);
        while (i > 0) {
          let rem = (i - 1) % 26;
          letter = String.fromCharCode(65 + rem) + letter;
          i = Math.floor((i - 1) / 26);
        }
        return letter;
      }

      for (const room of mockRooms) {
        const { rows: roomResult } = await db.query(
          `INSERT INTO rooms (roomNumber, capacity, monthlyFee, floor, block, roomType, status) 
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [room.roomNumber, room.capacity, room.monthlyFee, room.floor, room.block, room.roomType, 'active']
        );
        const roomId = roomResult[0].id;

        for (let b = 1; b <= room.capacity; b++) {
          const bedLabel = `${room.roomNumber}-${getBedLetter(b)}`;
          await db.query(
            `INSERT INTO beds (roomId, bedNumber, bedLabel, status) VALUES ($1, $2, $3, $4)`,
            [roomId, b, bedLabel, 'vacant']
          );
        }
      }
      await db.query('COMMIT');
      console.log('Seeded Akshaya Deluxe Hostel rooms (Floor 1, Floor 2, Floor 3 — Penthouse) with alphabetical beds.');
    } catch (err) {
      await db.query('ROLLBACK');
      console.error('Room Seeding Error:', err);
    }
  }

  // Seed default hostel settings if empty
  const { rows: settingsCounts } = await db.query('SELECT COUNT(*) as count FROM hostelSettings');
  if (parseInt(settingsCounts[0].count) === 0) {
    try {
      const defaultSettings = [
        { key: 'hostelName', value: 'Akshaya Deluxe Boys Hostel' },
        { key: 'contactPhone', value: '98852 97517' },
        { key: 'ownerName', value: 'Murali' },
        { key: 'address', value: 'Opp Aurora Engineering College, Avushapur, Ghatkesar, Hyderabad, Telangana' },
        { key: 'googleMapsIframe', value: 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3806.8242083984365!2d78.6946660148768!3d17.420235788094625!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!3m3!1m2!1s0x3bcb77b0032e3a1f%3A0xe543fa022a106fdf!2sAkshaya%20Deluxe%20Boys%20Hostel!5e0!3m2!1sen!2sin!4v1659102409831!5m2!1sen!2sin' },
        { key: 'depositAmount', value: '3000' }
      ];
      for (const setting of defaultSettings) {
        await db.query('INSERT INTO hostelSettings (key, value) VALUES ($1, $2)', [setting.key, setting.value]);
      }
      console.log('Seeded default hostel settings.');
    } catch (err) {
      console.error('Settings Seeding Error:', err);
    }
  }
}

module.exports = { getDb };
