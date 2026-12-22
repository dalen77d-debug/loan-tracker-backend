const express = require('express');
const router = express.Router();
const coController = require('../controllers/coController');
const { authenticate, authorize } = require('../middleware/auth');
const { query } = require('../config/database');


router.use(authenticate);

router.get('/', coController.listCOs);
router.post('/', coController.createCO);
router.put('/:id', coController.updateCO);

router.get('/pending-loans', coController.getPendingLoans);
router.post('/loans/:id/decision', coController.decideLoan);

router.get('/capital-requests', coController.listCapitalRequests);
router.post('/capital-requests', authorize('co', 'staff', 'credit_officer'), coController.createCapitalRequest);
router.post('/capital-requests/:id/decision', authorize('owner', 'admin'), coController.decideCapitalRequest);

router.get('/handovers', coController.listHandovers);
router.post('/handovers', coController.createHandover);
router.post('/handovers/:id/verify', coController.verifyHandover);


// GET /api/cos/:id/clients - Owner views all borrowers and loans managed by a specific CO
router.get('/:id/clients', async (req, res) => {
  try {
    if (!['owner', 'admin'].includes((req.user || {}).role)) {
      return res.status(403).json({ message: 'Owner access required' });
    }
    const coId = req.params.id;
    const coRes = await query('SELECT id, full_name, email, phone_number, capital_limit_usd, capital_limit_khr FROM users WHERE id = $1', [coId]);
    if (!coRes.rows.length) return res.status(404).json({ message: 'CO not found' });

    const borrowersRes = await query(`
      SELECT b.id, b.full_name, b.phone_number, b.address, b.created_at,
        COUNT(l.id) AS total_loans,
        COUNT(l.id) FILTER (WHERE l.status IN ('active', 'overdue')) AS active_loans,
        COALESCE(SUM(COALESCE(l.principal_amount, l.amount)) FILTER (WHERE COALESCE(l.currency, 'USD') = 'USD' AND l.status != 'cancelled'), 0) AS total_usd,
        COALESCE(SUM(COALESCE(l.principal_amount, l.amount)) FILTER (WHERE COALESCE(l.currency, 'USD') = 'KHR' AND l.status != 'cancelled'), 0) AS total_khr
      FROM borrowers b
      LEFT JOIN loans l ON l.borrower_id = b.id
      WHERE COALESCE(b.co_id, b.created_by)::text = $1::text
      GROUP BY b.id
      ORDER BY b.created_at DESC
    `, [coId]);

    res.json({
      success: true,
      co: coRes.rows[0],
      borrower_count: borrowersRes.rows.length,
      borrowers: borrowersRes.rows
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;

