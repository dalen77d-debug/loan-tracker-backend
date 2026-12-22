const { v4: uuidv4 } = require('uuid');
const { query, getClient } = require('../config/database');
const { logAudit } = require('../utils/audit');

const isOwner = (user) => ['owner', 'admin'].includes((user || {}).role);
const isAccountant = (user) => String((user || {}).role || '').toLowerCase() === 'accountant';
const isBranchStaff = (user) => ['accountant', 'co', 'staff', 'credit_officer'].includes(String((user || {}).role || '').toLowerCase());


async function validateCoAssignment(coId) {
  if (!coId) return true;
  const result = await query(
    "SELECT id FROM users WHERE id = $1 AND role IN ('co', 'staff') AND is_active = true",
    [coId]
  );
  return result.rows.length > 0;
}

exports.getAllBorrowers = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const offset = (page - 1) * limit;
    const search = req.query.search || '';
    const sortBy = req.query.sortBy || 'created_at';
    const sortOrder = req.query.sortOrder === 'asc' ? 'ASC' : 'DESC';

    let whereClause = 'WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (isAccountant(req.user)) {
      whereClause += ` AND b.branch_id = $${paramIndex}::uuid`;
      params.push(req.user.branch_id);
      paramIndex++;
    } else if (!isOwner(req.user)) {
      whereClause += ` AND COALESCE(b.co_id, b.created_by) = $${paramIndex}`;
      params.push(req.user.id);
      paramIndex++;
    }

    if (search) {
      whereClause += ` AND (b.full_name ILIKE $${paramIndex} OR b.phone_number ILIKE $${paramIndex} OR b.email ILIKE $${paramIndex})`;
      params.push(`%${search}%`);
      paramIndex++;
    }

    const allowedSortFields = ['full_name', 'phone_number', 'created_at'];
    const safeSortBy = allowedSortFields.includes(sortBy) ? sortBy : 'created_at';

    const countResult = await query(`SELECT COUNT(*) FROM borrowers b ${whereClause}`, params);
    const total = parseInt(countResult.rows[0].count);

    const dataQuery = `
      SELECT
        b.*,
        u.full_name as created_by_name,
        co.full_name as co_name
      FROM borrowers b
      LEFT JOIN users u ON b.created_by = u.id
      LEFT JOIN users co ON COALESCE(b.co_id, b.created_by) = co.id
      ${whereClause}
      ORDER BY b.${safeSortBy} ${sortOrder}
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;
    params.push(limit, offset);

    const result = await query(dataQuery, params);
    res.json({
      success: true,
      data: result.rows,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
    });
  } catch (error) { next(error); }
};

exports.getBorrowerById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const borrowerResult = await query(
      `SELECT b.*, u.full_name as created_by_name
       FROM borrowers b
       LEFT JOIN users u ON b.created_by = u.id
       WHERE b.id = $1`,
      [id]
    );

    if (borrowerResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Borrower not found', code: 'BORROWER_NOT_FOUND' });
    }

    const borrower = borrowerResult.rows[0];
    if (isAccountant(req.user) && borrower.branch_id !== req.user.branch_id) {
      return res.status(403).json({ success: false, message: 'Access denied to another branch borrower', code: 'FORBIDDEN' });
    }
    if (!isOwner(req.user) && !isAccountant(req.user) && (borrower.co_id || borrower.created_by) !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Access denied to another CO borrower', code: 'FORBIDDEN' });
    }

    const loansResult = await query(
      `SELECT l.*, c.code as currency_code, c.symbol as currency_symbol,
        COALESCE(SUM(p.amount) FILTER (
          WHERE COALESCE(p.is_reversed, false) = false
            AND COALESCE(p.status, 'approved') IN ('approved', 'confirmed', 'VERIFIED')
        ), 0) as total_paid
       FROM loans l
       JOIN currencies c ON l.currency_id = c.id
       LEFT JOIN payments p ON l.id = p.loan_id
       WHERE l.borrower_id = $1 ${isOwner(req.user) ? '' : isAccountant(req.user) ? 'AND l.branch_id = $2::uuid' : 'AND COALESCE(l.co_id, l.created_by) = $2'}
       GROUP BY l.id, c.code, c.symbol
       ORDER BY l.created_at DESC`,
      isOwner(req.user) ? [id] : [id, isAccountant(req.user) ? req.user.branch_id : req.user.id]
    );

    const statsResult = await query(
      `SELECT
        COUNT(*) as total_loans,
        COUNT(*) FILTER (WHERE status = 'active') as active_loans,
        COUNT(*) FILTER (WHERE status = 'paid') as paid_loans,
        COUNT(*) FILTER (WHERE status = 'overdue') as overdue_loans
       FROM loans WHERE borrower_id = $1 ${isOwner(req.user) ? '' : isAccountant(req.user) ? 'AND branch_id = $2::uuid' : 'AND COALESCE(co_id, created_by) = $2'}`,
      isOwner(req.user) ? [id] : [id, isAccountant(req.user) ? req.user.branch_id : req.user.id]
    );

    borrower.loans = loansResult.rows;
    borrower.statistics = statsResult.rows[0];
    res.json({ success: true, data: borrower });
  } catch (error) { next(error); }
};

exports.createBorrower = async (req, res, next) => {
  try {
    const { full_name, phone_number, email, address, national_id, notes, co_id } = req.body;

    const assignedCoId = isOwner(req.user) && co_id ? co_id : req.user.id;
    if (isOwner(req.user) && co_id && !(await validateCoAssignment(co_id))) {
      return res.status(400).json({ success: false, message: 'Selected CO is not active or does not exist', code: 'INVALID_CO' });
    }

    const duplicateParams = [phone_number];
    const duplicateScope = isAccountant(req.user)
      ? ' AND branch_id = $2::uuid'
      : isOwner(req.user) ? '' : ' AND COALESCE(co_id, created_by) = $2';
    if (!isOwner(req.user)) duplicateParams.push(isAccountant(req.user) ? req.user.branch_id : req.user.id);
    const duplicateCheck = await query(`SELECT id FROM borrowers WHERE phone_number = $1${duplicateScope}`, duplicateParams);
    if (duplicateCheck.rows.length > 0) {
      return res.status(400).json({ success: false, message: 'លេខទូរស័ព្ទនេះមានរួចហើយក្នុងបញ្ជីអតិថិជនរបស់អ្នក!', code: 'DUPLICATE_PHONE' });
    }

    if (national_id) {
      const nationalIdParams = [national_id];
      if (!isOwner(req.user)) nationalIdParams.push(isAccountant(req.user) ? req.user.branch_id : req.user.id);
      const nationalIdCheck = await query(
        `SELECT id FROM borrowers WHERE national_id = $1${isOwner(req.user) ? '' : isAccountant(req.user) ? ' AND branch_id = $2::uuid' : ' AND COALESCE(co_id, created_by) = $2'}`,
        nationalIdParams
      );
      if (nationalIdCheck.rows.length > 0) {
        return res.status(400).json({ success: false, message: 'លេខអត្តសញ្ញាណប័ណ្ណនេះមានរួចហើយក្នុងបញ្ជីអតិថិជនរបស់អ្នក!', code: 'DUPLICATE_NATIONAL_ID' });
      }
    }

    const id = uuidv4();
    const result = await query(
      `INSERT INTO borrowers (id, full_name, phone_number, email, address, national_id, notes, created_by, co_id, branch_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [id, full_name, phone_number, email || null, address || null, national_id || null, notes || null, req.user.id, assignedCoId,
       isBranchStaff(req.user) ? req.user.branch_id : null]
    );

    await logAudit(req.user.id, 'CREATE', 'borrower', id, null, result.rows[0], req.ip, req.headers['user-agent']);
    res.status(201).json({ success: true, message: 'Borrower created successfully', data: result.rows[0] });
  } catch (error) { next(error); }
};

exports.updateBorrower = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { full_name, phone_number, email, address, national_id, notes, co_id } = req.body;

    const currentResult = await query('SELECT * FROM borrowers WHERE id = $1', [id]);
    if (currentResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Borrower not found', code: 'BORROWER_NOT_FOUND' });
    }
    const currentBorrower = currentResult.rows[0];

    if (isAccountant(req.user) && currentBorrower.branch_id !== req.user.branch_id) {
      return res.status(403).json({ success: false, message: 'Access denied to another branch borrower' });
    }
    if (!isOwner(req.user) && !isAccountant(req.user) && (currentBorrower.co_id || currentBorrower.created_by) !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Access denied to another CO borrower' });
    }

    if (phone_number && phone_number !== currentBorrower.phone_number) {
      const duplicateParams = [phone_number, id];
      if (!isOwner(req.user)) duplicateParams.push(isAccountant(req.user) ? req.user.branch_id : req.user.id);
      const duplicateCheck = await query(
        `SELECT id FROM borrowers WHERE phone_number = $1 AND id != $2${isOwner(req.user) ? '' : isAccountant(req.user) ? ' AND branch_id = $3::uuid' : ' AND COALESCE(co_id, created_by) = $3'}`,
        duplicateParams
      );
      if (duplicateCheck.rows.length > 0) {
        return res.status(400).json({ success: false, message: 'លេខទូរស័ព្ទនេះមានរួចហើយក្នុងបញ្ជីអតិថិជនរបស់អ្នក!', code: 'DUPLICATE_PHONE' });
      }
    }

    if (national_id && national_id !== currentBorrower.national_id) {
      const nationalIdParams = [national_id, id];
      if (!isOwner(req.user)) nationalIdParams.push(isAccountant(req.user) ? req.user.branch_id : req.user.id);
      const nationalIdCheck = await query(
        `SELECT id FROM borrowers WHERE national_id = $1 AND id != $2${isOwner(req.user) ? '' : isAccountant(req.user) ? ' AND branch_id = $3::uuid' : ' AND COALESCE(co_id, created_by) = $3'}`,
        nationalIdParams
      );
      if (nationalIdCheck.rows.length > 0) {
        return res.status(400).json({ success: false, message: 'លេខអត្តសញ្ញាណប័ណ្ណនេះមានរួចហើយក្នុងបញ្ជីអតិថិជនរបស់អ្នក!', code: 'DUPLICATE_NATIONAL_ID' });
      }
    }

    let assignedCoId = null;
    if (isOwner(req.user) && co_id !== undefined) {
      assignedCoId = co_id || req.user.id;
      if (co_id && !(await validateCoAssignment(co_id))) {
        return res.status(400).json({ success: false, message: 'Selected CO is not active or does not exist', code: 'INVALID_CO' });
      }
    }

    const client = await getClient();
    let result;
    try {
      await client.query('BEGIN');
      result = await client.query(
        `UPDATE borrowers SET
          full_name = COALESCE($1, full_name),
          phone_number = COALESCE($2, phone_number),
          email = $3,
          address = $4,
          national_id = $5,
          notes = $6,
          co_id = COALESCE($7, co_id),
          updated_at = NOW()
         WHERE id = $8
         RETURNING *`,
        [full_name, phone_number, email || null, address || null, national_id || null, notes || null, assignedCoId, id]
      );
      if (assignedCoId) {
        await client.query(
          'UPDATE loans SET co_id = $1, updated_at = NOW() WHERE borrower_id = $2',
          [assignedCoId, id]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    await logAudit(req.user.id, 'UPDATE', 'borrower', id, currentBorrower, result.rows[0], req.ip, req.headers['user-agent']);
    res.json({ success: true, message: 'Borrower updated successfully', data: result.rows[0] });
  } catch (error) { next(error); }
};

exports.deleteBorrower = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (isOwner(req.user)) {
      return res.status(403).json({ success: false, message: 'Admin/Owner cannot delete borrowers directly', code: 'FORBIDDEN' });
    }
    const borrowerResult = await query('SELECT * FROM borrowers WHERE id = $1', [id]);
    if (borrowerResult.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Borrower not found', code: 'BORROWER_NOT_FOUND' });
    }
    const borrower = borrowerResult.rows[0];
    if (isAccountant(req.user) && borrower.branch_id !== req.user.branch_id) {
      return res.status(403).json({ success: false, message: 'Access denied to another branch borrower', code: 'FORBIDDEN' });
    }
    if (!isAccountant(req.user) && (borrower.co_id || borrower.created_by) !== req.user.id) {
      return res.status(403).json({ success: false, message: 'Access denied to another CO borrower', code: 'FORBIDDEN' });
    }
    const loansCheck = await query(`SELECT COUNT(*) as count FROM loans WHERE borrower_id = $1 AND status IN ('active', 'overdue', 'pending')`, [id]);
    if (parseInt(loansCheck.rows[0].count) > 0) {
      return res.status(400).json({ success: false, message: 'Cannot delete borrower with active, pending, or overdue loans', code: 'HAS_ACTIVE_LOANS' });
    }
    await query('DELETE FROM borrowers WHERE id = $1', [id]);
    await logAudit(req.user.id, 'DELETE', 'borrower', id, borrowerResult.rows[0], null, req.ip, req.headers['user-agent']);
    res.json({ success: true, message: 'Borrower deleted successfully' });
  } catch (error) { next(error); }
};

