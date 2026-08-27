/**
 * backend/db/db.js
 * SQLite Connection Module with PostgreSQL Compatibility Layer
 */

const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const isPkg = typeof process.pkg !== 'undefined';
const dbFolder = isPkg ? path.dirname(process.execPath) : __dirname;
const dbPath = isPkg ? path.join(dbFolder, 'wavesend.db') : path.join(dbFolder, '../wavesend.db');
let isDbReady = false;
let dbReadyPromise = null;

function waitForDb() {
  if (isDbReady) return Promise.resolve();
  if (dbReadyPromise) return dbReadyPromise;
  
  dbReadyPromise = new Promise((resolve) => {
    const checkInterval = setInterval(() => {
      if (isDbReady) {
        clearInterval(checkInterval);
        resolve();
      }
    }, 50);
  });
  return dbReadyPromise;
}

const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('❌ Error al conectar a la base de datos SQLite:', err.message);
  } else {
    console.log('✔ Conectado a la base de datos SQLite local:', dbPath);
    initDb();
  }
});

// Columnas JSON que deben auto-deserializarse al leer de la base de datos
const JSON_COLUMNS = ['headers', 'rows', 'filters', 'config', 'tags', 'etiquetas', 'custom_data', 'client_data', 'metadata', 'numbers', 'results', 'session_ids', 'msgs_per_session', 'send_days'];

// Traductor de consultas de PostgreSQL a SQLite
function translateSql(sql) {
  if (!sql) return sql;
  let translated = sql;

  // 1. Quitar el schema "wavesend."
  translated = translated.replace(/\bwavesend\./gi, '');

  // 2. Reemplazar NOW() por datetime('now')
  translated = translated.replace(/\bNOW\(\)/gi, "datetime('now')");

  // 3. Reemplazar NOW() - INTERVAL 'X days/hours' por datetime('now', '-X days/hours')
  translated = translated.replace(/datetime\('now'\)\s*-\s*INTERVAL\s*'(\d+)\s*(day|days|hour|hours|minute|minutes|second|seconds|h|d)'/gi, (match, num, unit) => {
    let cleanUnit = unit.toLowerCase();
    if (cleanUnit === 'h') cleanUnit = 'hours';
    if (cleanUnit === 'd') cleanUnit = 'days';
    return `datetime('now', '-${num} ${cleanUnit}')`;
  });
  
  translated = translated.replace(/datetime\('now'\)\s*\+\s*INTERVAL\s*'(\d+)\s*(day|days|hour|hours|minute|minutes|second|seconds|h|d)'/gi, (match, num, unit) => {
    let cleanUnit = unit.toLowerCase();
    if (cleanUnit === 'h') cleanUnit = 'hours';
    if (cleanUnit === 'd') cleanUnit = 'days';
    return `datetime('now', '+${num} ${cleanUnit}')`;
  });

  // 4. Reemplazar placeholders de Postgres ($1, $2, $3...) por ? de SQLite
  translated = translated.replace(/\$\d+/g, '?');

  // 5. Reemplazar la función RIGHT(phone, 9) por SUBSTR(phone, -9)
  translated = translated.replace(/\bRIGHT\(([^,]+),\s*(\d+)\)/gi, 'SUBSTR($1, -$2)');

  // 6. ILIKE -> LIKE
  translated = translated.replace(/\bILIKE\b/gi, 'LIKE');

  // 7. Reemplazar funciones de JSONB de Postgres por SQLite
  // jsonb_array_length(COALESCE(t.session_ids, '[]'::jsonb)) -> json_array_length(coalesce(t.session_ids, '[]'))
  translated = translated.replace(/jsonb_array_length\(([^)]+)\)/gi, 'json_array_length($1)');
  translated = translated.replace(/::jsonb/gi, '');

  // 8. Reemplazar FILTER (WHERE ...) en COUNT/SUM
  // COUNT(*) FILTER(WHERE tl.status='sent') -> SUM(CASE WHEN tl.status='sent' THEN 1 ELSE 0 END)
  translated = translated.replace(/COUNT\(\*\)\s+FILTER\s*\(WHERE\s+([^)]+)\)/gi, 'SUM(CASE WHEN $1 THEN 1 ELSE 0 END)');

  // 9. NULLS LAST en ORDER BY
  translated = translated.replace(/\bNULLS LAST\b/gi, '');

  return translated;
}

// Formateador de parámetros para serializar JSON
function formatParams(params = []) {
  return params.map(param => {
    if (param !== null && typeof param === 'object') {
      return JSON.stringify(param);
    }
    if (typeof param === 'boolean') {
      return param ? 1 : 0;
    }
    return param;
  });
}

// Formateador de filas devueltas para deserializar JSON
function formatRows(rows) {
  if (!rows) return rows;
  const isArray = Array.isArray(rows);
  const items = isArray ? rows : [rows];

  for (const item of items) {
    for (const key of Object.keys(item)) {
      if (JSON_COLUMNS.includes(key)) {
        if (typeof item[key] === 'string') {
          try {
            item[key] = JSON.parse(item[key]);
          } catch (e) {
            // Si falla, lo dejamos como string
          }
        }
      }
      if (key === 'activo' || key === 'blacklist' || key === 'from_me' || key === 'leida') {
        if (item[key] !== null) {
          item[key] = !!item[key];
        }
      }
    }
  }

  return isArray ? items : items[0];
}

async function query(sql, params = [], bypassReady = false) {
  if (!bypassReady) {
    await waitForDb();
  }
  const sqliteSql = translateSql(sql);
  const sqliteParams = formatParams(params);

  return new Promise((resolve, reject) => {
    db.all(sqliteSql, sqliteParams, (err, rows) => {
      if (err) {
        console.error('❌ SQLite error en query:', sqliteSql, sqliteParams, err.message);
        return reject(err);
      }
      resolve(formatRows(rows));
    });
  });
}

async function queryOne(sql, params = [], bypassReady = false) {
  if (!bypassReady) {
    await waitForDb();
  }
  const sqliteSql = translateSql(sql);
  const sqliteParams = formatParams(params);

  return new Promise((resolve, reject) => {
    db.get(sqliteSql, sqliteParams, (err, row) => {
      if (err) {
        console.error('❌ SQLite error en queryOne:', sqliteSql, sqliteParams, err.message);
        return reject(err);
      }
      resolve(row ? formatRows(row) : null);
    });
  });
}

async function run(sql, params = [], bypassReady = false) {
  if (!bypassReady) {
    await waitForDb();
  }
  const sqliteSql = translateSql(sql);
  const sqliteParams = formatParams(params);

  return new Promise((resolve, reject) => {
    db.run(sqliteSql, sqliteParams, function (err) {
      if (err) {
        console.error('❌ SQLite error en run:', sqliteSql, sqliteParams, err.message);
        return reject(err);
      }
      resolve({ id: this.lastID, changes: this.changes });
    });
  });
}

async function transaction(fn) {
  return new Promise((resolve, reject) => {
    db.serialize(async () => {
      try {
        db.run('BEGIN TRANSACTION');
        const result = await fn({
          query: (sql, params = []) => query(sql, params),
          queryOne: (sql, params = []) => queryOne(sql, params),
          run: (sql, params = []) => run(sql, params)
        });
        db.run('COMMIT', () => resolve(result));
      } catch (err) {
        db.run('ROLLBACK', () => reject(err));
      }
    });
  });
}

// Inicializar tablas
function initDb() {
  db.serialize(async () => {
    const uuidDefault = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random() % 4) + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))`;

    // 1. Usuarios
    db.run(`CREATE TABLE IF NOT EXISTS usuarios (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE,
      password TEXT NOT NULL,
      nombre TEXT NOT NULL,
      rol TEXT NOT NULL DEFAULT 'asesor',
      activo INTEGER NOT NULL DEFAULT 1,
      avatar_url TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`);

    // 2. WhatsApp Sessions
    db.run(`CREATE TABLE IF NOT EXISTS wa_sessions (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      phone_number TEXT,
      wa_name TEXT,
      alias TEXT,
      status TEXT NOT NULL DEFAULT 'disconnected',
      msg_count INTEGER NOT NULL DEFAULT 0,
      restricted_until TEXT,
      restriction_reason TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`);

    // 3. Databases (Bases de datos cargadas de contactos)
    db.run(`CREATE TABLE IF NOT EXISTS databases (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      name TEXT NOT NULL,
      headers TEXT NOT NULL DEFAULT '[]',
      rows TEXT NOT NULL DEFAULT '[]',
      row_count INTEGER NOT NULL DEFAULT 0,
      etiqueta_id TEXT,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`);

    // 4. Templates
    db.run(`CREATE TABLE IF NOT EXISTS templates (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      name TEXT NOT NULL,
      emoji TEXT DEFAULT '📋',
      body TEXT NOT NULL,
      tags TEXT DEFAULT '[]',
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`);

    // 5. Strategies
    db.run(`CREATE TABLE IF NOT EXISTS strategies (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      name TEXT NOT NULL,
      description TEXT,
      database_id TEXT,
      filters TEXT DEFAULT '[]',
      etiqueta_id TEXT,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`);

    // 6. Tasks
    db.run(`CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      name TEXT NOT NULL,
      strategy_id TEXT,
      session_id TEXT,
      message TEXT NOT NULL DEFAULT '',
      config TEXT DEFAULT '{}',
      media_base64 TEXT,
      media_type TEXT,
      media_name TEXT,
      scheduled_at TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      total_count INTEGER NOT NULL DEFAULT 0,
      sent_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      progress INTEGER NOT NULL DEFAULT 0,
      error_msg TEXT,
      started_at TEXT,
      completed_at TEXT,
      send_time TEXT,
      send_days TEXT DEFAULT '["lun","mar","mie","jue","vie"]',
      session_ids TEXT DEFAULT '[]',
      msgs_per_session TEXT DEFAULT '{}',
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`);

    // 7. Task Logs
    db.run(`CREATE TABLE IF NOT EXISTS task_logs (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      task_id TEXT NOT NULL,
      phone TEXT,
      name TEXT,
      status TEXT,
      error_msg TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_task_logs_task ON task_logs(task_id)`);

    // 8. Contactos (CRM)
    db.run(`CREATE TABLE IF NOT EXISTS contactos (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      phone TEXT UNIQUE NOT NULL,
      nombre TEXT,
      email TEXT,
      empresa TEXT,
      dni TEXT,
      ciudad TEXT,
      etiquetas TEXT DEFAULT '[]',
      custom_data TEXT DEFAULT '{}',
      blacklist INTEGER NOT NULL DEFAULT 0,
      notas TEXT,
      assigned_to TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_contactos_phone ON contactos(phone)`);

    // 9. Chats (conversaciones)
    db.run(`CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      session_id TEXT,
      sender_phone TEXT,
      phone TEXT NOT NULL,
      name TEXT,
      wa_name TEXT,
      client_data TEXT DEFAULT '{}',
      db_name TEXT,
      unread INTEGER NOT NULL DEFAULT 0,
      last_at TEXT,
      last_msg TEXT,
      assigned_to TEXT,
      task_id TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      etiquetas TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(session_id, phone)
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_chats_phone ON chats(phone)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_chats_assigned ON chats(assigned_to)`);

    // 10. Chat Messages
    db.run(`CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      chat_id TEXT NOT NULL,
      session_id TEXT,
      message_id TEXT,
      from_me INTEGER NOT NULL DEFAULT 0,
      text TEXT,
      media_url TEXT,
      media_type TEXT,
      media_name TEXT,
      status TEXT DEFAULT 'sent',
      sender_name TEXT,
      wa_msg_id TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      metadata TEXT DEFAULT '{}'
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_chat_messages_chat ON chat_messages(chat_id)`);
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_msgs_wa_id ON chat_messages(wa_msg_id) WHERE wa_msg_id IS NOT NULL`);

    // 11. Task Assignments
    db.run(`CREATE TABLE IF NOT EXISTS task_assignments (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      task_id TEXT NOT NULL,
      usuario_id TEXT NOT NULL,
      chat_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(task_id, usuario_id)
    )`);

    // 12. Llamadas CRM
    db.run(`CREATE TABLE IF NOT EXISTS llamadas (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      asesor_id TEXT,
      session_id TEXT,
      phone TEXT NOT NULL,
      contact_name TEXT,
      duracion_seg INTEGER,
      estado TEXT DEFAULT 'iniciada',
      notas TEXT,
      recording_base64 TEXT,
      recording_type TEXT,
      recording_name TEXT,
      recording_size INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_llamadas_asesor ON llamadas(asesor_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_llamadas_phone ON llamadas(phone)`);

    // 13. Validators
    db.run(`CREATE TABLE IF NOT EXISTS validators (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      name TEXT NOT NULL,
      session_id TEXT,
      numbers TEXT NOT NULL DEFAULT '[]',
      results TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      progress INTEGER NOT NULL DEFAULT 0,
      has_wsp INTEGER NOT NULL DEFAULT 0,
      no_wsp INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      completed_at TEXT
    )`);

    // 14. Audit Log
    db.run(`CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      usuario_id TEXT,
      username TEXT,
      accion TEXT NOT NULL,
      detalle TEXT,
      ip TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`);

    // 15. Alertas
    db.run(`CREATE TABLE IF NOT EXISTS alertas (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      tipo TEXT NOT NULL,
      titulo TEXT NOT NULL,
      descripcion TEXT,
      session_id TEXT,
      leida INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`);

    // 16. Token Blacklist
    db.run(`CREATE TABLE IF NOT EXISTS token_blacklist (
      token_hash TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )`);

    // 17. Chat Notas
    db.run(`CREATE TABLE IF NOT EXISTS chat_notas (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      chat_id TEXT NOT NULL,
      usuario_id TEXT,
      texto TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_chat_notas_chat ON chat_notas(chat_id)`);

    // 18. Quick Replies
    db.run(`CREATE TABLE IF NOT EXISTS quick_replies (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      shortcut TEXT NOT NULL,
      text TEXT NOT NULL,
      categoria TEXT DEFAULT 'general',
      activo INTEGER NOT NULL DEFAULT 1,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_qr_shortcut ON quick_replies(shortcut)`);

    // 19. Etiquetas
    db.run(`CREATE TABLE IF NOT EXISTS etiquetas (
      id TEXT PRIMARY KEY DEFAULT ${uuidDefault},
      nombre TEXT NOT NULL UNIQUE,
      color TEXT NOT NULL DEFAULT '#6366f1',
      tipo TEXT NOT NULL DEFAULT 'database',
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`);

    // CREAR VISTAS
    db.run(`DROP VIEW IF EXISTS v_chats_completo`);
    db.run(`CREATE VIEW v_chats_completo AS
    SELECT
        c.id, c.phone, c.name, c.wa_name, c.unread, c.last_at, c.last_msg,
        c.status, c.client_data, c.db_name, c.session_id, c.sender_phone,
        c.assigned_to, c.task_id, c.etiquetas,
        u.nombre AS asesor_nombre,
        u.username AS asesor_username,
        s.phone_number AS wa_session_phone
    FROM chats c
    LEFT JOIN usuarios u ON u.id = c.assigned_to
    LEFT JOIN wa_sessions s ON s.id = c.session_id`);

    db.run(`DROP VIEW IF EXISTS v_task_stats`);
    db.run(`CREATE VIEW v_task_stats AS
    SELECT
        t.id, t.name, t.status, t.progress, t.config,
        t.sent_count, t.error_count, t.total_count,
        t.error_msg,
        t.created_at, t.started_at, t.completed_at,
        t.scheduled_at, t.session_ids, t.send_time,
        s.name AS strategy_name,
        ws.phone_number AS session_phone,
        ws.phone_number AS session_phones,
        json_array_length(coalesce(t.session_ids, '[]')) AS session_count,
        u.nombre AS created_by_name
    FROM tasks t
    LEFT JOIN strategies s ON s.id = t.strategy_id
    LEFT JOIN wa_sessions ws ON ws.id = t.session_id
    LEFT JOIN usuarios u ON u.id = t.created_by`);

    // Crear admin por defecto si no existe
    const admin = await queryOne('SELECT * FROM usuarios WHERE username = ?', ['admin'], true);
    if (!admin) {
      const adminId = uuidv4();
      const salt = bcrypt.genSaltSync(12);
      const hash = bcrypt.hashSync('admin123', salt);
      await run(
        'INSERT INTO usuarios (id, username, email, password, nombre, rol, activo) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [adminId, 'admin', 'admin@wavesend.local', hash, 'Administrador', 'admin', 1],
        true
      );
      console.log('✔ Credenciales por defecto inicializadas.');
    }

    // Insertar plantillas por defecto si están vacías
    const countTemplates = await queryOne('SELECT count(*) as count FROM templates', [], true);
    if (countTemplates.count === 0) {
      const templates = [
        { name: 'Promoción', emoji: '🎉', body: 'Hola {nombre} 👋\n\n¡Oferta del {descuento}% solo para ti!\nVálido hasta {fecha} 🛍️\n\n_Equipo {empresa}_', tags: '["marketing"]' },
        { name: 'Recordatorio', emoji: '🔔', body: 'Estimado/a {nombre},\n\nRecordamos su cita el *{fecha}* a las {hora}.\nConfirme respondiendo este mensaje.', tags: '["citas"]' },
        { name: 'Bienvenida', emoji: '👋', body: '¡Hola {nombre}! 🎊\nBienvenido/a a *{empresa}*.\n¿En qué podemos ayudarte?', tags: '["onboarding"]' },
        { name: 'Pedido', emoji: '📦', body: 'Hola {nombre} ✅\nTu pedido *#{pedido}* está {estado}.\nTiempo: {tiempo}.', tags: '["ecommerce"]' }
      ];
      for (const t of templates) {
        await run('INSERT INTO templates (id, name, emoji, body, tags) VALUES (?, ?, ?, ?, ?)', [uuidv4(), t.name, t.emoji, t.body, t.tags], true);
      }
      console.log('✔ Plantillas por defecto insertadas.');
    }

    // Insertar respuestas rápidas por defecto
    const countQuickReplies = await queryOne('SELECT count(*) as count FROM quick_replies', [], true);
    if (countQuickReplies.count === 0) {
      const qrs = [
        { shortcut: 'saludo', text: 'Hola {nombre}! 👋 Gracias por comunicarte con nosotros. ¿En qué puedo ayudarte?', categoria: 'general' },
        { shortcut: 'precio', text: 'Nuestros precios están disponibles en catálogo. ¿Te gustaría que te envíe más información?', categoria: 'ventas' },
        { shortcut: 'horario', text: 'Nuestro horario de atención es de Lunes a Viernes de 9am a 6pm. 🕐', categoria: 'general' },
        { shortcut: 'gracias', text: 'Muchas gracias por tu consulta! 🙏 Quedamos a tu disposición para cualquier pregunta.', categoria: 'general' },
        { shortcut: 'seguimiento', text: 'Hola! Te escribo para dar seguimiento a tu consulta. ¿Pudiste revisar la información que te enviamos?', categoria: 'ventas' }
      ];
      for (const q of qrs) {
        await run('INSERT INTO quick_replies (id, shortcut, text, categoria) VALUES (?, ?, ?, ?)', [uuidv4(), q.shortcut, q.text, q.categoria], true);
      }
      console.log('✔ Respuestas rápidas por defecto insertadas.');
    }

    // Establecer base de datos como lista/lista
    db.run('SELECT 1', () => {
      isDbReady = true;
      console.log('✔ Base de datos SQLite completamente inicializada y lista.');
    });
  });
}

module.exports = {
  db,
  query,
  queryOne,
  run,
  transaction
};
