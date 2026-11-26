const express = require('express');
const router = express.Router();
const multer = require('multer');
const { upload, syncReqFilesToCloudinary } = require('../services/uploadService');
const expenseController = require('../controllers/expenseController');
const { verifyToken, requireRole } = require('../middleware/authMiddleware');

// Route Guards: admin or manager required for all expense operations
router.use(verifyToken);
router.use(requireRole(['admin', 'manager']));

// Middleware to handle single bill upload with Multer and sync to Cloudinary
const handleBillUpload = (req, res, next) => {
  upload.single('bill')(req, res, async (err) => {
    if (err) {
      console.error('Expense bill upload error:', err);
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ success: false, message: 'Expense receipt exceeds 5MB limit. Please upload a smaller file.' });
        }
        return res.status(400).json({ success: false, message: `Upload error: ${err.message}` });
      }
      return res.status(400).json({ success: false, message: err.message || 'Error processing uploaded bill.' });
    }

    try {
      await syncReqFilesToCloudinary(req);
    } catch (syncErr) {
      console.warn('Cloudinary sync ignored for expense bill, falling back to local file:', syncErr);
    }

    next();
  });
};

// Routes
router.get('/', expenseController.getExpenses);
router.get('/summary', expenseController.getAccountingSummary);
router.get('/export', expenseController.exportExpensesCsv);
router.get('/profit-loss-export', expenseController.exportProfitLossCsv);

router.post('/', handleBillUpload, expenseController.addExpense);
router.put('/:id', handleBillUpload, expenseController.updateExpense);
router.delete('/:id', expenseController.deleteExpense);

module.exports = router;
