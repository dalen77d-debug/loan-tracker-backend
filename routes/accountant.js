const express = require('express');
const router = express.Router();
const { authenticate, authorize } = require('../middleware/auth');
const accountantController = require('../controllers/accountantController');


router.use(authenticate);
router.use(authorize('accountant'));

router.get('/profile', accountantController.getAccountantProfile);
router.put('/profile', accountantController.updateAccountantSelfProfile);
router.get('/dashboard', accountantController.getAccountantDashboard);
router.get('/branches', accountantController.getAccountantBranches);
router.get('/cos', accountantController.getAccountantCos);
router.get('/loan-requests', accountantController.getAccountantLoanRequests);
router.post('/loan-requests/:id/approve', accountantController.approveAccountantLoanRequest);
router.post('/loan-requests/:id/reject', accountantController.rejectAccountantLoanRequest);
router.get('/capital-requests', accountantController.getAccountantCapitalRequests);
router.post('/capital-requests', accountantController.createAccountantCapitalRequest);
router.get('/payments', accountantController.getAccountantPayments);
router.post('/payments/:id/approve', accountantController.approveAccountantPayment);
router.post('/payments/:id/reject', accountantController.rejectAccountantPayment);
router.get('/loans', accountantController.getAccountantLoans);
router.get('/reports/daily', accountantController.getDailyReport);
router.get('/reports/monthly', accountantController.getMonthlyReport);

module.exports = router;
