const { getDb } = require('../config/db');
const { deleteFile, syncReqFilesToCloudinary } = require('../services/uploadService');

const VALID_CATEGORIES = [
  'Electricity',
  'Water',
  'Food',
  'Maintenance',
  'Salaries',
  'Cleaning',
  'Others'
];

/**
 * Get expenses with search, filtering, and date range support
 */
async function getExpenses(req, res) {
  try {
    const db = await getDb();
    const { search, category, paymentMode, paymentStatus, startDate, endDate, month } = req.query;

    const conditions = [];
    const params = [];
    let paramIndex = 1;

    if (search && search.trim()) {
      const searchPattern = `%${search.trim()}%`;
      conditions.push(`(
        title ILIKE $${paramIndex} OR 
        COALESCE(vendorName, paidTo, '') ILIKE $${paramIndex} OR 
        COALESCE(referenceNumber, invoiceRef, '') ILIKE $${paramIndex} OR 
        COALESCE(notes, '') ILIKE $${paramIndex}
      )`);
      params.push(searchPattern);
      paramIndex++;
    }

    if (category && category !== 'all' && category.trim()) {
      conditions.push(`category = $${paramIndex}`);
      params.push(category.trim());
      paramIndex++;
    }

    if (paymentMode && paymentMode !== 'all' && paymentMode.trim()) {
      conditions.push(`paymentMode = $${paramIndex}`);
      params.push(paymentMode.trim());
      paramIndex++;
    }

    if (paymentStatus && paymentStatus !== 'all' && paymentStatus.trim()) {
      conditions.push(`paymentStatus = $${paramIndex}`);
      params.push(paymentStatus.trim().toLowerCase());
      paramIndex++;
    }

    if (month && /^\d{4}-\d{2}$/.test(month.trim())) {
      conditions.push(`TO_CHAR(expenseDate, 'YYYY-MM') = $${paramIndex}`);
      params.push(month.trim());
      paramIndex++;
    } else {
      if (startDate && startDate.trim()) {
        conditions.push(`expenseDate >= $${paramIndex}`);
        params.push(startDate.trim());
        paramIndex++;
      }
      if (endDate && endDate.trim()) {
        conditions.push(`expenseDate <= $${paramIndex}`);
        params.push(endDate.trim());
        paramIndex++;
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const query = `
      SELECT 
        id,
        title,
        category,
        amount,
        TO_CHAR(expenseDate, 'YYYY-MM-DD') AS "expenseDate",
        COALESCE(vendorName, paidTo) AS "vendorName",
        paymentMode AS "paymentMode",
        COALESCE(referenceNumber, invoiceRef) AS "referenceNumber",
        COALESCE(paymentStatus, 'paid') AS "paymentStatus",
        billUrl AS "billUrl",
        billPublicId AS "billPublicId",
        notes,
        createdAt AS "createdAt",
        updatedAt AS "updatedAt"
      FROM expenses
      ${whereClause}
      ORDER BY expenseDate DESC, id DESC
    `;

    const { rows } = await db.query(query, params);

    // Compute sum of filtered expenses
    const totalAmount = rows.reduce((sum, item) => sum + parseFloat(item.amount || 0), 0);

    return res.status(200).json({
      success: true,
      count: rows.length,
      totalAmount: Math.round(totalAmount * 100) / 100,
      expenses: rows
    });
  } catch (err) {
    console.error('getExpenses Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve expenses: ' + err.message });
  }
}

/**
 * Get comprehensive Accounting & Profit & Loss Summary
 */
async function getAccountingSummary(req, res) {
  try {
    const db = await getDb();
    const targetMonth = req.query.month || new Date().toISOString().slice(0, 7); // e.g. '2026-11'

    // Consolidated expenses stats (all-time, target month, and pending stats in 1 query)
    const expenseStatsRes = await db.query(`
      SELECT 
        COALESCE(SUM(amount), 0) AS total_all_time,
        COALESCE(SUM(CASE WHEN TO_CHAR(expenseDate, 'YYYY-MM') = $1 THEN amount ELSE 0 END), 0) AS total_month,
        COALESCE(COUNT(CASE WHEN paymentStatus = 'pending' THEN 1 END), 0) AS pending_count,
        COALESCE(SUM(CASE WHEN paymentStatus = 'pending' THEN amount ELSE 0 END), 0) AS pending_amount
      FROM expenses
    `, [targetMonth]);

    const totalExpensesAllTime = parseFloat(expenseStatsRes.rows[0]?.total_all_time || 0);
    const monthExpenses = parseFloat(expenseStatsRes.rows[0]?.total_month || 0);
    const pendingExpensesCount = parseInt(expenseStatsRes.rows[0]?.pending_count || 0);
    const pendingExpensesAmount = parseFloat(expenseStatsRes.rows[0]?.pending_amount || 0);

    // Consolidated payment history query for monthly income & all-time income
    const payHistoryStatsRes = await db.query(`
      SELECT 
        COALESCE(SUM(amount), 0) AS total_all_time,
        COALESCE(SUM(CASE WHEN TO_CHAR(paymentDate, 'YYYY-MM') = $1 THEN amount ELSE 0 END), 0) AS total_month
      FROM paymentHistory
    `, [targetMonth]);

    let totalIncomeAllTime = parseFloat(payHistoryStatsRes.rows[0]?.total_all_time || 0);
    let monthIncome = parseFloat(payHistoryStatsRes.rows[0]?.total_month || 0);

    // If paymentHistory is empty, fallback to payments table
    if (totalIncomeAllTime === 0) {
      const paymentsStatsRes = await db.query(`
        SELECT 
          COALESCE(SUM(amountPaid), 0) AS total_all_time,
          COALESCE(SUM(CASE WHEN billingMonth = $1 THEN amountPaid ELSE 0 END), 0) AS total_month
        FROM payments 
        WHERE amountPaid > 0
      `, [targetMonth]);
      totalIncomeAllTime = parseFloat(paymentsStatsRes.rows[0]?.total_all_time || 0);
      monthIncome = parseFloat(paymentsStatsRes.rows[0]?.total_month || 0);
    }

    // Category Breakdown in 1 query
    const categoryRowsRes = await db.query(`
      SELECT 
        category,
        COUNT(*) AS count,
        COALESCE(SUM(amount), 0) AS total
      FROM expenses
      GROUP BY category
      ORDER BY total DESC
    `);
    const categoryRows = categoryRowsRes.rows;

    const categoryBreakdown = VALID_CATEGORIES.map(cat => {
      const found = categoryRows.find(r => r.category.toLowerCase() === cat.toLowerCase());
      const catTotal = found ? parseFloat(found.total) : 0;
      const catCount = found ? parseInt(found.count) : 0;
      const percentage = totalExpensesAllTime > 0 ? ((catTotal / totalExpensesAllTime) * 100).toFixed(1) : 0;
      return {
        category: cat,
        total: Math.round(catTotal * 100) / 100,
        count: catCount,
        percentage: parseFloat(percentage)
      };
    });

    // Monthly Trend: 3 grouped queries instead of 18 loop queries
    const expMonthlyRes = await db.query(`
      SELECT 
        TO_CHAR(expenseDate, 'YYYY-MM') AS month,
        COALESCE(SUM(amount), 0) AS total
      FROM expenses
      GROUP BY TO_CHAR(expenseDate, 'YYYY-MM')
    `);
    const expMap = {};
    for (const r of expMonthlyRes.rows) {
      expMap[r.month] = parseFloat(r.total || 0);
    }

    const payHistoryMonthlyRes = await db.query(`
      SELECT 
        TO_CHAR(paymentDate, 'YYYY-MM') AS month,
        COALESCE(SUM(amount), 0) AS total
      FROM paymentHistory
      GROUP BY TO_CHAR(paymentDate, 'YYYY-MM')
    `);
    const incMap = {};
    for (const r of payHistoryMonthlyRes.rows) {
      incMap[r.month] = parseFloat(r.total || 0);
    }

    const paymentsMonthlyRes = await db.query(`
      SELECT 
        billingMonth AS month,
        COALESCE(SUM(amountPaid), 0) AS total
      FROM payments
      WHERE amountPaid > 0
      GROUP BY billingMonth
    `);
    for (const r of paymentsMonthlyRes.rows) {
      if (!incMap[r.month] || incMap[r.month] === 0) {
        incMap[r.month] = parseFloat(r.total || 0);
      }
    }

    const monthsTrend = [];
    const dateCursor = new Date();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(dateCursor.getFullYear(), dateCursor.getMonth() - i, 1);
      const mStr = d.toISOString().slice(0, 7);
      const mLabel = d.toLocaleString('en-US', { month: 'short', year: 'numeric' });

      const inc = incMap[mStr] || 0;
      const exp = expMap[mStr] || 0;
      const net = inc - exp;
      const margin = inc > 0 ? Math.round(((net / inc) * 100) * 10) / 10 : 0;

      monthsTrend.push({
        month: mStr,
        label: mLabel,
        income: Math.round(inc * 100) / 100,
        expenses: Math.round(exp * 100) / 100,
        netProfit: Math.round(net * 100) / 100,
        margin
      });
    }

    const netProfitAllTime = totalIncomeAllTime - totalExpensesAllTime;
    const netProfitMonth = monthIncome - monthExpenses;
    const allTimeMargin = totalIncomeAllTime > 0 ? ((netProfitAllTime / totalIncomeAllTime) * 100).toFixed(1) : 0;
    const monthMargin = monthIncome > 0 ? ((netProfitMonth / monthIncome) * 100).toFixed(1) : 0;

    return res.status(200).json({
      success: true,
      summary: {
        targetMonth,
        monthIncome: Math.round(monthIncome * 100) / 100,
        monthExpenses: Math.round(monthExpenses * 100) / 100,
        monthNetProfit: Math.round(netProfitMonth * 100) / 100,
        monthMargin: parseFloat(monthMargin),
        totalIncomeAllTime: Math.round(totalIncomeAllTime * 100) / 100,
        totalExpensesAllTime: Math.round(totalExpensesAllTime * 100) / 100,
        netProfitAllTime: Math.round(netProfitAllTime * 100) / 100,
        allTimeMargin: parseFloat(allTimeMargin),
        pendingExpensesCount,
        pendingExpensesAmount: Math.round(pendingExpensesAmount * 100) / 100,
        categoryBreakdown,
        monthsTrend
      }
    });
  } catch (err) {
    console.error('getAccountingSummary Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to retrieve accounting summary: ' + err.message });
  }
}

/**
 * Add a new expense
 */
async function addExpense(req, res) {
  try {
    const db = await getDb();
    const {
      title,
      category,
      amount,
      expenseDate,
      vendorName,
      paymentMode,
      referenceNumber,
      paymentStatus,
      notes
    } = req.body;

    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, message: 'Expense title or description is required.' });
    }

    if (!category || !category.trim()) {
      return res.status(400).json({ success: false, message: 'Expense category is required.' });
    }

    // Verify valid category
    const matchedCategory = VALID_CATEGORIES.find(c => c.toLowerCase() === category.trim().toLowerCase());
    const finalCategory = matchedCategory || 'Others';

    const numAmount = parseFloat(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Please provide a valid positive expense amount.' });
    }

    const finalDate = expenseDate && expenseDate.trim() ? expenseDate.trim() : new Date().toISOString().slice(0, 10);
    const finalMode = paymentMode && paymentMode.trim() ? paymentMode.trim() : 'Cash';
    const finalStatus = (paymentStatus && paymentStatus.trim().toLowerCase() === 'pending') ? 'pending' : 'paid';

    let billUrl = null;
    let billPublicId = null;

    if (req.file) {
      // If Cloudinary sync was run, req.file.path might already be a URL
      if (req.file.path && (req.file.path.startsWith('http://') || req.file.path.startsWith('https://'))) {
        billUrl = req.file.path;
        billPublicId = req.file.cloudinaryPublicId || null;
      } else {
        billUrl = `/uploads/${req.file.filename}`;
      }
    }

    const createdBy = req.user && req.user.id ? req.user.id : null;
    const cleanVendor = vendorName ? vendorName.trim() : null;
    const cleanRef = referenceNumber ? referenceNumber.trim() : null;
    const billingMonth = String(finalDate).slice(0, 7);

    const query = `
      INSERT INTO expenses (
        title,
        category,
        amount,
        expenseDate,
        billingMonth,
        vendorName,
        paidTo,
        paymentMode,
        referenceNumber,
        invoiceRef,
        paymentStatus,
        billUrl,
        billPublicId,
        notes,
        createdBy
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING 
        id,
        title,
        category,
        amount,
        TO_CHAR(expenseDate, 'YYYY-MM-DD') AS "expenseDate",
        COALESCE(vendorName, paidTo) AS "vendorName",
        paymentMode AS "paymentMode",
        COALESCE(referenceNumber, invoiceRef) AS "referenceNumber",
        COALESCE(paymentStatus, 'paid') AS "paymentStatus",
        billUrl AS "billUrl",
        billPublicId AS "billPublicId",
        notes,
        createdAt AS "createdAt",
        updatedAt AS "updatedAt"
    `;

    const { rows } = await db.query(query, [
      title.trim(),
      finalCategory,
      numAmount,
      finalDate,
      billingMonth,
      cleanVendor,
      cleanVendor,
      finalMode,
      cleanRef,
      cleanRef,
      finalStatus,
      billUrl,
      billPublicId,
      notes ? notes.trim() : null,
      createdBy
    ]);

    return res.status(201).json({
      success: true,
      message: 'Expense recorded successfully.',
      expense: rows[0]
    });
  } catch (err) {
    console.error('addExpense Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record expense: ' + err.message });
  }
}

/**
 * Update an existing expense
 */
async function updateExpense(req, res) {
  try {
    const db = await getDb();
    const { id } = req.params;
    const {
      title,
      category,
      amount,
      expenseDate,
      vendorName,
      paymentMode,
      referenceNumber,
      paymentStatus,
      notes
    } = req.body;

    const { rows: existingRows } = await db.query('SELECT * FROM expenses WHERE id = $1', [id]);
    if (!existingRows[0]) {
      return res.status(404).json({ success: false, message: 'Expense entry not found.' });
    }
    const current = existingRows[0];

    const finalTitle = (title !== undefined && title !== null && title.trim()) ? title.trim() : current.title;
    let finalCategory = current.category;
    if (category && category.trim()) {
      const match = VALID_CATEGORIES.find(c => c.toLowerCase() === category.trim().toLowerCase());
      finalCategory = match || 'Others';
    }

    const currentAmount = current.amount;
    const numAmount = (amount !== undefined && amount !== null && amount !== '') ? parseFloat(amount) : parseFloat(currentAmount);
    if (isNaN(numAmount) || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid positive expense amount is required.' });
    }

    const currentExpenseDate = current.expensedate || current.expenseDate;
    const finalDate = (expenseDate !== undefined && expenseDate !== null && String(expenseDate).trim()) ? String(expenseDate).trim() : currentExpenseDate;

    const currentVendor = current.vendorname || current.vendorName || current.paidto || current.paidTo;
    const finalVendor = vendorName !== undefined ? (vendorName ? vendorName.trim() : null) : currentVendor;

    const currentMode = current.paymentmode || current.paymentMode || 'Cash';
    const finalMode = (paymentMode !== undefined && paymentMode.trim()) ? paymentMode.trim() : currentMode;

    const currentRef = current.referencenumber || current.referenceNumber || current.invoiceref || current.invoiceRef;
    const finalRef = referenceNumber !== undefined ? (referenceNumber ? referenceNumber.trim() : null) : currentRef;

    const currentStatus = current.paymentstatus || current.paymentStatus || 'paid';
    const finalStatus = paymentStatus !== undefined ? (paymentStatus.trim().toLowerCase() === 'pending' ? 'pending' : 'paid') : currentStatus;

    const finalNotes = notes !== undefined ? (notes ? notes.trim() : null) : current.notes;

    let billUrl = current.billurl || current.billUrl;
    let billPublicId = current.billpublicid || current.billPublicId;

    if (req.file) {
      // Delete old file if present
      if (billUrl) {
        await deleteFile(billUrl).catch(e => console.warn('Could not delete old bill file:', e.message));
      }

      if (req.file.path && (req.file.path.startsWith('http://') || req.file.path.startsWith('https://'))) {
        billUrl = req.file.path;
        billPublicId = req.file.cloudinaryPublicId || null;
      } else {
        billUrl = `/uploads/${req.file.filename}`;
        billPublicId = null;
      }
    }

    const finalBillingMonth = String(finalDate).slice(0, 7);

    const query = `
      UPDATE expenses SET
        title = $1,
        category = $2,
        amount = $3,
        expenseDate = $4,
        billingMonth = $5,
        vendorName = $6,
        paidTo = $7,
        paymentMode = $8,
        referenceNumber = $9,
        invoiceRef = $10,
        paymentStatus = $11,
        billUrl = $12,
        billPublicId = $13,
        notes = $14,
        updatedAt = CURRENT_TIMESTAMP
      WHERE id = $15
      RETURNING 
        id,
        title,
        category,
        amount,
        TO_CHAR(expenseDate, 'YYYY-MM-DD') AS "expenseDate",
        COALESCE(vendorName, paidTo) AS "vendorName",
        paymentMode AS "paymentMode",
        COALESCE(referenceNumber, invoiceRef) AS "referenceNumber",
        COALESCE(paymentStatus, 'paid') AS "paymentStatus",
        billUrl AS "billUrl",
        billPublicId AS "billPublicId",
        notes,
        createdAt AS "createdAt",
        updatedAt AS "updatedAt"
    `;

    const { rows } = await db.query(query, [
      finalTitle,
      finalCategory,
      numAmount,
      finalDate,
      finalBillingMonth,
      finalVendor,
      finalVendor,
      finalMode,
      finalRef,
      finalRef,
      finalStatus,
      billUrl,
      billPublicId,
      finalNotes,
      id
    ]);

    return res.status(200).json({
      success: true,
      message: 'Expense updated successfully.',
      expense: rows[0]
    });
  } catch (err) {
    console.error('updateExpense Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update expense: ' + err.message });
  }
}

/**
 * Delete an expense
 */
async function deleteExpense(req, res) {
  try {
    const db = await getDb();
    const { id } = req.params;

    const { rows } = await db.query('SELECT billUrl FROM expenses WHERE id = $1', [id]);
    if (!rows[0]) {
      return res.status(404).json({ success: false, message: 'Expense entry not found.' });
    }

    const billUrl = rows[0].billurl || rows[0].billUrl;
    if (billUrl) {
      await deleteFile(billUrl).catch(e => console.warn('Failed to delete bill attachment:', e.message));
    }

    await db.query('DELETE FROM expenses WHERE id = $1', [id]);

    return res.status(200).json({
      success: true,
      message: 'Expense record deleted successfully.'
    });
  } catch (err) {
    console.error('deleteExpense Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete expense: ' + err.message });
  }
}

/**
 * Export filtered expenses to CSV
 */
async function exportExpensesCsv(req, res) {
  try {
    const db = await getDb();
    const { search, category, paymentMode, paymentStatus, startDate, endDate, month } = req.query;

    const conditions = [];
    const params = [];
    let paramIndex = 1;

    if (search && search.trim()) {
      const searchPattern = `%${search.trim()}%`;
      conditions.push(`(title ILIKE $${paramIndex} OR vendorName ILIKE $${paramIndex} OR referenceNumber ILIKE $${paramIndex})`);
      params.push(searchPattern);
      paramIndex++;
    }

    if (category && category !== 'all' && category.trim()) {
      conditions.push(`category = $${paramIndex}`);
      params.push(category.trim());
      paramIndex++;
    }

    if (paymentMode && paymentMode !== 'all' && paymentMode.trim()) {
      conditions.push(`paymentMode = $${paramIndex}`);
      params.push(paymentMode.trim());
      paramIndex++;
    }

    if (paymentStatus && paymentStatus !== 'all' && paymentStatus.trim()) {
      conditions.push(`paymentStatus = $${paramIndex}`);
      params.push(paymentStatus.trim().toLowerCase());
      paramIndex++;
    }

    if (month && /^\d{4}-\d{2}$/.test(month.trim())) {
      conditions.push(`TO_CHAR(expenseDate, 'YYYY-MM') = $${paramIndex}`);
      params.push(month.trim());
      paramIndex++;
    } else {
      if (startDate && startDate.trim()) {
        conditions.push(`expenseDate >= $${paramIndex}`);
        params.push(startDate.trim());
        paramIndex++;
      }
      if (endDate && endDate.trim()) {
        conditions.push(`expenseDate <= $${paramIndex}`);
        params.push(endDate.trim());
        paramIndex++;
      }
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const query = `
      SELECT 
        id,
        TO_CHAR(expenseDate, 'YYYY-MM-DD') AS "expenseDate",
        title,
        category,
        COALESCE(vendorName, paidTo) AS "vendorName",
        paymentMode AS "paymentMode",
        COALESCE(referenceNumber, invoiceRef) AS "referenceNumber",
        COALESCE(paymentStatus, 'paid') AS "paymentStatus",
        amount,
        billUrl AS "billUrl",
        notes
      FROM expenses
      ${whereClause}
      ORDER BY expenseDate DESC, id DESC
    `;

    const { rows } = await db.query(query, params);

    // CSV Builder with escaping
    const escapeCsv = (str) => {
      if (str === null || str === undefined) return '""';
      const s = String(str).replace(/"/g, '""');
      return `"${s}"`;
    };

    const headers = [
      'Expense ID',
      'Date',
      'Title / Description',
      'Category',
      'Vendor / Payee',
      'Payment Mode',
      'Reference / Invoice #',
      'Payment Status',
      'Amount (INR)',
      'Bill URL',
      'Notes'
    ];

    let csvContent = headers.map(escapeCsv).join(',') + '\r\n';

    for (const r of rows) {
      const rowData = [
        `EXP-${r.id}`,
        r.expenseDate || '',
        r.title || '',
        r.category || '',
        r.vendorName || '',
        r.paymentMode || '',
        r.referenceNumber || '',
        (r.paymentStatus || '').toUpperCase(),
        parseFloat(r.amount || 0).toFixed(2),
        r.billUrl || '',
        r.notes || ''
      ];
      csvContent += rowData.map(escapeCsv).join(',') + '\r\n';
    }

    const fileName = `Akshaya_PG_Expenses_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.status(200).send(csvContent);
  } catch (err) {
    console.error('exportExpensesCsv Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to export CSV: ' + err.message });
  }
}

/**
 * Export Profit and Loss Ledger to CSV
 */
async function exportProfitLossCsv(req, res) {
  try {
    const db = await getDb();

    const escapeCsv = (str) => {
      if (str === null || str === undefined) return '""';
      const s = String(str).replace(/"/g, '""');
      return `"${s}"`;
    };

    const headers = [
      'Month',
      'Month Name',
      'Total Revenue / Income (INR)',
      'Total Operational Expenses (INR)',
      'Net Profit / Loss (INR)',
      'Profit Margin (%)',
      'Financial Status'
    ];

    let csvContent = headers.map(escapeCsv).join(',') + '\r\n';

    // 3 grouped queries
    const expMonthlyRes = await db.query(`
      SELECT 
        TO_CHAR(expenseDate, 'YYYY-MM') AS month,
        COALESCE(SUM(amount), 0) AS total
      FROM expenses
      GROUP BY TO_CHAR(expenseDate, 'YYYY-MM')
    `);
    const expMap = {};
    for (const r of expMonthlyRes.rows) {
      expMap[r.month] = parseFloat(r.total || 0);
    }

    const payHistoryMonthlyRes = await db.query(`
      SELECT 
        TO_CHAR(paymentDate, 'YYYY-MM') AS month,
        COALESCE(SUM(amount), 0) AS total
      FROM paymentHistory
      GROUP BY TO_CHAR(paymentDate, 'YYYY-MM')
    `);
    const incMap = {};
    for (const r of payHistoryMonthlyRes.rows) {
      incMap[r.month] = parseFloat(r.total || 0);
    }

    const paymentsMonthlyRes = await db.query(`
      SELECT 
        billingMonth AS month,
        COALESCE(SUM(amountPaid), 0) AS total
      FROM payments
      WHERE amountPaid > 0
      GROUP BY billingMonth
    `);
    for (const r of paymentsMonthlyRes.rows) {
      if (!incMap[r.month] || incMap[r.month] === 0) {
        incMap[r.month] = parseFloat(r.total || 0);
      }
    }

    const dateCursor = new Date();
    for (let i = 11; i >= 0; i--) {
      const d = new Date(dateCursor.getFullYear(), dateCursor.getMonth() - i, 1);
      const mStr = d.toISOString().slice(0, 7);
      const mLabel = d.toLocaleString('en-US', { month: 'long', year: 'numeric' });

      const inc = incMap[mStr] || 0;
      const exp = expMap[mStr] || 0;
      const net = inc - exp;
      const margin = inc > 0 ? ((net / inc) * 100).toFixed(1) : '0.0';
      const status = net >= 0 ? 'PROFIT' : 'LOSS';

      const rowData = [
        mStr,
        mLabel,
        inc.toFixed(2),
        exp.toFixed(2),
        net.toFixed(2),
        margin + '%',
        status
      ];
      csvContent += rowData.map(escapeCsv).join(',') + '\r\n';
    }

    const fileName = `Akshaya_PG_Profit_Loss_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return res.status(200).send(csvContent);
  } catch (err) {
    console.error('exportProfitLossCsv Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to export P&L CSV: ' + err.message });
  }
}

module.exports = {
  VALID_CATEGORIES,
  getExpenses,
  getAccountingSummary,
  addExpense,
  updateExpense,
  deleteExpense,
  exportExpensesCsv,
  exportProfitLossCsv
};
