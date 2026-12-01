const { getDb } = require('../config/db');
const { syncReqFilesToCloudinary } = require('../services/uploadService');
const { broadcastAdminEvent } = require('../services/realtimeService');

const DAYS_OF_WEEK = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MEAL_TYPES = ['Breakfast', 'Lunch', 'Snacks', 'Dinner'];
const EDITABLE_MEAL_TYPES = ['Breakfast', 'Lunch', 'Dinner', 'Snacks'];
const VALID_STATUSES = ['PUBLISHED', 'DRAFT'];

function getDefaultTimings(mealType) {
  if (mealType === 'Breakfast') return '7:30 AM - 9:30 AM';
  if (mealType === 'Lunch') return '12:30 PM - 2:30 PM';
  if (mealType === 'Snacks') return '4:30 PM - 5:30 PM';
  return '7:30 PM - 9:30 PM';
}

function getCurrentISTDateObj() {
  try {
    const istStr = new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' });
    return new Date(istStr);
  } catch (_) {
    return new Date();
  }
}

function getCurrentISTDateStr() {
  try {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  } catch (_) {
    return new Date().toISOString().split('T')[0];
  }
}

function getCurrentISTDay() {
  try {
    return new Date().toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata', weekday: 'long' });
  } catch (_) {
    return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date().getDay()];
  }
}

function getActiveISTMeal() {
  const istDate = getCurrentISTDateObj();
  const totalMins = istDate.getHours() * 60 + istDate.getMinutes();

  if (totalMins < 630) {
    return { current: 'Breakfast', next: 'Lunch' };
  } else if (totalMins < 930) {
    return { current: 'Lunch', next: 'Dinner' };
  }
  return { current: 'Dinner', next: 'Breakfast' };
}

function normalizeDateStr(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const s = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return 'INVALID';
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return 'INVALID';
  }
  return s;
}

function normalizeDay(raw, dateStr = null) {
  if (raw && String(raw).trim()) {
    const found = DAYS_OF_WEEK.find(d => d.toLowerCase() === String(raw).trim().toLowerCase());
    if (found) return found;
    return null;
  }
  if (dateStr && dateStr !== 'INVALID') {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  }
  return null;
}

function normalizeMeal(raw) {
  if (!raw || !String(raw).trim()) return null;
  return EDITABLE_MEAL_TYPES.find(m => m.toLowerCase() === String(raw).trim().toLowerCase()) || null;
}

function normalizeStatus(raw, fallback = 'PUBLISHED') {
  if (!raw || !String(raw).trim()) return fallback;
  const upper = String(raw).trim().toUpperCase();
  return VALID_STATUSES.includes(upper) ? upper : null;
}

function isValidNumericId(id) {
  return /^\d+$/.test(String(id || '').trim());
}

function formatDateOnly(val) {
  if (!val) return null;
  if (val instanceof Date) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(val).trim();
  return s.includes('T') ? s.split('T')[0] : s.slice(0, 10);
}

/**
 * Compute mapping from weekday name -> YYYY-MM-DD in the 7-day rolling window starting from baseDateStr.
 */
function getUpcomingDateMap(baseDateStr) {
  const [y, m, d] = baseDateStr.split('-').map(Number);
  const map = {};
  for (let offset = 0; offset < 7; offset++) {
    const dt = new Date(Date.UTC(y, m - 1, d + offset));
    const wd = dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
    const iso = dt.toISOString().split('T')[0];
    map[wd] = iso;
  }
  return map;
}

async function resolveUploadedImageUrl(req, existingUrl = null) {
  if (req.file) {
    await syncReqFilesToCloudinary(req);
    if (req.file.path && (req.file.path.startsWith('http://') || req.file.path.startsWith('https://'))) {
      return req.file.path;
    }
    const normalized = String(req.file.path || '').replace(/\\/g, '/');
    const uploadIdx = normalized.indexOf('uploads/');
    return uploadIdx !== -1 ? '/' + normalized.substring(uploadIdx) : '/uploads/' + req.file.filename;
  }
  if (req.body && req.body.imageUrl !== undefined) {
    const trimmed = String(req.body.imageUrl || '').trim();
    return trimmed || null;
  }
  return existingUrl;
}

function safeBroadcastFoodUpdate(payload) {
  try {
    broadcastAdminEvent('food_menu_updated', payload || { updatedAt: new Date().toISOString() });
  } catch (_) {}
}

/**
 * Keep the weekly template summary table `food_menu` in sync with `food_menu_items` (where applicableDate IS NULL).
 */
async function syncFoodMenuTemplateFromItems(db, dayOfWeek, mealType, updaterName = 'Hostel Administration') {
  const { rows: allTemplateItems } = await db.query(
    `SELECT * FROM food_menu_items
     WHERE LOWER(dayOfWeek) = LOWER($1) AND LOWER(mealType) = LOWER($2) AND applicableDate IS NULL
     ORDER BY displayOrder ASC, id ASC`,
    [dayOfWeek, mealType]
  );

  const publishedItems = allTemplateItems.filter(i => String(i.status || '').toUpperCase() === 'PUBLISHED');

  if (publishedItems.length > 0) {
    const summaryText = publishedItems.map(i => i.itemname || i.itemName).join(', ');
    const specials = publishedItems.filter(i => i.isspecial || i.isSpecial).map(i => i.itemname || i.itemName);
    const specialStr = specials.length > 0 ? specials.join(', ') : null;
    const isVeg = publishedItems.every(i => (i.isvegetarian !== false && i.isVegetarian !== false));
    const timings = publishedItems.find(i => i.timings)?.timings || getDefaultTimings(mealType);
    const img = publishedItems.find(i => i.imageurl || i.imageUrl)?.imageurl || null;

    await db.query(
      `INSERT INTO food_menu (dayOfWeek, mealType, items, specialItem, timings, isVegetarian, imageUrl, status, updatedBy, updatedAt)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PUBLISHED', $8, CURRENT_TIMESTAMP)
       ON CONFLICT (dayOfWeek, mealType) DO UPDATE SET
         items = EXCLUDED.items,
         specialItem = EXCLUDED.specialItem,
         timings = COALESCE(NULLIF(food_menu.timings, ''), EXCLUDED.timings),
         isVegetarian = EXCLUDED.isVegetarian,
         imageUrl = COALESCE(EXCLUDED.imageUrl, food_menu.imageUrl),
         status = 'PUBLISHED',
         updatedBy = EXCLUDED.updatedBy,
         updatedAt = CURRENT_TIMESTAMP`,
      [dayOfWeek, mealType, summaryText, specialStr, timings, isVeg, img, updaterName]
    );
  } else if (allTemplateItems.length > 0) {
    // Only drafts exist for this meal right now — keep food_menu marked as DRAFT so drafts never appear publicly
    const draftText = allTemplateItems.map(i => i.itemname || i.itemName).join(', ');
    const timings = allTemplateItems.find(i => i.timings)?.timings || getDefaultTimings(mealType);
    await db.query(
      `INSERT INTO food_menu (dayOfWeek, mealType, items, specialItem, timings, isVegetarian, status, updatedBy, updatedAt)
       VALUES ($1, $2, $3, NULL, $4, true, 'DRAFT', $5, CURRENT_TIMESTAMP)
       ON CONFLICT (dayOfWeek, mealType) DO UPDATE SET
         status = 'DRAFT',
         updatedBy = EXCLUDED.updatedBy,
         updatedAt = CURRENT_TIMESTAMP`,
      [dayOfWeek, mealType, draftText, timings, updaterName]
    );
  } else {
    // No template items left for this meal — hide from public published schedule
    await db.query(
      `UPDATE food_menu SET status = 'DRAFT', items = '', specialItem = NULL, updatedBy = $3, updatedAt = CURRENT_TIMESTAMP
       WHERE LOWER(dayOfWeek) = LOWER($1) AND LOWER(mealType) = LOWER($2)`,
      [dayOfWeek, mealType, updaterName]
    );
  }
}

/**
 * Resolve the public/student published weekly schedule cleanly, applying any published
 * date-specific overrides without mutating the weekly template.
 */
async function buildPublishedWeeklyData(db, requestedDateStr = null) {
  const todayIST = getCurrentISTDateStr();
  const baseDate = (requestedDateStr && requestedDateStr !== 'INVALID') ? requestedDateStr : todayIST;
  const dateMap = getUpcomingDateMap(baseDate);
  const targetDates = Object.values(dateMap);

  const { rows: summaryRows } = await db.query(`
    SELECT id, dayOfWeek, mealType, items, specialItem, timings, isVegetarian, imageUrl, status, updatedAt
    FROM food_menu
    WHERE status = 'PUBLISHED'
  `);

  const { rows: publishedItems } = await db.query(
    `SELECT * FROM food_menu_items
     WHERE status = 'PUBLISHED'
       AND (applicableDate IS NULL OR applicableDate = ANY($1::date[]))
     ORDER BY displayOrder ASC, id ASC`,
    [targetDates]
  );

  const { rows: settingsRows } = await db.query(`
    SELECT key, value FROM hostelSettings 
    WHERE key IN ('messEnabled', 'messIncludedInRent', 'messMonthlyFee', 'breakfastTimings', 'lunchTimings', 'dinnerTimings')
  `);

  const cfgMap = {};
  for (const s of settingsRows) {
    cfgMap[s.key] = s.value;
  }

  const config = {
    messEnabled: cfgMap.messEnabled !== 'false',
    messIncludedInRent: cfgMap.messIncludedInRent !== 'false',
    messMonthlyFee: parseFloat(cfgMap.messMonthlyFee || 2500),
    breakfastTimings: cfgMap.breakfastTimings || '7:30 AM - 9:30 AM',
    lunchTimings: cfgMap.lunchTimings || '12:30 PM - 2:30 PM',
    dinnerTimings: cfgMap.dinnerTimings || '7:30 PM - 9:30 PM'
  };

  const weeklySchedule = {};
  const rawList = [];

  for (const day of DAYS_OF_WEEK) {
    weeklySchedule[day] = { Breakfast: null, Lunch: null, Dinner: null };
    const dayDate = dateMap[day];

    for (const meal of MEAL_TYPES) {
      const mealSummary = summaryRows.find(
        r => String(r.dayofweek || '').toLowerCase() === day.toLowerCase()
          && String(r.mealtype || '').toLowerCase() === meal.toLowerCase()
      );

      // Date-specific override items take precedence for that date; otherwise use weekly template items
      const dateOverrideItems = publishedItems.filter(
        it => formatDateOnly(it.applicabledate || it.applicableDate) === dayDate
          && String(it.mealtype || '').toLowerCase() === meal.toLowerCase()
      );

      const templateItems = publishedItems.filter(
        it => !(it.applicabledate || it.applicableDate)
          && String(it.dayofweek || '').toLowerCase() === day.toLowerCase()
          && String(it.mealtype || '').toLowerCase() === meal.toLowerCase()
      );

      const activeItems = dateOverrideItems.length > 0 ? dateOverrideItems : templateItems;
      const isDateOverride = dateOverrideItems.length > 0;

      if (activeItems.length > 0) {
        const joinedNames = activeItems.map(i => i.itemname || i.itemName).join(', ');
        const specials = activeItems.filter(i => i.isspecial || i.isSpecial).map(i => i.itemname || i.itemName);
        const defaultMealTiming = meal === 'Breakfast' ? config.breakfastTimings : (meal === 'Lunch' ? config.lunchTimings : config.dinnerTimings);
        const timings = (mealSummary && mealSummary.timings)
          || activeItems.find(i => i.timings)?.timings
          || defaultMealTiming;
        const isVeg = activeItems.every(i => (i.isvegetarian !== false && i.isVegetarian !== false));
        const imgUrl = activeItems.find(i => i.imageurl || i.imageUrl)?.imageurl || (mealSummary?.imageurl || null);

        const resolvedMeal = {
          id: mealSummary ? mealSummary.id : activeItems[0].id,
          dayofweek: day,
          mealtype: meal,
          items: joinedNames,
          specialitem: specials.length > 0 ? specials.join(', ') : (mealSummary ? mealSummary.specialitem : null),
          timings,
          isvegetarian: isVeg,
          imageurl: imgUrl,
          status: 'PUBLISHED',
          applicabledate: isDateOverride ? dayDate : null,
          isDateOverride,
          foodItems: activeItems.map(i => ({
            id: i.id,
            dayOfWeek: i.dayofweek || i.dayOfWeek,
            mealType: i.mealtype || i.mealType,
            itemName: i.itemname || i.itemName,
            description: i.description || '',
            applicableDate: formatDateOnly(i.applicabledate || i.applicableDate),
            displayOrder: i.displayorder || i.displayOrder || 1,
            imageUrl: i.imageurl || i.imageUrl || null,
            isVegetarian: i.isvegetarian !== false && i.isVegetarian !== false,
            isSpecial: !!(i.isspecial || i.isSpecial),
            status: 'PUBLISHED'
          }))
        };
        weeklySchedule[day][meal] = resolvedMeal;
        rawList.push(resolvedMeal);
      } else if (mealSummary && String(mealSummary.items || '').trim()) {
        const resolvedMeal = {
          ...mealSummary,
          applicabledate: null,
          isDateOverride: false,
          foodItems: String(mealSummary.items)
            .split(/,|\s+&\s+/)
            .map((name, idx) => ({
              id: null,
              dayOfWeek: day,
              mealType: meal,
              itemName: name.trim(),
              description: '',
              applicableDate: null,
              displayOrder: idx + 1,
              imageUrl: mealSummary.imageurl || null,
              isVegetarian: mealSummary.isvegetarian !== false,
              isSpecial: false,
              status: 'PUBLISHED'
            }))
            .filter(x => x.itemName)
        };
        weeklySchedule[day][meal] = resolvedMeal;
        rawList.push(resolvedMeal);
      }
    }
  }

  return {
    today: getCurrentISTDay(),
    todayDate: todayIST,
    dateMap,
    activeMeal: getActiveISTMeal(),
    weeklySchedule,
    rawList,
    config
  };
}

/**
 * GET /api/food/weekly
 * Returns complete 7-day published weekly menu for residents and public website
 */
async function getWeeklyMenu(req, res) {
  try {
    const db = await getDb();
    const rawDate = req.query ? req.query.date : null;
    const requestedDate = normalizeDateStr(rawDate);
    if (requestedDate === 'INVALID') {
      return res.status(400).json({ success: false, message: 'Invalid date format. Expected YYYY-MM-DD.' });
    }

    const data = await buildPublishedWeeklyData(db, requestedDate);

    return res.status(200).json({
      success: true,
      ...data
    });
  } catch (err) {
    console.error('Error fetching weekly food menu:', err);
    return res.status(500).json({ success: false, message: `Failed to load menu: ${err.message}` });
  }
}

/**
 * GET /api/food/today
 * Returns today's published meals based on IST (applying any date-specific override for today)
 */
async function getTodayMenu(req, res) {
  try {
    const db = await getDb();
    const today = getCurrentISTDay();
    const data = await buildPublishedWeeklyData(db, getCurrentISTDateStr());
    const daySched = data.weeklySchedule[today] || {};
    const meals = MEAL_TYPES.map(m => daySched[m]).filter(Boolean);

    return res.status(200).json({
      success: true,
      day: today,
      date: data.todayDate,
      activeMeal: data.activeMeal,
      meals
    });
  } catch (err) {
    console.error('Error fetching today food menu:', err);
    return res.status(500).json({ success: false, message: `Failed to load today's menu: ${err.message}` });
  }
}

/**
 * GET /api/food/admin/menu
 * Admin views all menu records and individual food items (including DRAFT & date overrides)
 */
async function getAdminWeeklyMenu(req, res) {
  try {
    const db = await getDb();
    const rawDate = req.query ? req.query.date : null;
    const filterDate = normalizeDateStr(rawDate);
    if (filterDate === 'INVALID') {
      return res.status(400).json({ success: false, message: 'Invalid date parameter. Expected YYYY-MM-DD.' });
    }

    const { rows: menuItems } = await db.query(`
      SELECT * FROM food_menu
      ORDER BY 
        CASE dayOfWeek
          WHEN 'Monday' THEN 1
          WHEN 'Tuesday' THEN 2
          WHEN 'Wednesday' THEN 3
          WHEN 'Thursday' THEN 4
          WHEN 'Friday' THEN 5
          WHEN 'Saturday' THEN 6
          WHEN 'Sunday' THEN 7
          ELSE 8
        END,
        CASE mealType
          WHEN 'Breakfast' THEN 1
          WHEN 'Lunch' THEN 2
          WHEN 'Snacks' THEN 3
          WHEN 'Dinner' THEN 4
          ELSE 5
        END
    `);

    const { rows: items } = await db.query(`
      SELECT * FROM food_menu_items
      ORDER BY 
        COALESCE(applicableDate, DATE '1970-01-01') ASC,
        CASE dayOfWeek
          WHEN 'Monday' THEN 1
          WHEN 'Tuesday' THEN 2
          WHEN 'Wednesday' THEN 3
          WHEN 'Thursday' THEN 4
          WHEN 'Friday' THEN 5
          WHEN 'Saturday' THEN 6
          WHEN 'Sunday' THEN 7
          ELSE 8
        END,
        CASE mealType
          WHEN 'Breakfast' THEN 1
          WHEN 'Lunch' THEN 2
          WHEN 'Snacks' THEN 3
          WHEN 'Dinner' THEN 4
          ELSE 5
        END,
        displayOrder ASC,
        id ASC
    `);

    const normalizedItems = items.map(it => ({
      ...it,
      applicabledate: formatDateOnly(it.applicabledate || it.applicableDate)
    }));

    const dateOverrides = Array.from(
      new Set(normalizedItems.map(i => i.applicabledate).filter(Boolean))
    ).sort();

    return res.status(200).json({
      success: true,
      menu: menuItems,
      items: normalizedItems,
      dateOverrides,
      selectedDate: filterDate
    });
  } catch (err) {
    console.error('Error fetching admin food menu:', err);
    return res.status(500).json({ success: false, message: `Failed to load admin menu: ${err.message}` });
  }
}

/**
 * POST /api/food/admin/items
 * Admin creates a new individual food item for a day/meal (optionally for a specific date or draft)
 */
async function createMenuItem(req, res) {
  try {
    const {
      dayOfWeek: rawDay,
      mealType: rawMeal,
      itemName,
      description,
      applicableDate: rawDate,
      displayOrder,
      isVegetarian,
      isSpecial,
      timings,
      status: rawStatus
    } = req.body || {};

    const cleanDate = normalizeDateStr(rawDate);
    if (cleanDate === 'INVALID') {
      return res.status(400).json({ success: false, message: 'Invalid applicableDate. Expected YYYY-MM-DD.' });
    }

    const dayOfWeek = normalizeDay(rawDay, cleanDate);
    if (!dayOfWeek) {
      return res.status(400).json({ success: false, message: `Valid dayOfWeek (${DAYS_OF_WEEK.join(', ')}) or applicableDate is required.` });
    }

    const mealType = normalizeMeal(rawMeal);
    if (!mealType) {
      return res.status(400).json({ success: false, message: 'Valid mealType (Breakfast, Lunch, Dinner) is required.' });
    }

    if (!itemName || !String(itemName).trim()) {
      return res.status(400).json({ success: false, message: 'Food item name is required.' });
    }
    const cleanName = String(itemName).trim();

    const status = normalizeStatus(rawStatus, 'PUBLISHED');
    if (!status) {
      return res.status(400).json({ success: false, message: 'Status must be PUBLISHED or DRAFT.' });
    }

    const orderNum = displayOrder !== undefined && displayOrder !== null && displayOrder !== ''
      ? Math.max(1, parseInt(displayOrder, 10) || 1)
      : 1;
    const isVeg = isVegetarian !== false && isVegetarian !== 'false' && isVegetarian !== 0 && isVegetarian !== '0';
    const specialFlag = isSpecial === true || isSpecial === 'true' || isSpecial === 1 || isSpecial === '1';
    const imageUrl = await resolveUploadedImageUrl(req, null);
    const cleanDesc = description ? String(description).trim() : null;
    const cleanTimings = timings ? String(timings).trim() : getDefaultTimings(mealType);
    const updaterName = req.user && req.user.name ? req.user.name : 'Hostel Administration';

    const db = await getDb();

    // Prevent duplicate item name in exact same (dayOfWeek, mealType, applicableDate)
    const { rows: dupRows } = await db.query(
      `SELECT id FROM food_menu_items
       WHERE LOWER(dayOfWeek) = LOWER($1)
         AND LOWER(mealType) = LOWER($2)
         AND LOWER(itemName) = LOWER($3)
         AND COALESCE(applicableDate, DATE '1970-01-01') = COALESCE($4::date, DATE '1970-01-01')`,
      [dayOfWeek, mealType, cleanName, cleanDate]
    );
    if (dupRows.length > 0) {
      return res.status(409).json({
        success: false,
        message: `'${cleanName}' already exists under ${dayOfWeek} ${mealType}${cleanDate ? ' (' + cleanDate + ')' : ''}.`
      });
    }

    const { rows: inserted } = await db.query(
      `INSERT INTO food_menu_items (
        dayOfWeek, mealType, itemName, description, applicableDate,
        displayOrder, imageUrl, isVegetarian, isSpecial, timings, status,
        createdBy, updatedBy, createdAt, updatedAt
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      RETURNING *`,
      [
        dayOfWeek,
        mealType,
        cleanName,
        cleanDesc,
        cleanDate,
        orderNum,
        imageUrl,
        isVeg,
        specialFlag,
        cleanTimings,
        status,
        updaterName
      ]
    );

    if (!cleanDate) {
      await syncFoodMenuTemplateFromItems(db, dayOfWeek, mealType, updaterName);
    }

    if (status === 'PUBLISHED') {
      safeBroadcastFoodUpdate({ action: 'created', dayOfWeek, mealType, applicableDate: cleanDate });
    }

    const item = inserted[0];
    item.applicabledate = formatDateOnly(item.applicabledate || item.applicableDate);

    return res.status(201).json({
      success: true,
      message: `${cleanName} added to ${dayOfWeek} ${mealType}${status === 'DRAFT' ? ' as Draft' : ''}.`,
      item
    });
  } catch (err) {
    console.error('Error creating menu item:', err);
    return res.status(500).json({ success: false, message: `Failed to create menu item: ${err.message}` });
  }
}

/**
 * PUT /api/food/admin/items/:id
 * Admin edits an existing food menu item
 */
async function updateMenuItem(req, res) {
  try {
    const { id } = req.params;
    if (!isValidNumericId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid menu item ID.' });
    }

    const db = await getDb();
    const { rows: existingRows } = await db.query(`SELECT * FROM food_menu_items WHERE id = $1`, [id]);
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Menu item not found.' });
    }
    const current = existingRows[0];

    const body = req.body || {};
    const cleanDate = body.applicableDate !== undefined
      ? normalizeDateStr(body.applicableDate)
      : formatDateOnly(current.applicabledate || current.applicableDate);

    if (cleanDate === 'INVALID') {
      return res.status(400).json({ success: false, message: 'Invalid applicableDate. Expected YYYY-MM-DD.' });
    }

    const dayOfWeek = body.dayOfWeek !== undefined
      ? normalizeDay(body.dayOfWeek, cleanDate)
      : (cleanDate && body.applicableDate !== undefined ? normalizeDay(null, cleanDate) : (current.dayofweek || current.dayOfWeek));
    if (!dayOfWeek) {
      return res.status(400).json({ success: false, message: 'Invalid dayOfWeek.' });
    }

    const mealType = body.mealType !== undefined
      ? normalizeMeal(body.mealType)
      : (current.mealtype || current.mealType);
    if (!mealType) {
      return res.status(400).json({ success: false, message: 'Invalid mealType.' });
    }

    const cleanName = body.itemName !== undefined ? String(body.itemName).trim() : (current.itemname || current.itemName);
    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Food item name cannot be empty.' });
    }

    const status = body.status !== undefined
      ? normalizeStatus(body.status, null)
      : (current.status || 'PUBLISHED');
    if (!status) {
      return res.status(400).json({ success: false, message: 'Status must be PUBLISHED or DRAFT.' });
    }

    const orderNum = body.displayOrder !== undefined && body.displayOrder !== ''
      ? Math.max(1, parseInt(body.displayOrder, 10) || 1)
      : (current.displayorder || current.displayOrder || 1);

    const isVeg = body.isVegetarian !== undefined
      ? (body.isVegetarian === true || body.isVegetarian === 'true' || body.isVegetarian === 1 || body.isVegetarian === '1')
      : (current.isvegetarian !== false);

    const specialFlag = body.isSpecial !== undefined
      ? (body.isSpecial === true || body.isSpecial === 'true' || body.isSpecial === 1 || body.isSpecial === '1')
      : !!(current.isspecial || current.isSpecial);

    const cleanDesc = body.description !== undefined
      ? (String(body.description || '').trim() || null)
      : current.description;

    const cleanTimings = body.timings !== undefined
      ? (String(body.timings || '').trim() || getDefaultTimings(mealType))
      : (current.timings || getDefaultTimings(mealType));

    const imageUrl = await resolveUploadedImageUrl(req, current.imageurl || current.imageUrl || null);
    const updaterName = req.user && req.user.name ? req.user.name : 'Hostel Administration';

    // Check duplicate against other items in same slot
    const { rows: dupRows } = await db.query(
      `SELECT id FROM food_menu_items
       WHERE id != $1
         AND LOWER(dayOfWeek) = LOWER($2)
         AND LOWER(mealType) = LOWER($3)
         AND LOWER(itemName) = LOWER($4)
         AND COALESCE(applicableDate, DATE '1970-01-01') = COALESCE($5::date, DATE '1970-01-01')`,
      [id, dayOfWeek, mealType, cleanName, cleanDate]
    );
    if (dupRows.length > 0) {
      return res.status(409).json({
        success: false,
        message: `'${cleanName}' already exists under ${dayOfWeek} ${mealType}${cleanDate ? ' (' + cleanDate + ')' : ''}.`
      });
    }

    const { rows: updatedRows } = await db.query(
      `UPDATE food_menu_items
       SET dayOfWeek = $1,
           mealType = $2,
           itemName = $3,
           description = $4,
           applicableDate = $5,
           displayOrder = $6,
           imageUrl = $7,
           isVegetarian = $8,
           isSpecial = $9,
           timings = $10,
           status = $11,
           updatedBy = $12,
           updatedAt = CURRENT_TIMESTAMP
       WHERE id = $13
       RETURNING *`,
      [
        dayOfWeek, mealType, cleanName, cleanDesc, cleanDate,
        orderNum, imageUrl, isVeg, specialFlag, cleanTimings, status,
        updaterName, id
      ]
    );

    const prevDate = formatDateOnly(current.applicabledate || current.applicableDate);
    if (!prevDate) {
      await syncFoodMenuTemplateFromItems(db, current.dayofweek || current.dayOfWeek, current.mealtype || current.mealType, updaterName);
    }
    if (!cleanDate) {
      await syncFoodMenuTemplateFromItems(db, dayOfWeek, mealType, updaterName);
    }

    safeBroadcastFoodUpdate({ action: 'updated', id: Number(id), dayOfWeek, mealType, applicableDate: cleanDate });

    const item = updatedRows[0];
    item.applicabledate = formatDateOnly(item.applicabledate || item.applicableDate);

    return res.status(200).json({
      success: true,
      message: `${cleanName} updated successfully.`,
      item
    });
  } catch (err) {
    console.error('Error updating menu item:', err);
    return res.status(500).json({ success: false, message: `Failed to update menu item: ${err.message}` });
  }
}

/**
 * DELETE /api/food/admin/items/:id
 * Admin deletes a food menu item
 */
async function deleteMenuItem(req, res) {
  try {
    const { id } = req.params;
    if (!isValidNumericId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid menu item ID.' });
    }

    const db = await getDb();
    const { rows: deleted } = await db.query(
      `DELETE FROM food_menu_items WHERE id = $1 RETURNING *`,
      [id]
    );

    if (deleted.length === 0) {
      return res.status(404).json({ success: false, message: 'Menu item not found.' });
    }

    const removed = deleted[0];
    const removedDate = formatDateOnly(removed.applicabledate || removed.applicableDate);
    const updaterName = req.user && req.user.name ? req.user.name : 'Hostel Administration';

    if (!removedDate) {
      await syncFoodMenuTemplateFromItems(db, removed.dayofweek || removed.dayOfWeek, removed.mealtype || removed.mealType, updaterName);
    }

    safeBroadcastFoodUpdate({
      action: 'deleted',
      id: Number(id),
      dayOfWeek: removed.dayofweek || removed.dayOfWeek,
      mealType: removed.mealtype || removed.mealType,
      applicableDate: removedDate
    });

    return res.status(200).json({
      success: true,
      message: `Deleted '${removed.itemname || removed.itemName}' from menu.`
    });
  } catch (err) {
    console.error('Error deleting menu item:', err);
    return res.status(500).json({ success: false, message: `Failed to delete menu item: ${err.message}` });
  }
}

/**
 * POST /api/food/admin/publish
 * Publish targeted draft items (by itemId, day+meal+date, day+date, or all drafts)
 */
async function publishMenuScope(req, res) {
  try {
    const { itemId, dayOfWeek: rawDay, mealType: rawMeal, applicableDate: rawDate, publishAll } = req.body || {};
    const db = await getDb();
    const updaterName = req.user && req.user.name ? req.user.name : 'Hostel Administration';

    const cleanDate = normalizeDateStr(rawDate);
    if (cleanDate === 'INVALID') {
      return res.status(400).json({ success: false, message: 'Invalid applicableDate. Expected YYYY-MM-DD.' });
    }

    const affectedSlots = new Set();

    if (itemId) {
      if (!isValidNumericId(itemId)) {
        return res.status(400).json({ success: false, message: 'Invalid itemId.' });
      }
      const { rows } = await db.query(
        `UPDATE food_menu_items SET status = 'PUBLISHED', updatedBy = $1, updatedAt = CURRENT_TIMESTAMP
         WHERE id = $2 RETURNING *`,
        [updaterName, itemId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Menu item not found.' });
      }
      if (!rows[0].applicabledate) {
        affectedSlots.add(`${rows[0].dayofweek}|${rows[0].mealtype}`);
      }
    } else if (publishAll) {
      const { rows } = await db.query(
        `UPDATE food_menu_items SET status = 'PUBLISHED', updatedBy = $1, updatedAt = CURRENT_TIMESTAMP
         WHERE status = 'DRAFT' RETURNING *`,
        [updaterName]
      );
      for (const r of rows) {
        if (!r.applicabledate) affectedSlots.add(`${r.dayofweek}|${r.mealtype}`);
      }
      await db.query(
        `UPDATE food_menu SET status = 'PUBLISHED', updatedBy = $1, updatedAt = CURRENT_TIMESTAMP
         WHERE status = 'DRAFT' AND TRIM(items) != ''`,
        [updaterName]
      );
    } else {
      const dayOfWeek = normalizeDay(rawDay, cleanDate);
      const mealType = rawMeal ? normalizeMeal(rawMeal) : null;
      if (!dayOfWeek && !cleanDate) {
        return res.status(400).json({ success: false, message: 'Specify itemId, dayOfWeek, applicableDate, or publishAll: true.' });
      }

      const params = [updaterName];
      let where = `WHERE 1=1`;
      if (dayOfWeek) {
        params.push(dayOfWeek);
        where += ` AND LOWER(dayOfWeek) = LOWER($${params.length})`;
      }
      if (mealType) {
        params.push(mealType);
        where += ` AND LOWER(mealType) = LOWER($${params.length})`;
      }
      if (cleanDate) {
        params.push(cleanDate);
        where += ` AND applicableDate = $${params.length}::date`;
      } else {
        where += ` AND applicableDate IS NULL`;
      }

      const { rows } = await db.query(
        `UPDATE food_menu_items SET status = 'PUBLISHED', updatedBy = $1, updatedAt = CURRENT_TIMESTAMP
         ${where} RETURNING *`,
        params
      );
      for (const r of rows) {
        if (!r.applicabledate) affectedSlots.add(`${r.dayofweek}|${r.mealtype}`);
      }
      if (!cleanDate && dayOfWeek) {
        if (mealType) affectedSlots.add(`${dayOfWeek}|${mealType}`);
        else MEAL_TYPES.forEach(m => affectedSlots.add(`${dayOfWeek}|${m}`));
      }
    }

    for (const slot of affectedSlots) {
      const [d, m] = slot.split('|');
      await syncFoodMenuTemplateFromItems(db, d, m, updaterName);
    }

    safeBroadcastFoodUpdate({ action: 'published' });

    return res.status(200).json({
      success: true,
      message: 'Menu changes published and synchronized across website and student portals.'
    });
  } catch (err) {
    console.error('Error publishing menu scope:', err);
    return res.status(500).json({ success: false, message: `Failed to publish menu: ${err.message}` });
  }
}

/**
 * PUT /api/food/admin/menu
 * Admin updates or creates a specific day and meal menu summary
 */
async function updateMealMenu(req, res) {
  try {
    const { dayOfWeek: rawDay, mealType: rawMeal, items, specialItem, timings, isVegetarian, status: rawStatus, applicableDate: rawDate, syncItems } = req.body || {};

    const cleanDate = normalizeDateStr(rawDate);
    if (cleanDate === 'INVALID') {
      return res.status(400).json({ success: false, message: 'Invalid applicableDate. Expected YYYY-MM-DD.' });
    }

    const dayOfWeek = normalizeDay(rawDay, cleanDate);
    const mealType = normalizeMeal(rawMeal);

    if (!dayOfWeek || !mealType || !items || !String(items).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Valid dayOfWeek, mealType, and items are required fields.'
      });
    }

    const finalStatus = normalizeStatus(rawStatus, 'PUBLISHED');
    if (!finalStatus) {
      return res.status(400).json({ success: false, message: 'Status must be PUBLISHED or DRAFT.' });
    }

    const db = await getDb();
    const updaterName = req.user && req.user.name ? req.user.name : 'Hostel Administration';
    const isVeg = isVegetarian === true || isVegetarian === 'true' || isVegetarian === 1;
    const finalTimings = (timings && String(timings).trim()) ? String(timings).trim() : getDefaultTimings(mealType);

    // Date-specific override path: write only to food_menu_items with applicableDate without mutating weekly template
    if (cleanDate) {
      const itemList = String(items).split(/,|\s+&\s+/).map(s => s.trim()).filter(Boolean);
      await db.query('BEGIN');
      try {
        await db.query(
          `DELETE FROM food_menu_items
           WHERE LOWER(dayOfWeek) = LOWER($1) AND LOWER(mealType) = LOWER($2) AND applicableDate = $3::date`,
          [dayOfWeek, mealType, cleanDate]
        );
        let ord = 1;
        for (const name of itemList) {
          const isSpec = specialItem ? name.toLowerCase().includes(String(specialItem).trim().toLowerCase()) : false;
          await db.query(
            `INSERT INTO food_menu_items (
              dayOfWeek, mealType, itemName, description, applicableDate,
              displayOrder, isVegetarian, isSpecial, timings, status, createdBy, updatedBy
            ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $10, $10)`,
            [dayOfWeek, mealType, name, cleanDate, ord++, isVeg, isSpec, finalTimings, finalStatus, updaterName]
          );
        }
        await db.query('COMMIT');
      } catch (txErr) {
        await db.query('ROLLBACK');
        throw txErr;
      }

      if (finalStatus === 'PUBLISHED') {
        safeBroadcastFoodUpdate({ action: 'date_override_updated', dayOfWeek, mealType, applicableDate: cleanDate });
      }

      return res.status(200).json({
        success: true,
        message: `${dayOfWeek} (${cleanDate}) ${mealType} menu updated successfully.`,
        meal: {
          dayofweek: dayOfWeek,
          mealtype: mealType,
          items: String(items).trim(),
          specialitem: specialItem ? String(specialItem).trim() : null,
          timings: finalTimings,
          isvegetarian: isVeg,
          applicabledate: cleanDate,
          status: finalStatus
        }
      });
    }

    // Weekly template update path
    const { rows } = await db.query(
      `INSERT INTO food_menu (dayOfWeek, mealType, items, specialItem, timings, isVegetarian, status, updatedBy, updatedAt)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
       ON CONFLICT (dayOfWeek, mealType) DO UPDATE SET
         items = EXCLUDED.items,
         specialItem = EXCLUDED.specialItem,
         timings = EXCLUDED.timings,
         isVegetarian = EXCLUDED.isVegetarian,
         status = EXCLUDED.status,
         updatedBy = EXCLUDED.updatedBy,
         updatedAt = CURRENT_TIMESTAMP
       RETURNING *`,
      [dayOfWeek, mealType, String(items).trim(), specialItem ? String(specialItem).trim() : null, finalTimings, isVeg, finalStatus, updaterName]
    );

    // Sync food_menu_items template rows for this meal while preserving existing descriptions/images for matching item names
    if (syncItems !== false) {
      const { rows: prevItems } = await db.query(
        `SELECT * FROM food_menu_items WHERE LOWER(dayOfWeek) = LOWER($1) AND LOWER(mealType) = LOWER($2) AND applicableDate IS NULL`,
        [dayOfWeek, mealType]
      );
      const prevByName = new Map(prevItems.map(p => [String(p.itemname || '').toLowerCase(), p]));

      const parts = String(items).split(/,|\s+&\s+/).map(s => s.trim()).filter(Boolean);
      await db.query('BEGIN');
      try {
        await db.query(
          `DELETE FROM food_menu_items WHERE LOWER(dayOfWeek) = LOWER($1) AND LOWER(mealType) = LOWER($2) AND applicableDate IS NULL`,
          [dayOfWeek, mealType]
        );
        let ord = 1;
        for (const name of parts) {
          const prev = prevByName.get(name.toLowerCase());
          const isSpec = specialItem ? name.toLowerCase().includes(String(specialItem).trim().split('/')[0].trim().toLowerCase()) : !!(prev && prev.isspecial);
          await db.query(
            `INSERT INTO food_menu_items (
              dayOfWeek, mealType, itemName, description, applicableDate,
              displayOrder, imageUrl, isVegetarian, isSpecial, timings, status, createdBy, updatedBy
            ) VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9, $10, $11, $11)
            ON CONFLICT DO NOTHING`,
            [
              dayOfWeek,
              mealType,
              name,
              prev ? prev.description : null,
              ord++,
              prev ? prev.imageurl : null,
              isVeg,
              isSpec,
              finalTimings,
              finalStatus,
              updaterName
            ]
          );
        }
        await db.query('COMMIT');
      } catch (txErr) {
        await db.query('ROLLBACK');
        throw txErr;
      }
    }

    safeBroadcastFoodUpdate({ action: 'meal_updated', dayOfWeek, mealType, status: finalStatus });

    return res.status(200).json({
      success: true,
      message: `${dayOfWeek} ${mealType} menu updated successfully.`,
      meal: rows[0]
    });
  } catch (err) {
    console.error('Error updating meal menu:', err);
    return res.status(500).json({ success: false, message: `Failed to update meal: ${err.message}` });
  }
}

/**
 * POST /api/food/admin/publish-week
 * Admin bulk publishes or updates the entire weekly schedule
 */
async function publishWeeklyMenu(req, res) {
  try {
    const { meals } = req.body || {};
    if (!meals || !Array.isArray(meals)) {
      return res.status(400).json({ success: false, message: 'meals array is required.' });
    }

    const db = await getDb();
    const updaterName = req.user && req.user.name ? req.user.name : 'Hostel Administration';

    await db.query('BEGIN');
    try {
      for (const meal of meals) {
        if (!meal.dayOfWeek || !meal.mealType || !meal.items) continue;
        const dayNorm = normalizeDay(meal.dayOfWeek);
        const mealNorm = normalizeMeal(meal.mealType);
        if (!dayNorm || !mealNorm) continue;

        const isVeg = meal.isVegetarian === true || meal.isVegetarian === 'true';
        await db.query(
          `INSERT INTO food_menu (dayOfWeek, mealType, items, specialItem, timings, isVegetarian, status, updatedBy, updatedAt)
           VALUES ($1, $2, $3, $4, $5, $6, 'PUBLISHED', $7, CURRENT_TIMESTAMP)
           ON CONFLICT (dayOfWeek, mealType) DO UPDATE SET
             items = EXCLUDED.items,
             specialItem = EXCLUDED.specialItem,
             timings = EXCLUDED.timings,
             isVegetarian = EXCLUDED.isVegetarian,
             status = 'PUBLISHED',
             updatedBy = EXCLUDED.updatedBy,
             updatedAt = CURRENT_TIMESTAMP`,
          [
            dayNorm,
            mealNorm,
            String(meal.items).trim(),
            meal.specialItem ? String(meal.specialItem).trim() : null,
            meal.timings || getDefaultTimings(mealNorm),
            isVeg,
            updaterName
          ]
        );
      }

      // Also publish any weekly template DRAFT items in food_menu_items
      await db.query(
        `UPDATE food_menu_items SET status = 'PUBLISHED', updatedBy = $1, updatedAt = CURRENT_TIMESTAMP
         WHERE applicableDate IS NULL AND status = 'DRAFT'`,
        [updaterName]
      );

      await db.query('COMMIT');

      safeBroadcastFoodUpdate({ action: 'week_published' });

      return res.status(200).json({
        success: true,
        message: 'Weekly food menu published successfully for all residents.'
      });
    } catch (txErr) {
      await db.query('ROLLBACK');
      throw txErr;
    }
  } catch (err) {
    console.error('Error publishing weekly menu:', err);
    return res.status(500).json({ success: false, message: `Failed to publish menu: ${err.message}` });
  }
}

/**
 * GET /api/food/preferences
 * Student retrieves their dietary preferences & mess subscription
 */
async function getStudentPreferences(req, res) {
  try {
    const db = await getDb();
    const { rows: studentRows } = await db.query(
      `SELECT id, studentName FROM students WHERE userId = $1`,
      [req.user.id]
    );

    if (studentRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }

    const studentId = studentRows[0].id;
    const { rows: prefRows } = await db.query(
      `SELECT * FROM student_food_preferences WHERE studentId = $1`,
      [studentId]
    );

    const preference = prefRows[0] || {
      studentId,
      dietaryType: 'NON_VEG',
      isMessOpted: true,
      monthlyMessFee: 0,
      allergies: '',
      specialInstructions: ''
    };

    return res.status(200).json({
      success: true,
      preference
    });
  } catch (err) {
    console.error('Error fetching student food preferences:', err);
    return res.status(500).json({ success: false, message: `Failed to fetch preferences: ${err.message}` });
  }
}

/**
 * PUT /api/food/preferences
 * Student updates their dietary preferences & mess subscription
 */
async function updateStudentPreferences(req, res) {
  try {
    const { dietaryType, isMessOpted, allergies, specialInstructions } = req.body;
    const db = await getDb();

    const { rows: studentRows } = await db.query(
      `SELECT id FROM students WHERE userId = $1`,
      [req.user.id]
    );

    if (studentRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Student record not found.' });
    }

    const studentId = studentRows[0].id;
    const validDiet = ['VEG', 'NON_VEG', 'EGGITARIAN'].includes(dietaryType) ? dietaryType : 'NON_VEG';
    const messOpt = isMessOpted !== false && isMessOpted !== 'false';

    const { rows: updatedRows } = await db.query(
      `INSERT INTO student_food_preferences (studentId, dietaryType, isMessOpted, allergies, specialInstructions, updatedAt)
       VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
       ON CONFLICT (studentId) DO UPDATE SET
         dietaryType = EXCLUDED.dietaryType,
         isMessOpted = EXCLUDED.isMessOpted,
         allergies = EXCLUDED.allergies,
         specialInstructions = EXCLUDED.specialInstructions,
         updatedAt = CURRENT_TIMESTAMP
       RETURNING *`,
      [
        studentId,
        validDiet,
        messOpt,
        allergies ? allergies.trim() : null,
        specialInstructions ? specialInstructions.trim() : null
      ]
    );

    return res.status(200).json({
      success: true,
      message: 'Dietary preferences and mess options updated successfully.',
      preference: updatedRows[0]
    });
  } catch (err) {
    console.error('Error updating food preferences:', err);
    return res.status(500).json({ success: false, message: `Failed to update preferences: ${err.message}` });
  }
}

/**
 * GET /api/food/admin/preferences
 * Admin views resident dietary summary & mess roster
 */
async function getAdminDietaryRoster(req, res) {
  try {
    const db = await getDb();

    const { rows: roster } = await db.query(`
      SELECT 
        s.id as studentId,
        s.studentName,
        s.studentCustomId,
        s.phone,
        r.roomNumber,
        b.bedLabel,
        COALESCE(fp.dietaryType, 'NON_VEG') as dietaryType,
        COALESCE(fp.isMessOpted, true) as isMessOpted,
        fp.allergies,
        fp.specialInstructions,
        fp.updatedAt as preferenceUpdatedAt
      FROM students s
      LEFT JOIN rooms r ON s.roomId = r.id
      LEFT JOIN beds b ON s.bedId = b.id
      LEFT JOIN student_food_preferences fp ON s.id = fp.studentId
      WHERE s.status = 'active'
      ORDER BY r.roomNumber ASC NULLS LAST, s.studentName ASC
    `);

    let totalResidents = roster.length;
    let messOptedCount = 0;
    let vegCount = 0;
    let nonVegCount = 0;
    let eggCount = 0;
    let allergiesCount = 0;

    for (const r of roster) {
      if (r.ismessopted) messOptedCount++;
      const dt = (r.dietarytype || 'NON_VEG').toUpperCase();
      if (dt === 'VEG') vegCount++;
      else if (dt === 'EGGITARIAN') eggCount++;
      else nonVegCount++;

      if (r.allergies && r.allergies.trim()) allergiesCount++;
    }

    return res.status(200).json({
      success: true,
      metrics: {
        totalResidents,
        messOptedCount,
        vegCount,
        nonVegCount,
        eggCount,
        allergiesCount
      },
      roster
    });
  } catch (err) {
    console.error('Error fetching dietary roster:', err);
    return res.status(500).json({ success: false, message: `Failed to load roster: ${err.message}` });
  }
}

/**
 * GET /api/food/admin/complaints
 * Retrieve food and mess specific complaints
 */
async function getFoodComplaints(req, res) {
  try {
    const db = await getDb();
    const { rows: complaints } = await db.query(`
      SELECT c.*, 
             s.studentName, s.phone,
             r.roomNumber, b.bedLabel
      FROM complaints c
      JOIN students s ON c.studentId = s.id
      LEFT JOIN rooms r ON COALESCE(c.roomId, s.roomId) = r.id
      LEFT JOIN beds b ON COALESCE(c.bedId, s.bedId) = b.id
      WHERE LOWER(c.category) LIKE '%food%' OR LOWER(c.category) LIKE '%mess%' OR LOWER(c.category) LIKE '%dining%'
      ORDER BY c.createdAt DESC
    `);

    return res.status(200).json({
      success: true,
      complaints,
      count: complaints.length
    });
  } catch (err) {
    console.error('Error fetching food complaints:', err);
    return res.status(500).json({ success: false, message: `Failed to load food complaints: ${err.message}` });
  }
}

/**
 * GET /api/food/config
 * Get mess configuration
 */
async function getMessConfig(req, res) {
  try {
    const db = await getDb();
    const { rows } = await db.query(`
      SELECT key, value FROM hostelSettings
      WHERE key IN ('messEnabled', 'messIncludedInRent', 'messMonthlyFee', 'breakfastTimings', 'lunchTimings', 'dinnerTimings')
    `);

    const config = {};
    for (const r of rows) {
      config[r.key] = r.value;
    }

    return res.status(200).json({
      success: true,
      config: {
        messEnabled: config.messEnabled !== 'false',
        messIncludedInRent: config.messIncludedInRent !== 'false',
        messMonthlyFee: parseFloat(config.messMonthlyFee || 2500),
        breakfastTimings: config.breakfastTimings || '7:30 AM - 9:30 AM',
        lunchTimings: config.lunchTimings || '12:30 PM - 2:30 PM',
        dinnerTimings: config.dinnerTimings || '7:30 PM - 9:30 PM'
      }
    });
  } catch (err) {
    console.error('Error fetching mess config:', err);
    return res.status(500).json({ success: false, message: `Failed to load config: ${err.message}` });
  }
}

/**
 * PUT /api/food/admin/config
 * Update mess configuration
 */
async function updateMessConfig(req, res) {
  try {
    const { messEnabled, messIncludedInRent, messMonthlyFee, breakfastTimings, lunchTimings, dinnerTimings } = req.body;
    const db = await getDb();

    const updates = [
      { key: 'messEnabled', value: String(messEnabled !== false) },
      { key: 'messIncludedInRent', value: String(messIncludedInRent !== false) },
      { key: 'messMonthlyFee', value: String(Math.max(0, parseFloat(messMonthlyFee) || 0)) },
      { key: 'breakfastTimings', value: breakfastTimings ? breakfastTimings.trim() : '7:30 AM - 9:30 AM' },
      { key: 'lunchTimings', value: lunchTimings ? lunchTimings.trim() : '12:30 PM - 2:30 PM' },
      { key: 'dinnerTimings', value: dinnerTimings ? dinnerTimings.trim() : '7:30 PM - 9:30 PM' }
    ];

    for (const u of updates) {
      await db.query(
        `INSERT INTO hostelSettings (key, value)
         VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [u.key, u.value]
      );
    }

    safeBroadcastFoodUpdate({ action: 'config_updated' });

    return res.status(200).json({
      success: true,
      message: 'Mess configuration updated successfully.'
    });
  } catch (err) {
    console.error('Error updating mess config:', err);
    return res.status(500).json({ success: false, message: `Failed to update config: ${err.message}` });
  }
}

module.exports = {
  getWeeklyMenu,
  getTodayMenu,
  getAdminWeeklyMenu,
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
  publishMenuScope,
  updateMealMenu,
  publishWeeklyMenu,
  getStudentPreferences,
  updateStudentPreferences,
  getAdminDietaryRoster,
  getFoodComplaints,
  getMessConfig,
  updateMessConfig
};
