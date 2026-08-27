/**
 * backend/license.js
 * Google Drive License Verification Module
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

const isPkg = typeof process.pkg !== 'undefined';
const configFolder = isPkg ? path.dirname(process.execPath) : __dirname;
const configPath = path.join(configFolder, 'config.json');

// Estado global de la licencia
let status = {
  active: false,
  token: null,
  usersDocId: null,
  message: 'No se ha ingresado un token de licencia.',
  lastChecked: null,
  offlineGraceUntil: null
};

// Cargar token local al iniciar
function loadLocalToken() {
  try {
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      status.token = data.token || null;
      status.usersDocId = data.usersDocId || null;
      status.lastChecked = data.lastChecked || null;
      status.offlineGraceUntil = data.offlineGraceUntil ? new Date(data.offlineGraceUntil) : null;
      if (status.token) {
        status.message = 'Validando licencia local...';
      }
    }
  } catch (err) {
    console.error('⚠️ Error al cargar config.json:', err.message);
  }
}

// Guardar configuración localmente
function saveLocalConfig() {
  try {
    fs.writeFileSync(configPath, JSON.stringify({
      token: status.token,
      usersDocId: status.usersDocId || null,
      lastChecked: status.lastChecked,
      offlineGraceUntil: status.offlineGraceUntil ? status.offlineGraceUntil.toISOString() : null
    }, null, 2), 'utf8');
  } catch (err) {
    console.error('⚠️ Error al guardar config.json:', err.message);
  }
}

// Obtener el estado actual
function getLicenseStatus() {
  // Si estamos en período de gracia offline, la licencia temporalmente se considera activa
  if (!status.active && status.token && status.offlineGraceUntil && new Date() < status.offlineGraceUntil) {
    return {
      active: true,
      token: status.token,
      message: 'Modo offline. Licencia temporalmente activa (período de gracia).',
      offlineGraceActive: true,
      offlineGraceUntil: status.offlineGraceUntil
    };
  }
  return {
    active: status.active,
    token: status.token,
    message: status.message,
    lastChecked: status.lastChecked
  };
}

// Hacer petición HTTPS a Google Docs para traer el texto plano
function fetchGoogleDocText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        // Seguir redirección para códigos 3xx
        return fetchGoogleDocText(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`Código de estado HTTP: ${res.statusCode}`));
      }
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => { resolve(body); });
    }).on('error', (err) => {
      reject(err);
    });
  });
}

// Verificar licencia contra Google Drive
async function checkLicenseOnline() {
  if (!status.token) {
    status.active = false;
    status.message = 'No se ha ingresado un token de licencia.';
    return false;
  }

  const docUrl = 'https://docs.google.com/document/d/1vQfnPZ2ErKIgpXhjLQgpAX-H1Cdqc6ATT7EC0u_nANk/export?format=txt';
  
  try {
    console.log(`[Licencia] Validando token '${status.token}' en Google Drive...`);
    const docContent = await fetchGoogleDocText(docUrl);
    
    // Limpiar el BOM de UTF-8 (\uFEFF)
    const cleanContent = docContent.replace(/^\uFEFF/, '');
    
    // Parsear el texto (separar por líneas y limpiar espacios)
    const activeTokens = cleanContent
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0);
    
    const isValid = activeTokens.includes(status.token);
    
    if (isValid) {
      status.active = true;
      status.message = 'Licencia activa y validada correctamente.';
      status.lastChecked = new Date().toISOString();
      // Reiniciar período de gracia offline (24 horas a partir de ahora si vuelve a desconectarse)
      status.offlineGraceUntil = new Date(Date.now() + 24 * 60 * 60 * 1000); 
      saveLocalConfig();
      console.log('✔ Licencia VALIDADA en Google Drive.');
      // Sincronizar usuarios desde Google Drive en segundo plano
      syncUsersFromDrive().catch(err => console.error('[Usuarios] Error en sync:', err.message));
      return true;
    } else {
      status.active = false;
      status.message = 'Token de licencia inválido o suspendido por el administrador.';
      status.lastChecked = new Date().toISOString();
      status.offlineGraceUntil = null; // Quitar período de gracia si la validación en línea dio falso explícito
      saveLocalConfig();
      console.warn('❌ Licencia INVALIDADA (Token no encontrado en Google Drive).');
      return false;
    }
  } catch (err) {
    console.error('⚠️ Error de conexión al validar licencia online:', err.message);
    
    // Si falla la red, revisar período de gracia offline
    if (status.token && status.offlineGraceUntil) {
      const now = new Date();
      if (now < status.offlineGraceUntil) {
        console.log(`[Licencia] Usando período de gracia offline. Válido hasta: ${status.offlineGraceUntil}`);
        return true;
      }
    }
    
    status.active = false;
    status.message = 'Error de conexión a internet y período de gracia expirado.';
    return false;
  }
}

// Guardar nuevo token (Activación)
async function saveToken(token) {
  status.token = token ? token.trim() : null;
  status.active = false;
  status.offlineGraceUntil = null;
  status.lastChecked = null;
  saveLocalConfig();
  return await checkLicenseOnline();
}

// Middleware de Express para bloquear accesos
function licenseMiddleware(req, res, next) {
  // Permitir accesos a las APIs de validación y de archivos públicos/estáticos de login
  const allowedPaths = [
    '/license/status',
    '/license/activate'
  ];
  
  if (allowedPaths.includes(req.path)) {
    return next();
  }

  const currentStatus = getLicenseStatus();
  
  if (!currentStatus.active) {
    return res.status(403).json({
      error: 'license_inactive',
      message: currentStatus.message
    });
  }
  
  next();
}

const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const DEFAULT_USERS_DOC_ID = '13GnwrmNG9U9aDUMPlNKE10xEKlme9VK4-9fdqbJApUQ';

// Sincronizar usuarios desde Google Drive si está configurado en config.json
async function syncUsersFromDrive() {
  const usersDocId = status.usersDocId || DEFAULT_USERS_DOC_ID;
  if (!usersDocId) {
    console.log('[Usuarios] No se ha configurado un usersDocId en config.json. Sincronización omitida.');
    return;
  }

  const docUrl = `https://docs.google.com/document/d/${usersDocId}/export?format=txt`;
  
  try {
    console.log(`[Usuarios] Sincronizando usuarios desde Google Drive (Doc: ${usersDocId})...`);
    const docContent = await fetchGoogleDocText(docUrl);
    const cleanContent = docContent.replace(/^\uFEFF/, '');
    
    // Parsear líneas en formato usuario:contraseña:nombre:rol
    const driveUsers = [];
    const lines = cleanContent.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
    
    for (const line of lines) {
      // Soportar usuario:contraseña:nombre:rol o usuario:contraseña
      const parts = line.split(':');
      if (parts.length >= 2) {
        const username = parts[0].trim().toLowerCase();
        const password = parts[1].trim();
        const nombre = parts[2] ? parts[2].trim() : parts[0].trim();
        const rol = parts[3] ? parts[3].trim().toLowerCase() : 'admin';
        driveUsers.push({ username, password, nombre, rol });
      }
    }

    if (driveUsers.length === 0) {
      console.log('[Usuarios] El documento de Drive no contiene usuarios válidos. No se aplicaron cambios.');
      return;
    }

    // Importar dinámicamente db para evitar inicialización antes de tiempo
    const db = require('./db/db');

    // Desactivar usuarios locales que no están en el Drive
    const localUsers = await db.query('SELECT username, id FROM usuarios');
    const driveUsernames = driveUsers.map(u => u.username);
    
    for (const local of localUsers) {
      if (!driveUsernames.includes(local.username)) {
        await db.run('UPDATE usuarios SET activo = 0 WHERE id = ?', [local.id]);
      }
    }

    // Insertar o actualizar usuarios
    for (const u of driveUsers) {
      const existing = await db.queryOne('SELECT * FROM usuarios WHERE username = ?', [u.username]);
      
      if (!existing) {
        // Crear nuevo
        const userId = uuidv4();
        const salt = bcrypt.genSaltSync(12);
        const hash = bcrypt.hashSync(u.password, salt);
        await db.run(
          'INSERT INTO usuarios (id, username, email, password, nombre, rol, activo) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [userId, u.username, `${u.username}@walelink.local`, hash, u.nombre, u.rol, 1]
        );
      } else {
        // Verificar si la contraseña cambió comparando el hash
        let hash = existing.password;
        const passwordMatches = bcrypt.compareSync(u.password, existing.password);
        if (!passwordMatches) {
          const salt = bcrypt.genSaltSync(12);
          hash = bcrypt.hashSync(u.password, salt);
        }

        // Actualizar datos
        await db.run(
          'UPDATE usuarios SET password = ?, nombre = ?, rol = ?, activo = 1 WHERE id = ?',
          [hash, u.nombre, u.rol, existing.id]
        );
      }
    }
    console.log('[Usuarios] Sincronización completada.');
  } catch (err) {
    console.error('[Usuarios] Error al sincronizar:', err.message);
  }
}

// Cargar token local inmediatamente al cargar el archivo
loadLocalToken();

module.exports = {
  getLicenseStatus,
  checkLicenseOnline,
  saveToken,
  licenseMiddleware
};
