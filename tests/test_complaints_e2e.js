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
const complaintController = require('../controllers/complaintController');

async function runComplaintsE2E() {
  console.log('====================================================================');
  console.log('PHASE 6 END-TO-END COMPLAINTS WORKFLOW & SECURITY VERIFICATION');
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
  const createdComplaintIds = [];
  let sseReq = null;

  function check(cond, msg) {
    total++;
    if (!cond) {
      console.error(`❌ FAIL: ${msg}`);
      throw new Error(msg);
    }
    passed++;
    console.log(`✅ PASS: ${msg}`);
  }

  async function api(urlPath, { method = 'GET', token = null, body = null } = {}) {
    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (body !== null) headers['Content-Type'] = 'application/json';

    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, data: json, raw: text };
  }

  try {
    // ------------------------------------------------------------------
    // 0. Setup two test students + admin session
    // ------------------------------------------------------------------
    const ts = Date.now();
    const testPass = 'TestPass@123';
    const hash = await bcrypt.hash(testPass, 10);

    const { rows: roomRows } = await db.query('SELECT id, roomNumber FROM rooms LIMIT 1');
    const sampleRoomId = roomRows[0]?.id || null;
    const sampleRoomNumber = roomRows[0]?.roomnumber || roomRows[0]?.roomNumber || null;

    async function createTestStudent(label, phoneSuffix) {
      const email = `e2e_${label}_${ts}@test.akshayapg.com`;
      const phone = `90000${phoneSuffix}`;
      const name = `E2E Student ${label.toUpperCase()}`;

      const { rows: uRows } = await db.query(
        `INSERT INTO users (name, email, phone, password, role, status)
         VALUES ($1, $2, $3, $4, 'student', 'active') RETURNING *`,
        [name, email, phone, hash]
      );
      const u = uRows[0];
      createdUserIds.push(u.id);

      const customId = `E2E-${label.toUpperCase()}-${ts}`;
      const { rows: sRows } = await db.query(
        `INSERT INTO students (
          userId, studentCustomId, studentName, phone, aadhaarNumber,
          parentName, parentPhone, collegeName, course, year,
          joinDate, monthlyRent, depositAmount, roomId, status, applicationStatus, paymentStatus
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_DATE, $11, $12, $13, 'active', 'APPROVED', 'paid')
        RETURNING *`,
        [
          u.id, customId, name, phone, `99998888${phoneSuffix}`,
          'Parent Guardian', `91111${phoneSuffix}`, 'Aurora Engineering', 'B.Tech', '3rd Year',
          8500, 3000, sampleRoomId
        ]
      );
      const s = sRows[0];
      createdStudentIds.push(s.id);
      return { user: u, student: s, email, password: testPass, customId, name };
    }

    const stuA = await createTestStudent('alpha', String(ts).slice(-5));
    const stuB = await createTestStudent('beta', String(ts - 1).slice(-5));

    // Fetch existing admin user from PostgreSQL
    const { rows: adminUsers } = await db.query(
      `SELECT id, name, email, role FROM users WHERE role IN ('admin', 'manager') ORDER BY id ASC LIMIT 1`
    );
    check(adminUsers.length > 0, 'Found admin account in PostgreSQL');
    const adminUser = adminUsers[0];
    const adminToken = jwt.sign(
      { id: adminUser.id, name: adminUser.name, email: adminUser.email, role: adminUser.role },
      JWT_SECRET,
      { expiresIn: '1h' }
    );

    // ------------------------------------------------------------------
    // 1. Connect Admin SSE listener to test immediate real-time sync
    // ------------------------------------------------------------------
    console.log('\n--- Step 1: Open Admin SSE Stream (/api/admin/events) ---');
    const sseEvents = [];
    await new Promise((resolve, reject) => {
      sseReq = http.get(`${baseUrl}/api/admin/events?token=${encodeURIComponent(adminToken)}`, (res) => {
        check(res.statusCode === 200, 'Admin SSE stream connected (200 OK)');
        res.on('data', (chunk) => {
          const str = chunk.toString('utf8');
          const parts = str.split('\n\n').filter(Boolean);
          for (const block of parts) {
            const evMatch = block.match(/^event:\s*(.+)$/m);
            const dataMatch = block.match(/^data:\s*(.+)$/m);
            if (evMatch && dataMatch) {
              try {
                sseEvents.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
              } catch (_) {}
            }
          }
        });
        resolve();
      });
      sseReq.on('error', reject);
    });

    // ------------------------------------------------------------------
    // 2. Log in as Student A & Submit Complaint
    // ------------------------------------------------------------------
    console.log('\n--- Step 2: Login Student A & Submit Complaint ---');
    const loginA = await api('/api/auth/login', {
      method: 'POST',
      body: { email: stuA.email, password: stuA.password }
    });
    check(loginA.status === 200 && loginA.data.success && loginA.data.token, 'Student A logged in via /api/auth/login');
    const tokenA = loginA.data.token;

    const submitA = await api('/api/complaints', {
      method: 'POST',
      token: tokenA,
      body: {
        studentId: 999999, // Attempted spoofed ID — must be ignored by backend
        category: 'Electrical & Fans',
        priority: 'High',
        title: 'Switchboard sparking in Room',
        description: 'Main wall socket beside bed sparks whenever charger is plugged in.'
      }
    });
    check(submitA.status === 201 && submitA.data.success, 'Student A complaint submission returns 201 Created');
    const compA = submitA.data.complaint;
    createdComplaintIds.push(compA.id);
    check(!!compA.complaintnumber && /^CMP-\d{4}-\d{5}$/.test(compA.complaintnumber), `Valid complaint token generated: ${compA.complaintnumber}`);
    check(Number(compA.studentid) === Number(stuA.student.id), 'Complaint linked strictly to authenticated Student A ID (spoofed studentId ignored)');
    check(compA.status === 'Open', 'Initial complaint status is Open');
    if (sampleRoomId) {
      check(Number(compA.roomid) === Number(sampleRoomId), `Complaint linked to Student A roomId (${compA.roomid})`);
    }

    // ------------------------------------------------------------------
    // 3. Verify directly in PostgreSQL + SSE Real-time Sync
    // ------------------------------------------------------------------
    console.log('\n--- Step 3: Verify PostgreSQL Row & Real-Time SSE Broadcast ---');
    const { rows: dbRowsA } = await db.query('SELECT * FROM complaints WHERE id = $1', [compA.id]);
    check(dbRowsA.length === 1, 'Complaint row verified in PostgreSQL complaints table');
    check(dbRowsA[0].description.includes('sparks whenever charger'), 'Description saved accurately in PostgreSQL');
    check(!!dbRowsA[0].createdat, 'Submission timestamp stored in PostgreSQL');

    await new Promise(r => setTimeout(r, 150));
    const sseNew = sseEvents.find(e => e.event === 'new_complaint' && e.data.complaintNumber === compA.complaintnumber);
    check(!!sseNew, `Admin SSE received immediate 'new_complaint' push for ${compA.complaintnumber}`);

    // ------------------------------------------------------------------
    // 4. Open Admin Console Complaints API & Verify Visibility
    // ------------------------------------------------------------------
    console.log('\n--- Step 4: Admin Fetches All Complaints & Stats ---');
    const adminList1 = await api('/api/complaints/admin/all', { token: adminToken });
    check(adminList1.status === 200 && adminList1.data.success, 'Admin /api/complaints/admin/all returns 200 OK');
    const adminFoundA = adminList1.data.complaints.find(c => c.id === compA.id);
    check(!!adminFoundA, `Admin sees Student A complaint ${compA.complaintnumber}`);
    check(adminFoundA.studentname === stuA.name, 'Admin view includes Student A name');
    check(adminFoundA.studentcustomid === stuA.customId, 'Admin view includes Student A custom ID');
    if (sampleRoomNumber) {
      check(adminFoundA.roomnumber === sampleRoomNumber, `Admin view includes Room ${adminFoundA.roomnumber}`);
    }

    const adminStats = await api('/api/complaints/admin/stats', { token: adminToken });
    check(adminStats.status === 200 && adminStats.data.stats.open >= 1, 'Admin stats reflects open complaint count');

    // ------------------------------------------------------------------
    // 5. Admin Assigns Staff & Sets Status to In Progress
    // ------------------------------------------------------------------
    console.log('\n--- Step 5: Admin Updates Status to In Progress & Checks Student Portal ---');
    const assignRes = await api(`/api/complaints/${compA.id}/assign`, {
      method: 'PUT',
      token: adminToken,
      body: { assignedTo: 'Ramesh (Electrician)', assignedPhone: '98480 12345', adminRemarks: 'Dispatched electrician' }
    });
    check(assignRes.status === 200 && assignRes.data.complaint.status === 'Assigned', 'Admin assigns staff -> status Assigned');

    const inProgRes = await api(`/api/complaints/${compA.id}/status`, {
      method: 'PUT',
      token: adminToken,
      body: { status: 'In Progress', adminRemarks: 'Technician replacing faulty socket now' }
    });
    check(inProgRes.status === 200 && inProgRes.data.complaint.status === 'In Progress', 'Admin updates status -> In Progress');

    const myA1 = await api('/api/complaints/my', { token: tokenA });
    const stuViewA1 = myA1.data.complaints.find(c => c.id === compA.id);
    check(stuViewA1 && stuViewA1.status === 'In Progress', 'Student A portal immediately reflects In Progress status');
    check(stuViewA1.adminremarks === 'Technician replacing faulty socket now', 'Student A portal shows updated admin remarks');

    // ------------------------------------------------------------------
    // 6. Admin Resolves Complaint & Student Sees Resolution + Notification
    // ------------------------------------------------------------------
    console.log('\n--- Step 6: Admin Resolves Complaint & Student Sees Resolution ---');
    const resolveRes = await api(`/api/complaints/${compA.id}/status`, {
      method: 'PUT',
      token: adminToken,
      body: {
        status: 'Resolved',
        repairCost: 450,
        costPaidBy: 'Hostel',
        invoiceRef: 'BILL-E2E-101',
        resolutionNotes: 'Replaced burnt socket with 16A Anchor modular unit.',
        adminRemarks: 'Tested and verified safe.'
      }
    });
    check(resolveRes.status === 200 && resolveRes.data.complaint.status === 'Resolved', 'Admin resolves complaint -> Resolved');

    await new Promise(r => setTimeout(r, 150));
    const sseUpd = sseEvents.find(e => e.event === 'complaint_updated' && e.data.complaintNumber === compA.complaintnumber && e.data.status === 'Resolved');
    check(!!sseUpd, `Admin SSE received 'complaint_updated' push for Resolved ${compA.complaintnumber}`);

    const myA2 = await api('/api/complaints/my', { token: tokenA });
    const stuViewA2 = myA2.data.complaints.find(c => c.id === compA.id);
    check(stuViewA2 && stuViewA2.status === 'Resolved', 'Student A portal shows Resolved status');
    check(stuViewA2.resolutionnotes === 'Replaced burnt socket with 16A Anchor modular unit.', 'Student A portal shows resolution notes');
    check(!!stuViewA2.resolvedat, 'Student A portal receives resolved timestamp');

    const notiA = await api('/api/notifications/my', { token: tokenA });
    const hasResolvedNoti = (notiA.data.notifications || []).some(n => (n.title || '').includes(compA.complaintnumber) && (n.title || '').includes('Resolved'));
    check(hasResolvedNoti, 'Student A received in-app notification for Resolved complaint');

    // ------------------------------------------------------------------
    // 7. Second Student Submits Complaint & Multi-Student Admin Visibility + Isolation
    // ------------------------------------------------------------------
    console.log('\n--- Step 7: Student B Submits Complaint & Cross-Tenant Isolation ---');
    const loginB = await api('/api/auth/login', {
      method: 'POST',
      body: { email: stuB.email, password: stuB.password }
    });
    check(loginB.status === 200 && loginB.data.token, 'Student B logged in via /api/auth/login');
    const tokenB = loginB.data.token;

    const submitB = await api('/api/complaints', {
      method: 'POST',
      token: tokenB,
      body: {
        category: 'Water & Plumbing',
        priority: 'Medium',
        title: 'Bathroom tap leaking',
        description: 'Washbasin cold water tap drips continuously.'
      }
    });
    check(submitB.status === 201 && submitB.data.success, 'Student B complaint created (201)');
    const compB = submitB.data.complaint;
    createdComplaintIds.push(compB.id);

    const adminList2 = await api('/api/complaints/admin/all', { token: adminToken });
    const hasBoth = adminList2.data.complaints.some(c => c.id === compA.id) && adminList2.data.complaints.some(c => c.id === compB.id);
    check(hasBoth, 'Admin Console /api/complaints/admin/all displays BOTH Student A and Student B complaints');

    const myA3 = await api('/api/complaints/my', { token: tokenA });
    check(!myA3.data.complaints.some(c => c.id === compB.id), 'Student A /my does NOT leak Student B complaints');

    const crossDetail = await api(`/api/complaints/${compB.id}`, { token: tokenA });
    check(crossDetail.status === 403, 'Student A requesting Student B complaint details is blocked with 403 Forbidden');

    // ------------------------------------------------------------------
    // 8. Unauthorized Access, Invalid Input & Database Failure Tests
    // ------------------------------------------------------------------
    console.log('\n--- Step 8: Security (401/403), Validation (400) & DB Failure Handling ---');
    const noAuthPost = await api('/api/complaints', { method: 'POST', body: { category: 'Other', description: 'test' } });
    check(noAuthPost.status === 401, 'Unauthenticated POST /api/complaints rejected with 401');

    const noAuthAdmin = await api('/api/complaints/admin/all');
    check(noAuthAdmin.status === 401, 'Unauthenticated GET /api/complaints/admin/all rejected with 401');

    const stuAdminAll = await api('/api/complaints/admin/all', { token: tokenA });
    check(stuAdminAll.status === 403, 'Student accessing /api/complaints/admin/all blocked with 403');

    const stuUpdate = await api(`/api/complaints/${compA.id}/status`, {
      method: 'PUT',
      token: tokenA,
      body: { status: 'Resolved' }
    });
    check(stuUpdate.status === 403, 'Student attempting to resolve complaint blocked with 403');

    const invalidCat = await api('/api/complaints', { method: 'POST', token: tokenA, body: { category: '', description: 'desc' } });
    check(invalidCat.status === 400, 'Empty category returns 400 Bad Request');

    const invalidDesc = await api('/api/complaints', { method: 'POST', token: tokenA, body: { category: 'Other', description: '   ' } });
    check(invalidDesc.status === 400, 'Empty description returns 400 Bad Request');

    const invalidStatus = await api(`/api/complaints/${compA.id}/status`, {
      method: 'PUT',
      token: adminToken,
      body: { status: 'INVALID_STATUS_XYZ' }
    });
    check(invalidStatus.status === 400, 'Invalid complaint status returns 400 Bad Request');

    const invalidId = await api('/api/complaints/not-a-number', { token: adminToken });
    check(invalidId.status === 400, 'Non-numeric complaint ID returns 400 Bad Request');

    // Simulated DB failure resilience check
    const dbMod = require('../config/db');
    const origGetDb = dbMod.getDb;
    const controllerPath = require.resolve('../controllers/complaintController');
    delete require.cache[controllerPath];
    dbMod.getDb = async () => { throw new Error('Simulated PostgreSQL outage'); };
    const failingController = require('../controllers/complaintController');
    let errCaptured = null;
    let errStatus = null;
    await failingController.getAllComplaints(
      { query: {}, user: { id: 1, role: 'admin' } },
      { status(s) { errStatus = s; return this; }, json(d) { errCaptured = d; return this; } }
    );
    dbMod.getDb = origGetDb;
    delete require.cache[controllerPath];
    check(errStatus === 500 && errCaptured && errCaptured.success === false, 'Database failure returns graceful 500 JSON error without crashing');

    // ------------------------------------------------------------------
    // 9. Verify Admin Dashboard Frontend Wiring & Inline Scripts
    // ------------------------------------------------------------------
    console.log('\n--- Step 9: Admin Console & Student Portal Frontend Integration Check ---');
    const adminHtml = fs.readFileSync(path.join(__dirname, '../admin/dashboard.html'), 'utf8');
    const studentHtml = fs.readFileSync(path.join(__dirname, '../student/dashboard.html'), 'utf8');

    const requiredAdminFns = [
      'fetchComplaintsManagement',
      'fetchComplaintStatsOnly',
      'debounceFetchComplaints',
      'filterComplaintsByStatus',
      'openViewComplaintModal',
      'openAssignStaffModal',
      'handleStaffPresetChange',
      'submitAssignComplaint',
      'openUpdateStatusModal',
      'submitUpdateComplaintStatus'
    ];
    for (const fn of requiredAdminFns) {
      check(adminHtml.includes(`function ${fn}`), `Admin Console defines function ${fn}()`);
    }
    check(adminHtml.includes("panelId === 'complaintsPanel'") && adminHtml.includes('fetchComplaintsManagement()'), 'Admin switchPanel hooks complaintsPanel -> fetchComplaintsManagement()');
    check(adminHtml.includes("addEventListener('new_complaint'") && adminHtml.includes("addEventListener('complaint_updated'"), 'Admin SSE listener subscribes to new_complaint & complaint_updated');
    check(studentHtml.includes("fetch('/api/complaints/my'") && studentHtml.includes("fetch('/api/complaints'"), 'Student Portal uses real /api/complaints endpoints');

    // Validate JS syntax in both HTML dashboards
    for (const [label, html] of [['admin/dashboard.html', adminHtml], ['student/dashboard.html', studentHtml]]) {
      const re = /<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi;
      let m;
      let idx = 0;
      while ((m = re.exec(html)) !== null) {
        new vm.Script(m[1], { filename: `${label}#${++idx}` });
      }
      check(idx > 0, `Validated ${idx} inline <script> blocks in ${label} with zero syntax errors`);
    }

    console.log('\n====================================================================');
    console.log(`ALL END-TO-END TESTS PASSED: ${passed} / ${total} (100% SUCCESS)`);
    console.log('====================================================================');

  } finally {
    if (sseReq) {
      try { sseReq.destroy(); } catch (_) {}
    }
    if (createdComplaintIds.length > 0) {
      await db.query('DELETE FROM complaints WHERE id = ANY($1::int[])', [createdComplaintIds]).catch(() => {});
    }
    if (createdStudentIds.length > 0) {
      await db.query('DELETE FROM notifications WHERE studentId = ANY($1::int[])', [createdStudentIds]).catch(() => {});
      await db.query('DELETE FROM students WHERE id = ANY($1::int[])', [createdStudentIds]).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await db.query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]).catch(() => {});
    }
    server.close();
  }
}

runComplaintsE2E()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nE2E Test Failed:', err);
    process.exit(1);
  });
