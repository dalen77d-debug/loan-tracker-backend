const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { pool } = require('../config/database');

async function updateAdminEmail() {
  const email = 'menghongkhon180@gmail.com';

  
  try {
    const passwordHash = await bcrypt.hash('admin123', 10);
    const result = await pool.query(
      `INSERT INTO users (id, username, email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (username) DO UPDATE
       SET email = EXCLUDED.email,
           password_hash = EXCLUDED.password_hash,
           is_active = TRUE,
           updated_at = NOW()
       RETURNING username, email`,
      [uuidv4(), 'admin', email, passwordHash, 'Admin User', 'admin']
    );

    console.log(`Configured admin Gmail: ${result.rows[0].email}`);
  } finally {
    await pool.end();
  }
}

updateAdminEmail().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
