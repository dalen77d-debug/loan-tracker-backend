const express = require('express');
const router = express.Router();
const paymentController = require('../controllers/paymentController');
const { authenticate, authorize } = require('../middleware/auth');
const { paymentValidation } = require('../middleware/validation');

// All payment routes require authentication
router.use(authenticate);


router.get('/', paymentController.getAllPayments);
router.get('/:id', paymentController.getPaymentById);
router.post('/', authorize('co', 'staff', 'credit_officer'), paymentValidation, paymentController.createPayment);
router.put('/:id', authorize('co', 'staff', 'credit_officer'), paymentValidation, paymentController.updatePayment);
router.patch('/:id/verify', authorize('accountant'), paymentController.verifyPayment);
router.patch('/:id/approve', authorize('co', 'staff', 'credit_officer'), paymentController.approvePayment);
router.patch('/:id/reject', authorize('accountant', 'co', 'staff', 'credit_officer'), paymentController.rejectPayment);
router.post('/:id/reverse', authorize('accountant'), paymentController.reversePayment);
router.delete('/:id', authorize('accountant'), paymentController.deletePayment);

module.exports = router;