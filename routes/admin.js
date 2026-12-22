const express = require('express');
const router = express.Router();
const { authenticate, authorize } = require('../middleware/auth');
const accountantController = require('../controllers/accountantController');


router.use(authenticate);
router.use(authorize('admin', 'owner'));

router.get('/capital-requests', accountantController.getAdminCapitalRequests);
router.post('/capital-requests/:id/approve', accountantController.approveAdminCapitalRequest);
router.post('/capital-requests/:id/reject', accountantController.rejectAdminCapitalRequest);

module.exports = router;
