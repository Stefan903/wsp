/**
 * db/pool.js — PostgreSQL connection
 * Reads DB config from environment or defaults.
 * Host can be overridden via DB_HOST env var (your IP changes).
 */

const { Pool } = require('pg');

const requiredEnv = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASS'];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);
if (missingEnv.length) {
  throw new Error(`Faltan variables de base de datos en backend/.env: ${missingEnv.join(', ')}`);
}

const pool = new Pool({
  host:     process.env.DB_HOST,
  port:     parseInt(process.env.DB_PORT, 10),
  database: process.env.DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASS,
  max:      20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT_MS || '15000', 10),
  ssl: false,
});

pool.on('error', (err) => {
  console.error('PostgreSQL pool error:', err.message);
});

/**
 * Run a query. Usage:
 *   const rows = await query('SELECT * FROM wavesend.usuarios WHERE id=$1', [id]);
 */
function isTransientDbError(err) {
  const msg = err?.message || '';
  return msg.includes('Connection terminated') || msg.includes('timeout') || msg.includes('ECONNRESET');
}

async function query(sql, params = [], attempt = 0) {
  let client;
  try {
    client = await pool.connect();
    const res = await client.query(sql, params);
    return res.rows;
  } catch (e) {
    if (attempt < 2 && isTransientDbError(e)) {
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      return query(sql, params, attempt + 1);
    }
    throw e;
  } finally {
    if (client) client.release();
  }
}

/** Single row convenience */
async function queryOne(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

/** Run inside a transaction */
async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, queryOne, transaction };
