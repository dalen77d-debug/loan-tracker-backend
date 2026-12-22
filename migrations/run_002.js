const fs = require('fs');
const path = require('path');
const { pool } = require('../config/database');
(async () => {
  try {
    const sql = fs.readFileSync(path.join(__dirname, '002_owner_co_system.sql'), 'utf8');
    await pool.query(sql);
    console.log('Migration 002_owner_co_system.sql applied successfully!');
    process.exit(0);
  } catch (err) {
    console.error('Migration error:', err.message);
    process.exit(1);
  }
})();

