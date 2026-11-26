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

  await db.query(`ALTER TABLE beds ADD COLUMN IF NOT EXISTS bedLabel VARCHAR(255)`).catch(() => {});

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
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    ALTER TABLE students 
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
      DROP CONSTRAINT IF EXISTS students_status_check;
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

  try { await db.query("ALTER TABLE payments ADD COLUMN dueDate TIMESTAMP"); } catch (_) {}
  try { await db.query("ALTER TABLE payments ADD COLUMN paidAt TIMESTAMP"); } catch (_) {}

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

  // 12. Expenses Table (Phase 5: Hostel Expenses & Accounting)
  await db.query(`
    CREATE TABLE IF NOT EXISTS expenses (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      category VARCHAR(100) NOT NULL,
      amount NUMERIC(12, 2) NOT NULL,
      expenseDate DATE NOT NULL DEFAULT CURRENT_DATE,
      vendorName VARCHAR(255),
      paymentMode VARCHAR(100) NOT NULL DEFAULT 'Cash',
      referenceNumber VARCHAR(255),
      paymentStatus VARCHAR(50) NOT NULL DEFAULT 'paid',
      billUrl TEXT,
      billPublicId VARCHAR(255),
      notes TEXT,
      createdBy INTEGER REFERENCES users(id) ON DELETE SET NULL,
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Create Performance Indexes
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_beds_roomid ON beds(roomId);
    CREATE INDEX IF NOT EXISTS idx_beds_status ON beds(status);
    CREATE INDEX IF NOT EXISTS idx_beds_userid ON beds(userId);
    CREATE INDEX IF NOT EXISTS idx_students_roomid ON students(roomId);
    CREATE INDEX IF NOT EXISTS idx_students_bedid ON students(bedId);
    CREATE INDEX IF NOT EXISTS idx_students_userid ON students(userId);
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

  // Seed sample students if empty (DISABLED to start with clean real admission workflow)
  if (false) {
    await db.query('BEGIN');
    try {
      const mockStudents = [];
    } catch (_) {}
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

  // Seed sample initial expenses if empty
  const { rows: expenseCounts } = await db.query('SELECT COUNT(*) as count FROM expenses').catch(() => ({ rows: [{ count: 0 }] }));
  if (expenseCounts && parseInt(expenseCounts[0].count) === 0) {
    try {
      const sampleExpenses = [
        {
          title: 'TSSPDCL Monthly Commercial Electricity Bill',
          category: 'Electricity',
          amount: 14850.00,
          expenseDate: new Date().toISOString().slice(0, 10),
          vendorName: 'Southern Power Distribution Co.',
          paymentMode: 'UPI',
          referenceNumber: 'TXN-ELEC-98201',
          paymentStatus: 'paid',
          notes: 'Hostel Main Block + Penthouse meters'
        },
        {
          title: 'Drinking Water Tanker Delivery (4 Tankers)',
          category: 'Water',
          amount: 3600.00,
          expenseDate: new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10),
          vendorName: 'Sri Sai Water Supply',
          paymentMode: 'Cash',
          referenceNumber: 'REC-WAT-4410',
          paymentStatus: 'paid',
          notes: 'RO filtration tank refilling'
        },
        {
          title: 'Weekly Vegetable & Grocery Provisioning',
          category: 'Food',
          amount: 22400.00,
          expenseDate: new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10),
          vendorName: 'Sri Venkateshwara Wholesale Traders',
          paymentMode: 'Bank Transfer',
          referenceNumber: 'NEFT-FOOD-87291',
          paymentStatus: 'paid',
          notes: 'Rice, dal, oil, cooking gas cylinders, fresh veggies'
        },
        {
          title: 'Cook & Kitchen Assistant Monthly Wages',
          category: 'Salaries',
          amount: 28000.00,
          expenseDate: new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10),
          vendorName: 'Hostel Kitchen Staff',
          paymentMode: 'Bank Transfer',
          referenceNumber: 'SAL-OCT-01',
          paymentStatus: 'paid',
          notes: 'Head cook + 2 assistants'
        },
        {
          title: 'Hostel Cleaning & Housekeeping Supplies',
          category: 'Cleaning',
          amount: 3250.00,
          expenseDate: new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10),
          vendorName: 'Balaji Supermart',
          paymentMode: 'UPI',
          referenceNumber: 'UPI-CLN-1029',
          paymentStatus: 'paid',
          notes: 'Disinfectants, mops, phenyl, dustbins'
        },
        {
          title: 'Plumbing Repairs & Bathroom Tap Replacements',
          category: 'Maintenance',
          amount: 4500.00,
          expenseDate: new Date(Date.now() - 12 * 86400000).toISOString().slice(0, 10),
          vendorName: 'Ghatkesar Plumbing Works',
          paymentMode: 'Cash',
          referenceNumber: 'VOUCH-MNT-51',
          paymentStatus: 'paid',
          notes: 'Floor 1 & 2 washroom fixture maintenance'
        },
        {
          title: 'ACT Fibernet Commercial High-Speed Wi-Fi',
          category: 'Others',
          amount: 2360.00,
          expenseDate: new Date(Date.now() - 15 * 86400000).toISOString().slice(0, 10),
          vendorName: 'ACT Fibernet Corp',
          paymentMode: 'UPI',
          referenceNumber: 'ACT-OCT-9902',
          paymentStatus: 'paid',
          notes: '300 Mbps unlimited plan with 4 mesh routers'
        }
      ];

      for (const exp of sampleExpenses) {
        await db.query(
          `INSERT INTO expenses (title, category, amount, expenseDate, vendorName, paymentMode, referenceNumber, paymentStatus, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [exp.title, exp.category, exp.amount, exp.expenseDate, exp.vendorName, exp.paymentMode, exp.referenceNumber, exp.paymentStatus, exp.notes]
        );
      }
      console.log('Seeded sample hostel expenses across all operational categories.');
    } catch (err) {
      console.error('Expense Seeding Error:', err.message);
    }
  }
}

module.exports = { getDb };
