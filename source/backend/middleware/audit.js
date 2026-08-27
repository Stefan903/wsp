/**
 * middleware/audit.js
 * Audit logging helper
 */
const { query } = require('../db/db');

async function auditLog(usuarioId, username, accion, detalle = '', ip = '') {
  try {
    await query(
      `INSERT INTO wavesend.audit_log (usuario_id, username, accion, detalle, ip)
       VALUES ($1, $2, $3, $4, $5)`,
      [usuarioId || null, username || 'system', accion, detalle, ip]
    );
  } catch (e) {
    console.error('Audit log error:', e.message);
  }
}

module.exports = { auditLog };
