const express = require('express');
const router = express.Router();
const borrowerController = require('../controllers/borrowerController');
const { authenticate, authorize } = require('../middleware/auth');
const { borrowerValidation } = require('../middleware/validation');


// All borrower routes require authentication
router.use(authenticate);

router.get('/', borrowerController.getAllBorrowers);
router.get('/:id', borrowerController.getBorrowerById);
router.post('/', authorize('accountant', 'co', 'staff', 'credit_officer'), borrowerValidation, borrowerController.createBorrower);
router.put('/:id', authorize('accountant', 'co', 'staff', 'credit_officer'), borrowerValidation, borrowerController.updateBorrower);
router.delete('/:id', authorize('accountant', 'co', 'staff', 'credit_officer'), borrowerController.deleteBorrower);

module.exports = router;