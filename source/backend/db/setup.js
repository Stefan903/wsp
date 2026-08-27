/**
 * db/setup.js — Crea o actualiza el schema
 * Usage: node db/setup.js
 * 
 * Es seguro correrlo múltiples veces sobre una BD existente.
 * Aplica migraciones acumulativas automáticamente.
 */
require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const { pool } = require('./pool');

async function setup() {
  console.log('🔧 Conectando a PostgreSQL...');
  const client = await pool.connect();
  try {
    // ── 0. Pre-migración: eliminar vistas que dependen de columnas aún no creadas ──
    // Esto permite que el schema.sql y las migraciones corran sin conflicto de columnas
    await client.query(`DROP VIEW IF EXISTS wavesend.v_task_stats CASCADE;`).catch(()=>{});
    await client.query(`DROP VIEW IF EXISTS wavesend.v_chats_completo CASCADE;`).catch(()=>{});
    // Agregar columnas faltantes ANTES de aplicar el schema (evita error "columna no existe")
    await client.query(`
      DO $$ BEGIN
        ALTER TABLE wavesend.tasks ADD COLUMN IF NOT EXISTS session_ids JSONB DEFAULT '[]';
      EXCEPTION WHEN undefined_table THEN NULL; END $$;
    `).catch(()=>{});
    await client.query(`
      DO $$ BEGIN
        ALTER TABLE wavesend.tasks ADD COLUMN IF NOT EXISTS send_time VARCHAR(8);
      EXCEPTION WHEN undefined_table THEN NULL; END $$;
    `).catch(()=>{});
    console.log('✅ Pre-migración: vistas eliminadas y columnas preparadas');

    // ── 1. Aplicar schema completo (CREATE IF NOT EXISTS es idempotente) ──
    const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    await client.query(sql);
    console.log('✅ Schema base aplicado');

    // ── 2. Migraciones acumulativas (seguras en BD existente) ─────────────

    // v4: columnas nuevas en chats
    await client.query(`
      ALTER TABLE wavesend.chats
        ADD COLUMN IF NOT EXISTS etiquetas JSONB DEFAULT '[]',
        ADD COLUMN IF NOT EXISTS task_id   UUID REFERENCES wavesend.tasks(id) ON DELETE SET NULL;
    `).catch(()=>{}); // ignore if already exists

    // v4: columnas nuevas en chat_messages
    await client.query(`
      ALTER TABLE wavesend.chat_messages
        ADD COLUMN IF NOT EXISTS wa_msg_id VARCHAR(200);
    `).catch(()=>{});
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_msgs_wa_id
        ON wavesend.chat_messages(wa_msg_id)
        WHERE wa_msg_id IS NOT NULL;
    `).catch(()=>{});

    // v4: tabla notas internas de chats
    await client.query(`
      CREATE TABLE IF NOT EXISTS wavesend.chat_notas (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        chat_id     UUID NOT NULL REFERENCES wavesend.chats(id) ON DELETE CASCADE,
        usuario_id  UUID REFERENCES wavesend.usuarios(id),
        texto       TEXT NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `).catch(()=>{});
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_chat_notas_chat
        ON wavesend.chat_notas(chat_id);
    `).catch(()=>{});

    console.log('✅ Migraciones v4 aplicadas');

    // ── 3. RECREAR VISTAS — DROP primero para evitar conflicto de columnas ──
    // PostgreSQL no permite CREATE OR REPLACE VIEW si cambian posición/tipo de columnas
    await client.query(`DROP VIEW IF EXISTS wavesend.v_chats_completo CASCADE;`);
    await client.query(`
      CREATE VIEW wavesend.v_chats_completo AS
      SELECT
          c.id,
          c.phone,
          c.name,
          c.wa_name,
          c.unread,
          c.last_at,
          c.last_msg,
          c.status,
          c.client_data,
          c.db_name,
          c.session_id,
          c.sender_phone,
          c.assigned_to,
          c.task_id,
          c.etiquetas,
          u.nombre   AS asesor_nombre,
          u.username AS asesor_username,
          s.phone_number AS wa_session_phone
      FROM wavesend.chats c
      LEFT JOIN wavesend.usuarios u ON u.id = c.assigned_to
      LEFT JOIN wavesend.wa_sessions s ON s.id = c.session_id;
    `);
    console.log('✅ Vista v_chats_completo recreada con task_id y etiquetas');

    // Migración: columnas nuevas en tasks (session_ids, send_time)
    await client.query(`
      ALTER TABLE wavesend.tasks
        ADD COLUMN IF NOT EXISTS session_ids JSONB DEFAULT '[]',
        ADD COLUMN IF NOT EXISTS send_time   VARCHAR(8);
    `).catch(()=>{});
    console.log('✅ Columnas session_ids y send_time agregadas a tasks');

    await client.query(`DROP VIEW IF EXISTS wavesend.v_task_stats CASCADE;`);
    await client.query(`
      CREATE VIEW wavesend.v_task_stats AS
      SELECT
          t.id, t.name, t.status, t.progress, t.config,
          t.sent_count, t.error_count, t.total_count,
          t.error_msg,
          t.created_at, t.started_at, t.completed_at,
          t.scheduled_at,
          t.send_time,
          t.session_ids,
          s.name AS strategy_name,
          ws.phone_number AS session_phone,
          u.nombre AS created_by_name,
          -- Multi-sesión: cantidad de sesiones y sus teléfonos
          CASE
            WHEN jsonb_array_length(COALESCE(t.session_ids,'[]'::jsonb)) > 1
            THEN jsonb_array_length(t.session_ids)
            ELSE 1
          END AS session_count,
          CASE
            WHEN jsonb_array_length(COALESCE(t.session_ids,'[]'::jsonb)) > 1
            THEN (
              SELECT string_agg(ws2.phone_number, ', ')
              FROM wavesend.wa_sessions ws2
              WHERE ws2.id::text IN (
                SELECT jsonb_array_elements_text(t.session_ids)
              )
            )
            ELSE ws.phone_number
          END AS session_phones
      FROM wavesend.tasks t
      LEFT JOIN wavesend.strategies s   ON s.id = t.strategy_id
      LEFT JOIN wavesend.wa_sessions ws ON ws.id = t.session_id
      LEFT JOIN wavesend.usuarios u     ON u.id = t.created_by;
    `);
    console.log('\u2705 Vista v_task_stats recreada con session_ids, session_count, session_phones, send_time');

    // v4+: tabla quick_replies
    await client.query(`
      CREATE TABLE IF NOT EXISTS wavesend.quick_replies (
        id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        shortcut    VARCHAR(50) NOT NULL,
        text        TEXT NOT NULL,
        categoria   VARCHAR(50) DEFAULT 'general',
        activo      BOOLEAN NOT NULL DEFAULT TRUE,
        created_by  UUID REFERENCES wavesend.usuarios(id),
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `).catch(()=>{});
    await client.query(`CREATE INDEX IF NOT EXISTS idx_qr_shortcut ON wavesend.quick_replies(shortcut);`).catch(()=>{});
    await client.query(`
      INSERT INTO wavesend.quick_replies (shortcut,text,categoria) VALUES
      ('saludo',   'Hola! 👋 Gracias por comunicarte con nosotros. ¿En qué puedo ayudarte?', 'general'),
      ('precio',   'Nuestros precios están en catálogo. ¿Te envío más información?', 'ventas'),
      ('horario',  'Atendemos Lunes a Viernes de 9am a 6pm. 🕐', 'general'),
      ('gracias',  'Muchas gracias! 🙏 Quedamos a tu disposición.', 'general'),
      ('seguimiento', 'Hola! Te escribo para dar seguimiento a tu consulta. ¿Revisaste la información?', 'ventas')
      ON CONFLICT DO NOTHING;
    `).catch(()=>{});
    console.log('✅ Quick replies configuradas');

    console.log('\n🎉 Setup completo!');
    console.log('👤 Admin por defecto: usuario=admin  contraseña=admin123');
    console.log('⚠️  Cambia la contraseña del admin en producción.\n');

  } catch (e) {
    console.error('❌ Error en setup:', e.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

setup();
