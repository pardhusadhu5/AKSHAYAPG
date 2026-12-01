require('dotenv').config();
process.env.VERCEL = '1';

const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const jwt = require('jsonwebtoken');

const app = require('../server');
const { getDb } = require('../config/db');
const { JWT_SECRET } = require('../middleware/authMiddleware');

async function runFoodE2ETests() {
  console.log('====================================================================');
  console.log('PHASE 9 DYNAMIC & EDITABLE FOOD MENU END-TO-END TEST SUITE');
  console.log('====================================================================\n');

  const db = await getDb();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let passed = 0;
  let total = 0;
  const createdItemIds = [];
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
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (_) {}
    return { status: res.status, data, raw };
  }

  try {
    // Setup Admin JWT and 2 Student JWTs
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

    const { rows: stuUsers } = await db.query(
      `SELECT id, name, email, role FROM users WHERE role = 'student' ORDER BY id ASC LIMIT 2`
    );
    check(stuUsers.length >= 1, 'Found student accounts for multi-portal verification');
    const stuToken1 = jwt.sign(
      { id: stuUsers[0].id, name: stuUsers[0].name, email: stuUsers[0].email, role: 'student' },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    const stuToken2 = stuUsers[1]
      ? jwt.sign({ id: stuUsers[1].id, name: stuUsers[1].name, email: stuUsers[1].email, role: 'student' }, JWT_SECRET, { expiresIn: '1h' })
      : stuToken1;

    // ------------------------------------------------------------------
    // 1. Open Admin SSE listener to test real-time food_menu_updated
    // ------------------------------------------------------------------
    console.log('--- Step 1: Connect SSE Real-Time Listener ---');
    const sseEvents = [];
    await new Promise((resolve, reject) => {
      sseReq = http.get(`${baseUrl}/api/admin/events?token=${encodeURIComponent(adminToken)}`, (res) => {
        check(res.statusCode === 200, 'Admin SSE stream connected (200 OK)');
        res.on('data', chunk => {
          const blocks = chunk.toString('utf8').split('\n\n').filter(Boolean);
          for (const b of blocks) {
            const ev = b.match(/^event:\s*(.+)$/m);
            const dt = b.match(/^data:\s*(.+)$/m);
            if (ev && dt) {
              try { sseEvents.push({ event: ev[1].trim(), data: JSON.parse(dt[1]) }); } catch (_) {}
            }
          }
        });
        resolve();
      });
      sseReq.on('error', reject);
    });

    // ------------------------------------------------------------------
    // 2. Admin creates a DRAFT item -> hidden from public & student portals
    // ------------------------------------------------------------------
    console.log('\n--- Step 2: Admin Creates DRAFT Food Item & Verifies Visibility Isolation ---');
    const uniqueSuffix = Date.now();
    const draftName = `E2E Paneer Tikka Masala ${uniqueSuffix}`;

    const createDraftRes = await api('/api/food/admin/items', {
      method: 'POST',
      token: adminToken,
      body: {
        dayOfWeek: 'Tuesday',
        mealType: 'Dinner',
        itemName: draftName,
        description: 'Chargrilled paneer cubes in spiced tomato gravy',
        displayOrder: 9,
        imageUrl: 'https://example.com/paneer-tikka.jpg',
        isVegetarian: true,
        isSpecial: true,
        status: 'DRAFT'
      }
    });
    check(createDraftRes.status === 201 && createDraftRes.data.success, 'Admin creates DRAFT food item (201 Created)');
    const createdItem = createDraftRes.data.item;
    createdItemIds.push(createdItem.id);
    check(createdItem.status === 'DRAFT', 'Created item stored with status DRAFT');

    const adminMenuRes1 = await api('/api/food/admin/menu', { token: adminToken });
    check(adminMenuRes1.status === 200 && adminMenuRes1.data.items.some(i => i.id === createdItem.id), 'Admin console sees DRAFT item');

    const publicRes1 = await api('/api/food/weekly');
    const pubTueDinner1 = publicRes1.data.weeklySchedule?.Tuesday?.Dinner?.foodItems || [];
    check(!pubTueDinner1.some(i => i.itemName === draftName), 'Public website does NOT show DRAFT item before publishing');

    const stuRes1 = await api('/api/food/weekly', { token: stuToken1 });
    const stuTueDinner1 = stuRes1.data.weeklySchedule?.Tuesday?.Dinner?.foodItems || [];
    check(!stuTueDinner1.some(i => i.itemName === draftName), 'Student Portal does NOT show DRAFT item before publishing');

    // ------------------------------------------------------------------
    // 3. Admin edits the item, then publishes -> reflects everywhere
    // ------------------------------------------------------------------
    console.log('\n--- Step 3: Admin Edits Item & Publishes -> Syncs to Public & Student Portals ---');
    const updatedName = `E2E Royal Paneer Curry ${uniqueSuffix}`;
    const editRes = await api(`/api/food/admin/items/${createdItem.id}`, {
      method: 'PUT',
      token: adminToken,
      body: {
        itemName: updatedName,
        description: 'Rich creamy cashew gravy with paneer',
        displayOrder: 2,
        isSpecial: true
      }
    });
    check(editRes.status === 200 && editRes.data.item.itemname === updatedName, 'Admin edits existing menu item name & description');

    const pubStillHidden = await api('/api/food/weekly');
    check(!(pubStillHidden.data.weeklySchedule?.Tuesday?.Dinner?.foodItems || []).some(i => i.itemName === updatedName), 'Edited DRAFT item stays hidden until published');

    const publishRes = await api('/api/food/admin/publish', {
      method: 'POST',
      token: adminToken,
      body: { itemId: createdItem.id }
    });
    check(publishRes.status === 200 && publishRes.data.success, 'Admin publishes item via /api/food/admin/publish');

    await new Promise(r => setTimeout(r, 150));
    check(sseEvents.some(e => e.event === 'food_menu_updated'), 'Admin SSE received real-time food_menu_updated broadcast');

    // Verify public website and both student accounts receive identical published item
    const publicRes2 = await api('/api/food/weekly');
    const pubItem = (publicRes2.data.weeklySchedule?.Tuesday?.Dinner?.foodItems || []).find(i => i.id === createdItem.id);
    check(!!pubItem && pubItem.itemName === updatedName && pubItem.description.includes('cashew gravy'), 'Public website receives latest published item & description');

    const stuARes = await api('/api/food/weekly', { token: stuToken1 });
    const stuBRes = await api('/api/food/weekly', { token: stuToken2 });
    const stuAItem = (stuARes.data.weeklySchedule?.Tuesday?.Dinner?.foodItems || []).find(i => i.id === createdItem.id);
    const stuBItem = (stuBRes.data.weeklySchedule?.Tuesday?.Dinner?.foodItems || []).find(i => i.id === createdItem.id);
    check(!!stuAItem && !!stuBItem && stuAItem.itemName === stuBItem.itemName && stuAItem.imageUrl === 'https://example.com/paneer-tikka.jpg', 'Multiple student portals see identical published menu & image');

    // ------------------------------------------------------------------
    // 4. Future Date-Specific Menu Override (Breakfast/Lunch/Dinner) without overwriting Weekly Template
    // ------------------------------------------------------------------
    console.log('\n--- Step 4: Future Date Override Without Overwriting Weekly Template ---');
    const futureDate = '2099-12-25'; // Friday in 2099
    const otherFridayDate = '2099-12-18'; // Different Friday
    const dateMeals = [
      { mealType: 'Breakfast', name: `Xmas Plum Cake & Poha ${uniqueSuffix}` },
      { mealType: 'Lunch', name: `Xmas Special Feast Biryani ${uniqueSuffix}` },
      { mealType: 'Dinner', name: `Xmas Paneer Pulao ${uniqueSuffix}` }
    ];

    for (const dm of dateMeals) {
      const dr = await api('/api/food/admin/items', {
        method: 'POST',
        token: adminToken,
        body: {
          mealType: dm.mealType,
          itemName: dm.name,
          description: 'Special festive date menu',
          applicableDate: futureDate,
          displayOrder: 1,
          isVegetarian: true,
          isSpecial: true,
          status: 'PUBLISHED'
        }
      });
      if (dr.data?.item?.id) createdItemIds.push(dr.data.item.id);
      check(dr.status === 201 && dr.data.item.dayofweek === 'Friday', `Date override for ${futureDate} ${dm.mealType} saved & weekday derived cleanly (${dr.data?.item?.dayofweek})`);
    }

    const futureWeekly = await api(`/api/food/weekly?date=${futureDate}`);
    check(futureWeekly.data.weeklySchedule?.Friday?.Breakfast?.isDateOverride === true, 'Future date response flags Friday Breakfast as date override');
    check(futureWeekly.data.weeklySchedule?.Friday?.Lunch?.items.includes(dateMeals[1].name), 'Future date response returns date-specific Lunch menu');
    check(futureWeekly.data.weeklySchedule?.Friday?.Dinner?.items.includes(dateMeals[2].name), 'Future date response returns date-specific Dinner menu');

    // Confirm regular weekly Friday template is untouched!
    const normalWeekly = await api(`/api/food/weekly?date=${otherFridayDate}`);
    check(!normalWeekly.data.weeklySchedule?.Friday?.Lunch?.items.includes(dateMeals[1].name), 'Regular weekly Friday template remains completely untouched by date override');

    // ------------------------------------------------------------------
    // 5. Admin Deletes Menu Item
    // ------------------------------------------------------------------
    console.log('\n--- Step 5: Admin Deletes Menu Item ---');
    const delRes = await api(`/api/food/admin/items/${createdItem.id}`, {
      method: 'DELETE',
      token: adminToken
    });
    check(delRes.status === 200 && delRes.data.success, 'Admin deletes menu item (200 OK)');

    const publicAfterDel = await api('/api/food/weekly');
    const foundAfterDel = (publicAfterDel.data.weeklySchedule?.Tuesday?.Dinner?.foodItems || []).some(i => i.id === createdItem.id);
    check(!foundAfterDel, 'Deleted item no longer appears on public/student weekly menu');

    // ------------------------------------------------------------------
    // 6. Security, Validation & Database Failure Tests
    // ------------------------------------------------------------------
    console.log('\n--- Step 6: Authorization (401/403), Validation (400/409) & DB Failure ---');
    const unauthPost = await api('/api/food/admin/items', {
      method: 'POST',
      body: { dayOfWeek: 'Monday', mealType: 'Breakfast', itemName: 'Hack Item' }
    });
    check(unauthPost.status === 401, 'Unauthenticated POST /api/food/admin/items rejected with 401');

    const stuPost = await api('/api/food/admin/items', {
      method: 'POST',
      token: stuToken1,
      body: { dayOfWeek: 'Monday', mealType: 'Breakfast', itemName: 'Student Edit Attempt' }
    });
    check(stuPost.status === 403, 'Student role blocked from creating menu item (403 Forbidden)');

    const stuEdit = await api(`/api/food/admin/items/${createdItemIds[1]}`, {
      method: 'PUT',
      token: stuToken1,
      body: { itemName: 'Unauthorized Edit' }
    });
    check(stuEdit.status === 403, 'Student role blocked from editing menu item (403 Forbidden)');

    const stuDel = await api(`/api/food/admin/items/${createdItemIds[1]}`, {
      method: 'DELETE',
      token: stuToken1
    });
    check(stuDel.status === 403, 'Student role blocked from deleting menu item (403 Forbidden)');

    const emptyName = await api('/api/food/admin/items', {
      method: 'POST',
      token: adminToken,
      body: { dayOfWeek: 'Monday', mealType: 'Breakfast', itemName: '   ' }
    });
    check(emptyName.status === 400, 'Empty food item name rejected with 400 Bad Request');

    const badMeal = await api('/api/food/admin/items', {
      method: 'POST',
      token: adminToken,
      body: { dayOfWeek: 'Monday', mealType: 'MidnightSnack', itemName: 'Pizza' }
    });
    check(badMeal.status === 400, 'Invalid mealType rejected with 400 Bad Request');

    const badDate = await api('/api/food/admin/items', {
      method: 'POST',
      token: adminToken,
      body: { mealType: 'Breakfast', itemName: 'Dosa', applicableDate: '2026-02-30' }
    });
    check(badDate.status === 400, 'Invalid calendar date rejected with 400 Bad Request');

    const dupItem = await api('/api/food/admin/items', {
      method: 'POST',
      token: adminToken,
      body: {
        mealType: 'Breakfast',
        itemName: dateMeals[0].name,
        applicableDate: futureDate
      }
    });
    check(dupItem.status === 409, 'Duplicate food item in same slot rejected with 409 Conflict');

    // Simulate DB failure
    const dbMod = require('../config/db');
    const origGetDb = dbMod.getDb;
    const ctrlPath = require.resolve('../controllers/foodController');
    delete require.cache[ctrlPath];
    dbMod.getDb = async () => { throw new Error('Simulated DB Outage'); };
    const failingFoodCtrl = require('../controllers/foodController');
    let errStatus = null;
    let errBody = null;
    await failingFoodCtrl.createMenuItem(
      { body: { dayOfWeek: 'Monday', mealType: 'Breakfast', itemName: 'Idli' }, user: { name: 'Admin' } },
      { status(s) { errStatus = s; return this; }, json(d) { errBody = d; return this; } }
    );
    dbMod.getDb = origGetDb;
    delete require.cache[ctrlPath];
    check(errStatus === 500 && errBody && errBody.success === false, 'Database failure returns 500 JSON error without false success');

    // ------------------------------------------------------------------
    // 7. Frontend Verification (Zero Hardcoded HTML Menus & Complete Admin Controls)
    // ------------------------------------------------------------------
    console.log('\n--- Step 7: Frontend Dynamic Binding & Syntax Check ---');
    const adminHtml = fs.readFileSync(path.join(__dirname, '../admin/dashboard.html'), 'utf8');
    const studentHtml = fs.readFileSync(path.join(__dirname, '../student/dashboard.html'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
    const publicScript = fs.readFileSync(path.join(__dirname, '../script.js'), 'utf8');

    const requiredAdminFns = [
      'fetchFoodManagement',
      'switchFoodSubTab',
      'selectAdminMenuDay',
      'onAdminFoodDateChange',
      'clearAdminFoodDateScope',
      'openEditMealModal',
      'submitEditMeal',
      'openFoodItemModal',
      'submitFoodItemModal',
      'deleteFoodMenuItem',
      'publishFoodMenuItem',
      'publishMealSlotDrafts',
      'publishSelectedDayDrafts',
      'publishFullWeekMenu',
      'filterDietaryRoster',
      'saveMessConfig',
      'fetchFoodComplaints'
    ];
    for (const fn of requiredAdminFns) {
      check(adminHtml.includes(`function ${fn}`), `Admin Console defines function ${fn}()`);
    }
    check(adminHtml.includes("panelId === 'foodPanel'") && adminHtml.includes('fetchFoodManagement()'), 'Admin switchPanel triggers fetchFoodManagement()');
    check(adminHtml.includes("addEventListener('food_menu_updated'"), 'Admin SSE subscribes to food_menu_updated');

    check(!indexHtml.includes('Soft Steamed Idli (3 pcs)'), 'Public website index.html has NO hardcoded static menu items');
    check(publicScript.includes('/api/food/weekly'), 'Public website script.js dynamically fetches /api/food/weekly');
    check(studentHtml.includes('/api/food/weekly') && studentHtml.includes('fetchLiveFoodMenu(true)'), 'Student Portal fetches /api/food/weekly and auto-syncs');

    new vm.Script(publicScript, { filename: 'script.js' });
    check(true, 'Public script.js parses cleanly with zero syntax errors');

    for (const [label, html] of [['admin/dashboard.html', adminHtml], ['student/dashboard.html', studentHtml], ['index.html', indexHtml]]) {
      const re = /<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi;
      let m, idx = 0;
      while ((m = re.exec(html)) !== null) {
        new vm.Script(m[1], { filename: `${label}#${++idx}` });
      }
      check(true, `All inline <script> blocks in ${label} (${idx}) parse with zero syntax errors`);
    }

    console.log('\n====================================================================');
    console.log(`ALL FOOD MENU E2E TESTS PASSED: ${passed} / ${total} (100% SUCCESS)`);
    console.log('====================================================================');

  } finally {
    if (sseReq) {
      try { sseReq.destroy(); } catch (_) {}
    }
    if (createdItemIds.length > 0) {
      await db.query('DELETE FROM food_menu_items WHERE id = ANY($1::int[])', [createdItemIds]).catch(() => {});
    }
    await db.query("DELETE FROM food_menu_items WHERE itemName LIKE 'E2E %' OR itemName LIKE 'Xmas %'").catch(() => {});
    server.close();
  }
}

runFoodE2ETests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nFood E2E Test Failed:', err);
    process.exit(1);
  });
