/**
 * middleware/auth.js
 * JWT authentication + role guard
 */

const jwt  = require('jsonwebtoken');
const { queryOne } = require('../db/db');

const SECRET = process.env.JWT_SECRET;
if (!SECRET) {
  throw new Error('JWT_SECRET es obligatorio. Configuralo en backend/.env antes de iniciar el servidor.');
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token  = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token requerido' });

  try {
    const payload = jwt.verify(token, SECRET);
    req.user = payload; // { id, username, rol, nombre }
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Token inválido o expirado' });
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.rol !== 'admin') {
    return res.status(403).json({ error: 'Se requiere rol admin' });
  }
  next();
}

function requireAny(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user?.rol)) {
      return res.status(403).json({ error: `Se requiere rol: ${roles.join(' o ')}` });
    }
    next();
  };
}

module.exports = { authMiddleware, requireAdmin, requireAny, SECRET };
