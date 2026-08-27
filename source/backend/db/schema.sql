-- ============================================================
-- WaveSend v3 — PostgreSQL Schema
-- BASE DE DATOS: ASIGNACION
-- Ejecutar en pgAdmin sobre la BD ASIGNACION
-- ============================================================

-- Extensiones
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ────────────────────────────────────────────────────────────
-- SCHEMA: wavesend
-- ────────────────────────────────────────────────────────────
CREATE SCHEMA IF NOT EXISTS wavesend;
SET search_path = wavesend, public;

-- ────────────────────────────────────────────────────────────
-- USUARIOS Y ROLES
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.usuarios (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    username    VARCHAR(60)  UNIQUE NOT NULL,
    email       VARCHAR(120) UNIQUE,
    password    TEXT NOT NULL,                     -- bcrypt hash
    nombre      VARCHAR(120) NOT NULL,
    rol         VARCHAR(20)  NOT NULL DEFAULT 'asesor'
                    CHECK (rol IN ('admin','asesor')),
    activo      BOOLEAN NOT NULL DEFAULT TRUE,
    avatar_url  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Admin por defecto: admin / admin123 (cambiar en producción)
INSERT INTO wavesend.usuarios (username, email, password, nombre, rol)
VALUES (
    'admin',
    'admin@wavesend.local',
    crypt('admin123', gen_salt('bf', 12)),
    'Administrador',
    'admin'
) ON CONFLICT (username) DO NOTHING;

-- ────────────────────────────────────────────────────────────
-- SESIONES DE WHATSAPP
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.wa_sessions (
    id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    phone_number VARCHAR(30),
    wa_name      VARCHAR(120),
    alias        VARCHAR(120),
    status       VARCHAR(30) NOT NULL DEFAULT 'disconnected',
    msg_count    INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Agregar columna alias si no existe (para bases existentes)
DO $$ BEGIN ALTER TABLE wavesend.wa_sessions ADD COLUMN IF NOT EXISTS alias VARCHAR(120); EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE wavesend.wa_sessions ADD COLUMN IF NOT EXISTS restricted_until TIMESTAMPTZ; EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE wavesend.wa_sessions ADD COLUMN IF NOT EXISTS restriction_reason TEXT; EXCEPTION WHEN OTHERS THEN NULL; END $$;
-- Valores de status: disconnected, initializing, qr_ready, authenticated, connected, disconnected, banned, crashed, error, auth_failure

-- ────────────────────────────────────────────────────────────
-- BASES DE DATOS DE CONTACTOS
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.databases (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name       VARCHAR(200) NOT NULL,
    headers    JSONB        NOT NULL DEFAULT '[]',
    rows       JSONB        NOT NULL DEFAULT '[]',
    row_count  INTEGER      NOT NULL DEFAULT 0,
    created_by UUID REFERENCES wavesend.usuarios(id),
    created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ────────────────────────────────────────────────────────────
-- PLANTILLAS DE MENSAJES
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.templates (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name       VARCHAR(120) NOT NULL,
    emoji      VARCHAR(10)  DEFAULT '📋',
    body       TEXT         NOT NULL,
    tags       JSONB        DEFAULT '[]',
    created_by UUID REFERENCES wavesend.usuarios(id),
    created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

INSERT INTO wavesend.templates (name, emoji, body, tags) VALUES
('Promoción',   '🎉', 'Hola {nombre} 👋\n\n¡Oferta del {descuento}% solo para ti!\nVálido hasta {fecha} 🛍️\n\n_Equipo {empresa}_', '["marketing"]'),
('Recordatorio','🔔', 'Estimado/a {nombre},\n\nRecordamos su cita el *{fecha}* a las {hora}.\nConfirme respondiendo este mensaje.', '["citas"]'),
('Bienvenida',  '👋', '¡Hola {nombre}! 🎊\nBienvenido/a a *{empresa}*.\n¿En qué podemos ayudarte?', '["onboarding"]'),
('Pedido',      '📦', 'Hola {nombre} ✅\nTu pedido *#{pedido}* está {estado}.\nTiempo: {tiempo}.', '["ecommerce"]')
ON CONFLICT DO NOTHING;

-- ────────────────────────────────────────────────────────────
-- ESTRATEGIAS
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.strategies (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name        VARCHAR(200) NOT NULL,
    description TEXT,
    database_id UUID REFERENCES wavesend.databases(id) ON DELETE SET NULL,
    filters     JSONB        DEFAULT '[]',
    created_by  UUID REFERENCES wavesend.usuarios(id),
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ────────────────────────────────────────────────────────────
-- TAREAS DE ENVÍO
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.tasks (
    id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name         VARCHAR(200) NOT NULL,
    strategy_id  UUID REFERENCES wavesend.strategies(id) ON DELETE SET NULL,
    session_id   UUID REFERENCES wavesend.wa_sessions(id) ON DELETE SET NULL,
    message      TEXT         NOT NULL DEFAULT '',
    config       JSONB        DEFAULT '{}',
    media_base64 TEXT,
    media_type   VARCHAR(100),
    media_name   VARCHAR(200),
    scheduled_at TIMESTAMPTZ,
    status       VARCHAR(30)  NOT NULL DEFAULT 'pending',
    total_count  INTEGER      NOT NULL DEFAULT 0,
    sent_count   INTEGER      NOT NULL DEFAULT 0,
    error_count  INTEGER      NOT NULL DEFAULT 0,
    progress     INTEGER      NOT NULL DEFAULT 0,
    error_msg    TEXT,
    started_at   TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    created_by   UUID REFERENCES wavesend.usuarios(id),
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ────────────────────────────────────────────────────────────
-- LOG DE MENSAJES POR TAREA
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.task_logs (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    task_id    UUID NOT NULL REFERENCES wavesend.tasks(id) ON DELETE CASCADE,
    phone      VARCHAR(30),
    name       VARCHAR(200),
    status     VARCHAR(30),   -- sent, error, invalid, not_on_wsp
    error_msg  TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_task_logs_task ON wavesend.task_logs(task_id);

-- ────────────────────────────────────────────────────────────
-- CONTACTOS (CRM)
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.contactos (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    phone       VARCHAR(30)  UNIQUE NOT NULL,
    nombre      VARCHAR(200),
    email       VARCHAR(200),
    empresa     VARCHAR(200),
    dni         VARCHAR(30),
    ciudad      VARCHAR(100),
    etiquetas   JSONB  DEFAULT '[]',    -- ["cliente","vip","interesado"]
    custom_data JSONB  DEFAULT '{}',    -- datos extra del Excel
    blacklist   BOOLEAN NOT NULL DEFAULT FALSE,
    notas       TEXT,
    assigned_to UUID REFERENCES wavesend.usuarios(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contactos_phone ON wavesend.contactos(phone);

-- ────────────────────────────────────────────────────────────
-- CHATS (conversaciones entrantes)
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.chats (
    id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    session_id   UUID REFERENCES wavesend.wa_sessions(id) ON DELETE SET NULL,
    sender_phone VARCHAR(30),          -- número WA desde el que se envió originalmente
    phone        VARCHAR(30) NOT NULL, -- número del cliente
    name         VARCHAR(200),
    wa_name      VARCHAR(200),
    client_data  JSONB DEFAULT '{}',
    db_name      VARCHAR(200),
    unread       INTEGER NOT NULL DEFAULT 0,
    last_at      TIMESTAMPTZ,
    last_msg     TEXT,
    -- Asignación a asesor
    assigned_to  UUID REFERENCES wavesend.usuarios(id) ON DELETE SET NULL,
    task_id      UUID REFERENCES wavesend.tasks(id) ON DELETE SET NULL,
    status       VARCHAR(20) NOT NULL DEFAULT 'open',  -- open, resolved, pending
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(session_id, phone)
);
CREATE INDEX IF NOT EXISTS idx_chats_phone   ON wavesend.chats(phone);
CREATE INDEX IF NOT EXISTS idx_chats_assigned ON wavesend.chats(assigned_to);

-- ────────────────────────────────────────────────────────────
-- MENSAJES DE CHAT
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.chat_messages (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    chat_id    UUID NOT NULL REFERENCES wavesend.chats(id) ON DELETE CASCADE,
    from_me    BOOLEAN NOT NULL DEFAULT FALSE,
    text       TEXT,
    media_type VARCHAR(50),
    media_url  TEXT,
    wa_msg_id  VARCHAR(200),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_msgs_chat ON wavesend.chat_messages(chat_id);

-- ────────────────────────────────────────────────────────────
-- ASIGNACIONES DE TAREAS A ASESORES
-- (para el reparto round-robin de chats entrantes)
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.task_assignments (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    task_id     UUID NOT NULL REFERENCES wavesend.tasks(id) ON DELETE CASCADE,
    usuario_id  UUID NOT NULL REFERENCES wavesend.usuarios(id) ON DELETE CASCADE,
    chat_count  INTEGER NOT NULL DEFAULT 0,  -- cuántos chats le han sido asignados
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(task_id, usuario_id)
);

-- ────────────────────────────────────────────────────────────
-- LLAMADAS VIA WHATSAPP (CRM)
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.llamadas (
    id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    asesor_id    UUID REFERENCES wavesend.usuarios(id),
    session_id   UUID REFERENCES wavesend.wa_sessions(id),
    phone        VARCHAR(30) NOT NULL,
    contact_name VARCHAR(200),
    duracion_seg INTEGER,
    estado       VARCHAR(30) DEFAULT 'iniciada',  -- iniciada, contestada, no_contesto, error
    notas        TEXT,
    recording_base64 TEXT,
    recording_type   VARCHAR(120),
    recording_name   VARCHAR(255),
    recording_size   INTEGER,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $$ BEGIN ALTER TABLE wavesend.llamadas ADD COLUMN IF NOT EXISTS recording_base64 TEXT; EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE wavesend.llamadas ADD COLUMN IF NOT EXISTS recording_type VARCHAR(120); EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE wavesend.llamadas ADD COLUMN IF NOT EXISTS recording_name VARCHAR(255); EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE wavesend.llamadas ADD COLUMN IF NOT EXISTS recording_size INTEGER; EXCEPTION WHEN OTHERS THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS idx_llamadas_asesor ON wavesend.llamadas(asesor_id);
CREATE INDEX IF NOT EXISTS idx_llamadas_phone  ON wavesend.llamadas(phone);

-- ────────────────────────────────────────────────────────────
-- VALIDACIONES DE NÚMEROS
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.validators (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name        VARCHAR(200) NOT NULL,
    session_id  UUID REFERENCES wavesend.wa_sessions(id) ON DELETE SET NULL,
    numbers     JSONB  NOT NULL DEFAULT '[]',
    results     JSONB  NOT NULL DEFAULT '[]',
    status      VARCHAR(30) NOT NULL DEFAULT 'pending',
    progress    INTEGER NOT NULL DEFAULT 0,
    has_wsp     INTEGER NOT NULL DEFAULT 0,
    no_wsp      INTEGER NOT NULL DEFAULT 0,
    created_by  UUID REFERENCES wavesend.usuarios(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

-- ────────────────────────────────────────────────────────────
-- LOG DE AUDITORÍA
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.audit_log (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    usuario_id  UUID REFERENCES wavesend.usuarios(id) ON DELETE SET NULL,
    username    VARCHAR(60),
    accion      VARCHAR(100) NOT NULL,
    detalle     TEXT,
    ip          VARCHAR(50),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON wavesend.audit_log(usuario_id);
CREATE INDEX IF NOT EXISTS idx_audit_time ON wavesend.audit_log(created_at DESC);

-- ────────────────────────────────────────────────────────────
-- ALERTAS (bans, desconexiones)
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.alertas (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    tipo        VARCHAR(50) NOT NULL,  -- ban, disconnect, error, warn
    titulo      TEXT NOT NULL,
    descripcion TEXT,
    session_id  UUID REFERENCES wavesend.wa_sessions(id) ON DELETE SET NULL,
    leida       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ────────────────────────────────────────────────────────────
-- JWT TOKENS (blacklist para logout)
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.token_blacklist (
    token_hash  TEXT PRIMARY KEY,
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ════════════════════════════════════════════════════════════
-- FUNCIONES Y TRIGGERS
-- ════════════════════════════════════════════════════════════

-- Auto-updated_at
CREATE OR REPLACE FUNCTION wavesend.set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$;

DO $$ BEGIN
  CREATE TRIGGER trg_usuarios_upd    BEFORE UPDATE ON wavesend.usuarios    FOR EACH ROW EXECUTE FUNCTION wavesend.set_updated_at();
  CREATE TRIGGER trg_contactos_upd   BEFORE UPDATE ON wavesend.contactos   FOR EACH ROW EXECUTE FUNCTION wavesend.set_updated_at();
  CREATE TRIGGER trg_chats_upd       BEFORE UPDATE ON wavesend.chats       FOR EACH ROW EXECUTE FUNCTION wavesend.set_updated_at();
  CREATE TRIGGER trg_strategies_upd  BEFORE UPDATE ON wavesend.strategies  FOR EACH ROW EXECUTE FUNCTION wavesend.set_updated_at();
  CREATE TRIGGER trg_wa_sessions_upd BEFORE UPDATE ON wavesend.wa_sessions FOR EACH ROW EXECUTE FUNCTION wavesend.set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ════════════════════════════════════════════════════════════
-- VISTAS ÚTILES
-- ════════════════════════════════════════════════════════════

-- Nota: usamos DROP + CREATE en vez de CREATE OR REPLACE para evitar
-- el error "no se puede cambiar el nombre de la columna" al agregar columnas nuevas

DROP VIEW IF EXISTS wavesend.v_chats_completo CASCADE;
CREATE VIEW wavesend.v_chats_completo AS
SELECT
    c.id, c.phone, c.name, c.wa_name, c.unread, c.last_at, c.last_msg,
    c.status, c.client_data, c.db_name, c.session_id, c.sender_phone,
    c.assigned_to,
    c.task_id,
    c.etiquetas,
    u.nombre   AS asesor_nombre,
    u.username AS asesor_username,
    s.phone_number AS wa_session_phone
FROM wavesend.chats c
LEFT JOIN wavesend.usuarios u ON u.id = c.assigned_to
LEFT JOIN wavesend.wa_sessions s ON s.id = c.session_id;

DROP VIEW IF EXISTS wavesend.v_task_stats CASCADE;
CREATE VIEW wavesend.v_task_stats AS
SELECT
    t.id, t.name, t.status, t.progress, t.config,
    t.sent_count, t.error_count, t.total_count,
    t.error_msg,
    t.created_at, t.started_at, t.completed_at,
    t.scheduled_at,
    t.session_ids,
    t.send_time,
    s.name AS strategy_name,
    ws.phone_number AS session_phone,
    -- Para multi-sesión: concatenar teléfonos de todas las sesiones
    CASE
      WHEN jsonb_array_length(COALESCE(t.session_ids,'[]'::jsonb)) > 1 THEN
        (SELECT string_agg('+' || ws2.phone_number, ', ' ORDER BY ws2.phone_number)
         FROM wavesend.wa_sessions ws2
         WHERE ws2.id::text = ANY(
           SELECT jsonb_array_elements_text(t.session_ids)
         ))
      ELSE ws.phone_number
    END AS session_phones,
    jsonb_array_length(COALESCE(t.session_ids,'[]'::jsonb)) AS session_count,
    u.nombre AS created_by_name
FROM wavesend.tasks t
LEFT JOIN wavesend.strategies s   ON s.id = t.strategy_id
LEFT JOIN wavesend.wa_sessions ws ON ws.id = t.session_id
LEFT JOIN wavesend.usuarios u     ON u.id = t.created_by;

-- ════════════════════════════════════════════════════════════
COMMENT ON SCHEMA wavesend IS 'WaveSend v3 — WhatsApp Marketing Platform';
-- ════════════════════════════════════════════════════════════

-- ── v4 additions ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.chat_notas (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    chat_id     UUID NOT NULL REFERENCES wavesend.chats(id) ON DELETE CASCADE,
    usuario_id  UUID REFERENCES wavesend.usuarios(id),
    texto       TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_chat_notas_chat ON wavesend.chat_notas(chat_id);

DO $$ BEGIN
  ALTER TABLE wavesend.chats ADD COLUMN IF NOT EXISTS etiquetas JSONB DEFAULT '[]';
EXCEPTION WHEN duplicate_column THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE wavesend.chat_messages ADD COLUMN IF NOT EXISTS wa_msg_id VARCHAR(200);
EXCEPTION WHEN duplicate_column THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS idx_msgs_wa_id ON wavesend.chat_messages(wa_msg_id) WHERE wa_msg_id IS NOT NULL;

-- ── Quick Replies (respuestas rápidas con /) ──────────────
CREATE TABLE IF NOT EXISTS wavesend.quick_replies (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    shortcut    VARCHAR(50) NOT NULL,   -- ej: "saludo", "precio", "info"
    text        TEXT NOT NULL,
    categoria   VARCHAR(50) DEFAULT 'general',
    activo      BOOLEAN NOT NULL DEFAULT TRUE,
    created_by  UUID REFERENCES wavesend.usuarios(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_qr_shortcut ON wavesend.quick_replies(shortcut);

-- Ejemplos por defecto
INSERT INTO wavesend.quick_replies (shortcut,text,categoria) VALUES
('saludo',   'Hola {nombre}! 👋 Gracias por comunicarte con nosotros. ¿En qué puedo ayudarte?', 'general'),
('precio',   'Nuestros precios están disponibles en catálogo. ¿Te gustaría que te envíe más información?', 'ventas'),
('horario',  'Nuestro horario de atención es de Lunes a Viernes de 9am a 6pm. 🕐', 'general'),
('gracias',  'Muchas gracias por tu consulta! 🙏 Quedamos a tu disposición para cualquier pregunta.', 'general'),
('seguimiento', 'Hola! Te escribo para dar seguimiento a tu consulta. ¿Pudiste revisar la información que te enviamos?', 'ventas')
ON CONFLICT DO NOTHING;

-- ────────────────────────────────────────────────────────────
-- ETIQUETAS (para bases de datos y estrategias)
-- ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wavesend.etiquetas (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    nombre     VARCHAR(80)  NOT NULL UNIQUE,
    color      VARCHAR(20)  NOT NULL DEFAULT '#6366f1',
    tipo       VARCHAR(20)  NOT NULL DEFAULT 'database', -- 'database' | 'strategy' | 'both'
    created_by UUID REFERENCES wavesend.usuarios(id),
    created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Columnas de etiqueta en databases y strategies
DO $$ BEGIN ALTER TABLE wavesend.databases  ADD COLUMN IF NOT EXISTS etiqueta_id UUID REFERENCES wavesend.etiquetas(id) ON DELETE SET NULL; EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE wavesend.strategies ADD COLUMN IF NOT EXISTS etiqueta_id UUID REFERENCES wavesend.etiquetas(id) ON DELETE SET NULL; EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- Hora de envío programada y etiqueta en tareas
DO $$ BEGIN ALTER TABLE wavesend.tasks ADD COLUMN IF NOT EXISTS send_time TIME; EXCEPTION WHEN OTHERS THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE wavesend.tasks ADD COLUMN IF NOT EXISTS send_days JSONB DEFAULT '["lun","mar","mie","jue","vie"]'; EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ── Multi-sesión: columna para lista de sesiones en una tarea ──────────
DO $$ BEGIN ALTER TABLE wavesend.tasks ADD COLUMN IF NOT EXISTS session_ids JSONB DEFAULT '[]'; EXCEPTION WHEN OTHERS THEN NULL; END $$;
-- msgs_per_session: cuántos mensajes asignó a cada sesión
DO $$ BEGIN ALTER TABLE wavesend.tasks ADD COLUMN IF NOT EXISTS msgs_per_session JSONB DEFAULT '{}'; EXCEPTION WHEN OTHERS THEN NULL; END $$;
