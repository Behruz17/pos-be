const mysql = require('mysql2');
require('dotenv').config();

// Quantity columns are DECIMAL since migration 010 (fractional pieces, e.g. 0.5).
// mysql2 returns DECIMAL as strings, which would break arithmetic like `old + added`
// and change the API shape, so these columns are returned as numbers (as they were when INT).
// Aggregates (SUM(...)) have no table and keep the default string behaviour.
const QUANTITY_COLUMNS = new Set([
  'total_pieces',
  'current_total_pieces',
  'old_total_pieces',
  'new_total_pieces',
  'quantity',
]);

const typeCast = (field, next) => {
  if ((field.type === 'NEWDECIMAL' || field.type === 'DECIMAL') && field.table && QUANTITY_COLUMNS.has(field.name)) {
    const value = field.string();
    return value === null ? null : Number(value);
  }
  return next();
};

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  // Beget MySQL closes a connection after 30 s without queries (wait_timeout = 30).
  // The pool's default keeps idle connections for 60 s, so the first query after a pause
  // could get an already closed connection (ER_CLIENT_INTERACTION_TIMEOUT → HTTP 500).
  // Close idle connections after 20 s, before the server does.
  maxIdle: 0,
  idleTimeout: 20000,
  enableKeepAlive: true,
  typeCast
});

module.exports = pool.promise();
