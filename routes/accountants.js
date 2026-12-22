const express = require('express');
const router = express.Router();
const { authenticate, authorize } = require('../middleware/auth');
const accountantController = require('../controllers/accountantController');


router.use(authenticate);
router.use(authorize('admin', 'owner'));

router.get('/', accountantController.listAccountants);
router.get('/branches', accountantController.listBranches);
router.post('/', accountantController.createAccountant);
router.put('/:id', accountantController.updateAccountant);
router.post('/:id/reset-password', accountantController.resetAccountantPassword);
router.post('/:id/status', accountantController.setAccountantStatus);

module.exports = router;
