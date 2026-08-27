/**
 * WaveSend v4 — Backend
 * Rate limiting, Refresh token, Warmup, Etiquetas, Notas, Paginación,
 * Retry fallidos, Dashboard stats, Fix "No LID", PM2 ready
 */
require('dotenv').config();
process.on('uncaughtException', err => {
  const m=err?.message||String(err);
  const pp=['Execution context was destroyed','most likely because of a navigation','Target closed','Session closed','Protocol error','detached Frame','Connection closed','WebSocket is not open','net::ERR_','Navigation timeout'].some(s=>m.includes(s));
  if(pp){console.warn('⚠️  [PUPPETEER CRASH]\n  ',m);return;}
  console.error('❌ [uncaughtException]',err);
});
process.on('unhandledRejection', reason => {
  const m=reason?.message||String(reason);
  const pp=['Execution context was destroyed','most likely because of a navigation','Target closed','Session closed','Protocol error','detached Frame','Connection closed','WebSocket is not open','net::ERR_'].some(s=>m.includes(s));
  if(pp){console.warn('⚠️  [PROMISE REJECTION]\n  ',m);return;}
  console.error('❌ [unhandledRejection]',reason);
});

const WARMUP_ENABLED = true;
const express=require('express'),http=require('http'),{Server}=require('socket.io'),cors=require('cors'),multer=require('multer'),XLSX=require('xlsx'),QRCode=require('qrcode'),cron=require('node-cron'),path=require('path'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken');
const rateLimit=require('express-rate-limit');
let helmet; try{helmet=require('helmet');}catch(_){helmet=null;}
const {Client,LocalAuth,MessageMedia}=require('whatsapp-web.js');
const {query,queryOne,run,transaction}=require('./db/db');
const {authMiddleware,requireAdmin,SECRET}=require('./middleware/auth');
const {auditLog}=require('./middleware/audit');
const {getLicenseStatus, checkLicenseOnline, saveToken, licenseMiddleware} = require('./license');

const app=express(),server=http.createServer(app),io=new Server(server,{cors:{origin:'*'},pingInterval:10000,pingTimeout:5000});
// NO usar helmet en HTTP local — causa warnings de COOP/COEP
// Solo agregar headers básicos manualmente
app.use((req,res,next)=>{
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','SAMEORIGIN');
  next();
});
app.use(cors());app.use(express.json({limit:'50mb'}));

// Aplicar el middleware de licencias a todas las rutas de API
app.use('/api', licenseMiddleware);

const isPkg = typeof process.pkg !== 'undefined';
const publicFolder = isPkg
  ? path.join(path.dirname(process.execPath), 'frontend/public')
  : path.join(__dirname, '../frontend/public');
app.use(express.static(publicFolder));
app.get('/favicon.ico',(_,res)=>{res.setHeader('Content-Type','image/x-icon');res.send(Buffer.from('AAABAAEAAQEAAAEAIAAwAAAAFgAAACgAAAABAAAAAgAAAAEAIAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==','base64'));});
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:25*1024*1024}});

// Endpoints de la Licencia
app.get('/api/license/status', (req, res) => {
  res.json(getLicenseStatus());
});

app.post('/api/license/activate', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ error: 'Token requerido.' });
    }
    const success = await saveToken(token);
    const licStatus = getLicenseStatus();
    if (success) {
      io.emit('license_update', licStatus);
      res.json({ success: true, message: 'Licencia activada con éxito.', status: licStatus });
    } else {
      res.status(403).json({ success: false, message: licStatus.message, status: licStatus });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rate limiting
const loginLimiter=rateLimit({windowMs:15*60*1000,max:5,message:{error:'Demasiados intentos. Espera 15 min.'}});
const apiLimiter=rateLimit({windowMs:60*1000,max:300,message:{error:'Demasiadas peticiones.'}});
app.use('/api/auth/login',loginLimiter);
app.use('/api/',apiLimiter);

const WA={},WARMUP={},REFRESH_TOKENS=new Map();
const emit=(ev,data)=>io.emit(ev,data);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const APP_TIME_ZONE=process.env.APP_TIME_ZONE||'America/Lima';

function appSqlDate(value=new Date()){
  const date=value instanceof Date?value:new Date(value);
  const safe=Number.isNaN(date.getTime())?new Date():date;
  const parts=new Intl.DateTimeFormat('en-CA',{
    timeZone:APP_TIME_ZONE,
    year:'numeric',
    month:'2-digit',
    day:'2-digit',
    hour:'2-digit',
    minute:'2-digit',
    second:'2-digit',
    hour12:false
  }).formatToParts(safe).reduce((acc,part)=>{acc[part.type]=part.value;return acc;},{});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function whatsappSqlDate(msg){
  const stamp=Number(msg?.timestamp||0);
  return appSqlDate(stamp?new Date(stamp<1000000000000?stamp*1000:stamp):new Date());
}

async function emitChatsToAll(){
  try{
    // Todos los chats con actividad (task_id conocido o en contactos)
    const knownFilter=`(
      ch.task_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM wavesend.contactos ct WHERE ct.phone LIKE '%' || RIGHT(ch.phone,9))
      OR EXISTS (SELECT 1 FROM wavesend.task_logs tl WHERE tl.phone LIKE '%' || RIGHT(ch.phone,9) AND tl.status='sent')
    )`;
    const all=await query(`SELECT * FROM wavesend.v_chats_completo ch WHERE ${knownFilter} ORDER BY ch.last_at DESC NULLS LAST LIMIT 500`);
    const sockets=await io.fetchSockets();
    for(const s of sockets){
      if(!s.user)continue;
      // Admin recibe TODOS los chats siempre
      if(s.user.rol==='admin'){s.emit('chats_update',all);continue;}
      // Asesor: ve chats asignados directamente (respondieron)
      // También mantiene visibles chats de sus tareas con mensajes no leídos
      // Asesor SOLO ve chats que le fueron asignados directamente a él (assigned_to)
      // La asignación ocurre via round-robin cuando el contacto responde
      s.emit('chats_update',all.filter(c=> c.assigned_to===s.user.id));
    }
  }catch(e){console.error('emitChatsToAll:',e.message);}
}

function isSessAlive(id){const s=WA[id];return s&&!s.crashed&&!s.banned&&s.status==='connected';}

// ── Detectar restricción temporal de WhatsApp ────────────────────────
// WA puede restringir el login con mensajes como:
// 'Your account is temporarily blocked. Try again in X hours.'
// 'Too many attempts. Please wait X hours/minutes before trying again.'
// 'Your number was banned' (permanente)
function parseWARestriction(msg){
  if(!msg) return null;
  const m = String(msg).toLowerCase();
  // Patrones de restricción temporal
  const patterns = [
    // 'try again in 12 hours' / 'wait 24 hours'
    /(?:try again|wait)\s+(?:in\s+)?(\d+)\s*hours?/i,
    // 'blocked for 12 hours'
    /blocked\s+(?:for\s+)?(\d+)\s*hours?/i,
    // 'temporarily blocked.*12 hours'
    /temporarily\s+(?:blocked|restricted).*?(\d+)\s*hours?/i,
    // 'restricted for 24h'
    /restricted\s+(?:for\s+)?(\d+)\s*h(?:ours?)?/i,
    // 'you can login again in X hours'
    /(?:login|connect)\s+again\s+in\s+(\d+)\s*hours?/i,
    // 'wait X hours before'
    /wait\s+(\d+)\s*hours?\s+before/i,
  ];
  const patternsMin = [
    // 'try again in 30 minutes'
    /(?:try again|wait)\s+(?:in\s+)?(\d+)\s*min(?:utes?)?/i,
    /restricted\s+(?:for\s+)?(\d+)\s*min(?:utes?)?/i,
  ];
  for(const p of patterns){
    const match = String(msg).match(p);
    if(match){
      const hours = parseInt(match[1]);
      const until = new Date(Date.now() + hours*3600*1000);
      return { hours, minutes: null, until, reason: String(msg).slice(0,200) };
    }
  }
  for(const p of patternsMin){
    const match = String(msg).match(p);
    if(match){
      const minutes = parseInt(match[1]);
      const until = new Date(Date.now() + minutes*60*1000);
      return { hours: null, minutes, until, reason: String(msg).slice(0,200) };
    }
  }
  // Detectar restricción sin tiempo específico (asumir 24h)
  const isRestricted = [
    'temporarily blocked','temporarily restricted','temporarily suspended',
    'account has been suspended','cannot connect','login restricted',
    'rate-limited','rate limited','too many attempts',
  ].some(kw => m.includes(kw));
  if(isRestricted){
    const until = new Date(Date.now() + 24*3600*1000);
    return { hours: 24, minutes: null, until, reason: String(msg).slice(0,200) };
  }
  return null;
}

// Guardar restricción en BD y memoria
async function markSessionRestricted(sessionId, restriction){
  const untilIso = restriction.until.toISOString();
  const label = restriction.hours
    ? `${restriction.hours}h`
    : `${restriction.minutes}min`;
  WA[sessionId].status = 'restricted';
  WA[sessionId].restrictedUntil = restriction.until;
  WA[sessionId].restrictionReason = restriction.reason;
  await query(
    `UPDATE wavesend.wa_sessions SET status='restricted', restricted_until=$1, restriction_reason=$2, updated_at=NOW() WHERE id=$3`,
    [untilIso, restriction.reason, sessionId]
  ).catch(()=>{});
  await createAlert('ban',
    `⏳ Número restringido temporalmente: +${WA[sessionId]?.phoneNumber||'?'}`,
    `No se puede conectar por ${label}. Podrá intentarlo a las ${restriction.until.toLocaleTimeString('es',{hour:'2-digit',minute:'2-digit'})}. Razón: ${restriction.reason.slice(0,100)}`,
    sessionId
  );
  emit('session_restricted', {
    sessionId,
    until: untilIso,
    hours: restriction.hours,
    minutes: restriction.minutes,
    label,
    reason: restriction.reason,
  });
  emit('sessions_update', await getSessionsList());
  console.log(`⏳ [RESTRICCION] +${WA[sessionId]?.phoneNumber||'?'} bloqueado ${label} hasta ${restriction.until.toLocaleString()}`);
  // Auto-reintentar cuando expire la restricción
  const msUntil = restriction.until.getTime() - Date.now();
  if(msUntil > 0 && msUntil < 48*3600*1000){
    setTimeout(async()=>{
      if(WA[sessionId]?.status==='restricted'){
        console.log(`⏳ [RESTRICCION EXPIRADA] Reintentando +${WA[sessionId]?.phoneNumber||'?'}`);
        WA[sessionId].status='disconnected';
        WA[sessionId].restrictedUntil=null;
        await query(`UPDATE wavesend.wa_sessions SET status='disconnected', restricted_until=NULL WHERE id=$1`,[sessionId]).catch(()=>{});
        emit('sessions_update', await getSessionsList());
        scheduleAutoReconnect(sessionId);
      }
    }, msUntil + 5000); // 5s extra de margen
  }
}
function isPuppeteerError(err){const m=err?.message||String(err);return['Execution context was destroyed','Target closed','Session closed','Protocol error','detached Frame','Connection closed','WebSocket is not open','net::ERR_'].some(s=>m.includes(s));}

// ════════════════════════════════════════════════════════════════════
// MOTOR DE ENVÍO HUMANO v2
// ════════════════════════════════════════════════════════════════════

// ─── Caracteres invisibles + símbolo final rotativo ─────────────────
// Variaciones tipográficas sutiles para que los mensajes no sean idénticos
// IMPORTANTE: NO usar chars invisibles (U+200B, FEFF etc.) — WA los detecta
// como señal de spam automatizado. Usar solo variaciones de espaciado/puntuación.
const END_VARIANTS=[
  '',        // sin sufijo (30% del tiempo)
  ' ',       // espacio final
  '.',       // punto
  ' .',      // espacio + punto
  ',',       // coma (raro pero humano)
  '!',       // énfasis
  ' !',
  '...',
  ' ...',
  '?',
];

// Sustituciones tipográficas en el cuerpo — solo se aplican aleatoriamente
// Cambian caracteres comunes por equivalentes Unicode similares
const TYPO_SUBS = [
  [/a/g, 'а'],  // Cyrillic 'a' — idéntico visualmente, diferente byte
  [/e/g, 'е'],  // Cyrillic 'e'
  [/o/g, 'о'],  // Cyrillic 'o'
];

function humanizeMsg(text, index=0){
  if(!text||!text.trim())return text;
  try{
    let base=text.trimEnd();

    // 1. Aplicar sustitución tipográfica EN UNA sola palabra aleatoria
    // (no en todo el texto — muy obvio si todas las 'a' son cyrílicas)
    if(Math.random()<0.4){ // 40% de mensajes tienen sustitución
      const words=base.split(' ');
      if(words.length>2){
        const wi=1+Math.floor(Math.random()*(words.length-2)); // no primera ni última
        const sub=TYPO_SUBS[Math.floor(Math.random()*TYPO_SUBS.length)];
        // Solo sustituir la primera ocurrencia en esa palabra
        words[wi]=words[wi].replace(sub[0],sub[1]);
        base=words.join(' ');
      }
    }

    // 2. Sufijo variable (no determinista por índice, sino aleatorio)
    const endsStrong=/[!?。！？]$/.test(base);
    if(!endsStrong){
      const suf=END_VARIANTS[Math.floor(Math.random()*END_VARIANTS.length)];
      base=base+suf;
    }

    return base;
  }catch(_){ return text; }
}

// ─── Delay logarítmico tipo humano ───────────────────────────────────
// Distribución logarítmica: la mayoría rápido, pero con picos ocasionales
// (simula que a veces el humano se detiene, responde otro mensaje, etc.)
function randomDelay(baseMs){
  // Patrón humano realista:
  // 70% del tiempo: delay normal con jitter moderado (0.7x-1.4x)
  // 20% del tiempo: pausa corta extra (1.5x-2.5x) — "pensé un segundo"
  // 10% del tiempo: pausa larga (3x-6x) — "me distraje un momento"
  const r = Math.random();
  let multiplier;
  if(r < 0.70){
    multiplier = 0.7 + Math.random() * 0.7;       // 0.7 - 1.4x
  } else if(r < 0.90){
    multiplier = 1.5 + Math.random() * 1.0;       // 1.5 - 2.5x
  } else {
    multiplier = 3.0 + Math.random() * 3.0;       // 3.0 - 6.0x
  }
  return Math.round(baseMs * multiplier);
}

// ─── Límite diario y por hora por sesión ─────────────────────────────
// Contador en memoria: { sessionId: { date:'YYYY-MM-DD', day:0, hour:0, hourKey:'YYYY-MM-DD-HH' } }
const SESSION_COUNTERS={};
const DAILY_LIMIT_DEFAULT=200;   // mensajes máx por día por número
const HOURLY_LIMIT_DEFAULT=40;   // mensajes máx por hora por número

function getSessCounter(sessionId){
  const now=new Date();
  const dateKey=now.toISOString().slice(0,10);           // 'YYYY-MM-DD'
  const hourKey=now.toISOString().slice(0,13);           // 'YYYY-MM-DDTHH'
  if(!SESSION_COUNTERS[sessionId])SESSION_COUNTERS[sessionId]={date:'',day:0,hour:0,hourKey:''};
  const c=SESSION_COUNTERS[sessionId];
  if(c.date!==dateKey){c.date=dateKey;c.day=0;}          // resetear al día siguiente
  if(c.hourKey!==hourKey){c.hourKey=hourKey;c.hour=0;}   // resetear cada hora
  return c;
}

function checkLimits(sessionId,cfg={}){
  const c=getSessCounter(sessionId);
  const dayLimit=cfg.dailyLimit||DAILY_LIMIT_DEFAULT;
  const hrLimit =cfg.hourlyLimit||HOURLY_LIMIT_DEFAULT;
  if(c.day>=dayLimit) return{blocked:true,reason:`Límite diario alcanzado (${dayLimit} msgs/día). Continúa mañana.`};
  if(c.hour>=hrLimit) return{blocked:true,reason:`Límite por hora alcanzado (${hrLimit} msgs/hora). Espera la siguiente hora.`};
  return{blocked:false};
}

function incrementCounter(sessionId){
  const c=getSessCounter(sessionId);
  c.day++;c.hour++;
}

// ─── Horario de envío permitido ───────────────────────────────────────
// Solo enviar entre horas configuradas (ej. 8am–9pm)
function isWithinSendingHours(cfg={}){
  const startHour=cfg.startHour??8;   // default: 8am
  const endHour  =cfg.endHour  ??19;  // default: 7pm
  const h=new Date().getHours();
  return h>=startHour&&h<endHour;
}

// ─── Variación del delay según hora del día ───────────────────────────
// Más lento en las primeras horas (8-10am) y al final del día (6-7pm)
// Velocidad normal en horario pico (10am-5pm)
function getHourMultiplier(){
  const h=new Date().getHours();
  if(h>=8  &&h<10) return 1.6;   // mañana temprano: 60% más lento
  if(h>=10 &&h<17) return 1.0;   // horario pico: velocidad normal
  if(h>=17 &&h<18) return 1.3;   // tarde: 30% más lento
  if(h>=18 &&h<19) return 1.8;   // última hora: 80% más lento
  return 1.0;                     // fuera de horario (no debería llegar aquí)
}

// ─── Pausa nocturna real con reanudación a las 8am ───────────────────
// Marca la tarea como 'sleeping', espera en chunks de 60s chequeando
// si fue detenida. Al llegar las 8am cambia a 'running' y continúa.
async function sleepUntilMorning(cfg={},taskId=null){
  const startH=cfg.startHour??8;
  const endH  =cfg.endHour  ??19;
  const now=new Date();
  // Calcular próximo startH:00 (puede ser mañana)
  const next=new Date(now);
  if(now.getHours()>=endH){
    // Ya pasó la hora de corte: despertar mañana a startH:00
    next.setDate(next.getDate()+1);
  }
  next.setHours(startH,0,0,0);
  const waitMs=Math.max(0,next-now);
  const waitMin=Math.round(waitMs/60000);
  const waitH=Math.round(waitMs/3600000*10)/10;
  console.log(`🌙 [Horario] Fuera de horario (${now.getHours()}:00). Pausando hasta las ${startH}:00 (${waitH}h)`);
  // Marcar tarea como sleeping en BD
  if(taskId){
    const wakeAt=next.toISOString();
    await query(
      "UPDATE wavesend.tasks SET status='sleeping',error_msg=$1 WHERE id=$2",
      [`⏸ Pausa nocturna. Reanuda a las ${startH}:00 (${waitMin} min)`, taskId]
    ).catch(()=>{});
    emit('task_update',{id:taskId,status:'sleeping',wakeAt,reason:`Fuera de horario. Reanuda a las ${startH}:00`});
    emit('task_block_tick',{id:taskId,remaining:Math.ceil(waitMs/1000)});
  }
  // Esperar en chunks de 60s, chequeando si fue detenida manualmente
  let elapsed=0;
  while(elapsed<waitMs){
    await sleep(Math.min(60000,waitMs-elapsed));
    elapsed+=60000;
    if(taskId){
      const cur=await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1',[taskId]).catch(()=>null);
      if(cur?.status==='stopped')return false;   // detenida manualmente → salir
      // Emitir countdown cada minuto
      const remaining=Math.max(0,waitMs-elapsed);
      emit('task_block_tick',{id:taskId,remaining:Math.ceil(remaining/1000)});
    }
    if(new Date()>=next)break; // hora de despertar
  }
  // Reactivar tarea
  if(taskId){
    await query(
      "UPDATE wavesend.tasks SET status='running',error_msg=NULL WHERE id=$1",[taskId]
    ).catch(()=>{});
    emit('task_update',{id:taskId,status:'running',reason:`Reanudando a las ${startH}:00`});
    console.log(`☀️  [Horario] Reanudando tarea ${taskId} a las ${startH}:00`);
  }
  return true;
}

// ─── Cooldown progresivo por errores consecutivos ─────────────────────
const SESS_ERROR_STREAK={}; // sessionId → número de errores consecutivos
// ─── Cooldown por spam/blocked: pausa larga en lugar de detener ───────
const SESS_SPAM_COOLDOWN={}; // sessionId → timestamp hasta el que no enviar

function recordSendError(sessionId){
  SESS_ERROR_STREAK[sessionId]=(SESS_ERROR_STREAK[sessionId]||0)+1;
}
function recordSendOk(sessionId){
  SESS_ERROR_STREAK[sessionId]=0;
}
async function applyCooldownIfNeeded(sessionId){
  // ── Cooldown por spam activo ──────────────────────────────────────
  const spamUntil=SESS_SPAM_COOLDOWN[sessionId];
  if(spamUntil&&Date.now()<spamUntil){
    const remaining=Math.ceil((spamUntil-Date.now())/1000);
    console.log(`🚫 [AntiSpam] +${WA[sessionId]?.phoneNumber||sessionId} en cooldown por spam — ${remaining}s restantes`);
    emit('session_status',{sessionId,status:'spam_cooldown',remaining});
    await sleep(Math.min(30000,spamUntil-Date.now())); // esperar en chunks de 30s
    return;
  }
  // ── Cooldown progresivo por errores consecutivos ──────────────────
  const streak=SESS_ERROR_STREAK[sessionId]||0;
  if(streak<=0)return;
  // 1 error: 8s | 2: 20s | 3: 60s | 4: 3min | 5+: 8min
  const extra=[0,8000,20000,60000,180000,480000];
  const wait=extra[Math.min(streak,extra.length-1)];
  if(wait>0){
    console.log(`⚠️  [Cooldown] +${WA[sessionId]?.phoneNumber||sessionId} — ${streak} errores seguidos → pausa ${wait/1000}s`);
    await sleep(wait);
  }
}

// Activar cooldown largo por detección de spam (30-60 min, no detiene la tarea)
function triggerSpamCooldown(sessionId){
  const minMs=30*60*1000; // 30 min
  const maxMs=60*60*1000; // 60 min
  const cooldownMs=minMs+Math.random()*(maxMs-minMs);
  SESS_SPAM_COOLDOWN[sessionId]=Date.now()+cooldownMs;
  const mins=Math.round(cooldownMs/60000);
  console.log(`🚫 [AntiSpam] +${WA[sessionId]?.phoneNumber||sessionId} — Cooldown por spam: ${mins} min`);
  emit('session_status',{sessionId,status:'spam_cooldown',cooldownMin:mins});
  createAlert('ban',
    `⚠️ Posible spam detectado: +${WA[sessionId]?.phoneNumber||'?'}`,
    `Pausa automática de ${mins} minutos. La tarea continúa después.`,
    sessionId
  ).catch(()=>{});
}

// ─── Typing simulado antes de enviar ─────────────────────────────────
// Activa el estado "escribiendo..." durante un tiempo proporcional al mensaje
// Aproximadamente 60ms por carácter con variación ±30%, máximo 8 segundos
async function simulateTyping(client, chatId, msgLength){
  // Simular tiempo de escritura humana con distribución exponencial
  // Humanos no escriben a velocidad constante: hay pausas, correcciones, etc.
  // Distribución: mayoría rápido (1-3s), ocasionalmente lento (4-7s)
  const baseMs = Math.min(msgLength * 40, 4000);
  // Exponential jitter: e^(random*1.5) da distribución más humana que uniforme
  const expJitter = Math.exp(Math.random() * 1.2) / Math.exp(0.6); // normalizado ~1.0 promedio
  const typingTime = Math.max(800, Math.round(baseMs * expJitter));
  await sleep(typingTime);
}

// ─── Pausa larga aleatoria cada N mensajes ────────────────────────────
// Simula que el humano se tomó un descanso
async function maybeLongPause(index, cfg={}){
  const every=cfg.longPauseEvery||25;
  const minMs=(cfg.longPauseMin||10)*1000;
  const maxMs=(cfg.longPauseMax||90)*1000;

  // ── Pausa determinista con jitter en el trigger ──────────────────
  // En vez de pausar exactamente cada N msgs, pausar en un rango [N-3, N+3]
  // para que el patrón no sea predecible
  const jitterEvery = every + Math.floor(Math.random()*7) - 3; // ±3 msgs
  if(index>0 && index%jitterEvery===0){
    const wait=minMs+Math.random()*(maxMs-minMs);
    console.log(`☕ [Pausa larga] ${Math.round(wait/1000)}s en msg #${index}`);
    await sleep(wait);
    return;
  }

  // ── Micro-pausa aleatoria extra (5% de probabilidad) ────────────
  // Simula que el usuario pausó por unos segundos sin motivo
  if(Math.random()<0.05){
    const microWait = 3000 + Math.random()*12000; // 3-15s extra
    await sleep(microWait);
  }
}

// ─── Auto-reconexión de sesiones ─────────────────────────────────────────────
const AUTO_RECONNECT={}; // sessionId → { attempts, timer }
const MAX_RECONNECT_ATTEMPTS=3;
const RECONNECT_INTERVAL_MS=5*60*1000; // 5 minutos

function scheduleAutoReconnect(sessionId){
  if(AUTO_RECONNECT[sessionId]?.timer)return; // ya programado
  const info=WA[sessionId];
  if(!info||info.banned||info.crashed)return; // no reconectar si está baneado
  const attempts=(AUTO_RECONNECT[sessionId]?.attempts||0);
  if(attempts>=MAX_RECONNECT_ATTEMPTS){
    console.log(`[AutoReconnect] +${info?.phoneNumber||sessionId} — máx intentos (${MAX_RECONNECT_ATTEMPTS}) alcanzados`);
    delete AUTO_RECONNECT[sessionId];
    return;
  }
  console.log(`[AutoReconnect] +${info?.phoneNumber||sessionId} — intento ${attempts+1}/${MAX_RECONNECT_ATTEMPTS} en ${RECONNECT_INTERVAL_MS/60000} min`);
  AUTO_RECONNECT[sessionId]={attempts:attempts+1,timer:setTimeout(async()=>{
    delete AUTO_RECONNECT[sessionId];
    const sess=WA[sessionId];
    if(!sess||sess.status==='connected')return; // ya reconectado
    console.log(`[AutoReconnect] Reconectando +${sess?.phoneNumber||sessionId}...`);
    try{
      const row=await queryOne('SELECT phone_number FROM wavesend.wa_sessions WHERE id=$1',[sessionId]);
      if(!row?.phone_number){console.log(`[AutoReconnect] Sin phone_number guardado, omitiendo`);return;}
      createWASession(sessionId);
      emit('session_status',{sessionId,status:'initializing',auto_reconnect:true});
    }catch(e){console.error(`[AutoReconnect] Error:`,e.message);}
  },RECONNECT_INTERVAL_MS)};
}

function personalizeMsg(tpl,row){return tpl.replace(/\{(\w+)\}/g,(_,k)=>row[k]!==undefined?row[k]:`{${k}}`);}
function applyFilters(rows,filters=[]){
  if(!filters.length)return rows;
  return rows.filter(row=>filters.every(f=>{
    const val=String(row[f.column]||'').toLowerCase();
    const fv=String(f.value||'').toLowerCase();
    if(f.op==='eq')return val===fv;
    if(f.op==='neq')return val!==fv;
    if(f.op==='in'){
      // Split by whitespace or commas, trim, filter empty, match any
      const list=fv.split(/[\s,;]+/).map(v=>v.trim()).filter(Boolean);
      if(!list.length)return true;
      return list.some(v=>val===v||val.endsWith(v)||val.includes(v));
    }
    if(f.op==='contains')return val.includes(fv);
    if(f.op==='starts')return val.startsWith(fv);
    if(f.op==='ends')return val.endsWith(fv);
    if(f.op==='gt')return parseFloat(val)>parseFloat(fv);
    if(f.op==='lt')return parseFloat(val)<parseFloat(fv);
    return true;
  }));
}
async function findClientData(phone){
  const bare=String(phone).replace(/\D/g,'');
  if(!bare||bare.length<7)return null;
  // Buscar por últimos 9, 10 y 11 dígitos para tolerar diferencias de código de país
  const last9=bare.slice(-9);
  const last10=bare.slice(-10);
  const last11=bare.slice(-11);
  // 1. CRM — buscar por variantes de número (exacto primero, luego sufijos)
  const c=await queryOne(
    `SELECT *,custom_data FROM wavesend.contactos
     WHERE phone=$1 OR phone LIKE $2 OR phone LIKE $3 OR phone LIKE $4
     ORDER BY (CASE WHEN phone=$1 THEN 0 WHEN phone LIKE $4 THEN 1 WHEN phone LIKE $3 THEN 2 ELSE 3 END)
     LIMIT 1`,
    [bare, `%${last9}`, `%${last10}`, `%${last11}`]
  );
  if(c)return{dbName:'CRM',data:{...c,...(c.custom_data||{})}};
  // 2. Bases de datos subidas — normalizar número de ambos lados
  const dbs=await query('SELECT name,rows FROM wavesend.databases');
  for(const db of dbs){
    for(const row of(db.rows||[])){
      const rp=String(row.telefono||row.phone||row.numero||row.number||row.tel||'').replace(/\D/g,'');
      if(!rp||rp.length<7)continue;
      // Match exacto O sufijo de 9 dígitos coincide en AMBOS sentidos
      if(rp===bare||rp.endsWith(last9)||bare.endsWith(rp.slice(-9)))
        return{dbName:db.name,data:row};
    }
  }
  // 3. Buscar en task_logs — si alguna vez le enviamos un mensaje, es nuestro contacto
  const tlog=await queryOne(
    `SELECT tl.phone,tl.name,t.name AS task_name FROM wavesend.task_logs tl
     JOIN wavesend.tasks t ON t.id=tl.task_id
     WHERE (tl.phone LIKE $1 OR tl.phone LIKE $2 OR tl.phone=$3) AND tl.status='sent'
     LIMIT 1`,
    [`%${last9}`, `%${last10}`, bare]
  );
  if(tlog)return{dbName:'Campaña: '+(tlog.task_name||'?'),data:{phone:tlog.phone,nombre:tlog.name||null}};
  return null;
}
async function getSessionsList(){
  const rows=await query('SELECT id,phone_number,wa_name,alias,status,msg_count,restricted_until,restriction_reason FROM wavesend.wa_sessions ORDER BY created_at DESC');
  // Real total sent messages per session (task campaigns + manual replies)
  // This gives the true warmup health picture even for pre-existing numbers
  const sentPerSession=await query(`
    SELECT t.session_id, COUNT(tl.id) AS sent
    FROM wavesend.task_logs tl
    JOIN wavesend.tasks t ON t.id=tl.task_id
    WHERE tl.status='sent'
    GROUP BY t.session_id
  `).catch(()=>[]);
  const sentMap={};
  sentPerSession.forEach(r=>{ sentMap[r.session_id]=parseInt(r.sent||0); });
  return rows.map(r=>({
    id:r.id,
    phoneNumber:r.phone_number||WA[r.id]?.phoneNumber,
    name:r.wa_name||WA[r.id]?.name,
    alias:r.alias||WA[r.id]?.alias||null,
    status:WA[r.id]?.status||r.status,
    msgCount:r.msg_count,
    // realMsgCount = counter from DB (includes warmup + tasks) OR task_logs count, whichever is higher
    realMsgCount:Math.max(r.msg_count||0, sentMap[r.id]||0),
    banned:WA[r.id]?.banned||r.status==='banned'||false,
    restricted:r.status==='restricted'||false,
    restrictedUntil:r.restricted_until||WA[r.id]?.restrictedUntil||null,
    restrictionReason:r.restriction_reason||WA[r.id]?.restrictionReason||null,
    crashed:WA[r.id]?.crashed||r.status==='crashed'||false,
  }));
}
async function createAlert(tipo,titulo,descripcion='',sessionId=null){
  await query('INSERT INTO wavesend.alertas (tipo,titulo,descripcion,session_id) VALUES ($1,$2,$3,$4)',[tipo,titulo,descripcion,sessionId]);
  emit('alerts_update',await query('SELECT * FROM wavesend.alertas WHERE leida=false ORDER BY created_at DESC LIMIT 20'));
}
async function stopTasksForSession(sessionId,reason){
  try{
    const running=await query("SELECT id,name FROM wavesend.tasks WHERE session_id=$1 AND status IN ('running','paused','blocked')",[sessionId]);
    for(const t of running){
      const msg=reason==='banned'?'⛔ Detenida: número baneado':reason==='crashed'?'⛔ Detenida: contexto destruido':'📵 Detenida: sesión desconectada';
      await query("UPDATE wavesend.tasks SET status='stopped',error_msg=$1,completed_at=NOW() WHERE id=$2",[msg,t.id]);
      emit('task_done',{id:t.id,status:'stopped',reason:msg});
    }
    if(running.length)emit('tasks_update',await query('SELECT * FROM wavesend.v_task_stats ORDER BY created_at DESC'));
  }catch(e){console.error('stopTasksForSession:',e.message);}
}
async function assignChatRoundRobin(chatId,taskId){
  if(!taskId)return null;
  const a=await query('SELECT ta.usuario_id,ta.chat_count FROM wavesend.task_assignments ta JOIN wavesend.usuarios u ON u.id=ta.usuario_id WHERE ta.task_id=$1 ORDER BY ta.chat_count ASC,ta.created_at ASC LIMIT 1',[taskId]);
  if(!a.length)return null;
  await query('UPDATE wavesend.chats SET assigned_to=$1 WHERE id=$2',[a[0].usuario_id,chatId]);
  await query('UPDATE wavesend.task_assignments SET chat_count=chat_count+1 WHERE task_id=$1 AND usuario_id=$2',[taskId,a[0].usuario_id]);
  return a[0];
}

function getChromePath() {
  const fs = require('fs');
  const path = require('path');
  const paths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || 'C:\\Users\\Default\\AppData\\Local', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || 'C:\\Users\\Default\\AppData\\Local', 'Microsoft\\Edge\\Application\\msedge.exe')
  ];
  for (const p of paths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// ── WA Session ──────────────────────────────────────────
function createWASession(sessionId){
  if(WA[sessionId]){try{WA[sessionId].client.destroy();}catch(_){}}
  const isPkg = typeof process.pkg !== 'undefined';
  const authDataFolder = isPkg ? path.dirname(process.execPath) : __dirname;
  const authDataPath = path.join(authDataFolder, '.wwebjs_auth');
  
  const puppeteerConfig = {
    headless: true,
    timeout: 60000,
    args: ['--no-sandbox','--disable-setuid-sandbox','--disable-dev-shm-usage','--disable-accelerated-2d-canvas','--no-first-run','--disable-gpu','--disable-extensions','--disable-background-networking','--disable-default-apps','--disable-sync','--disable-translate','--disable-hang-monitor','--disable-prompt-on-repost','--disable-client-side-phishing-detection','--mute-audio','--no-default-browser-check','--password-store=basic']
  };
  const chromePath = getChromePath();
  if (chromePath) {
    puppeteerConfig.executablePath = chromePath;
    console.log(`[WA] Usando navegador local: ${chromePath}`);
  } else {
    console.warn(`⚠️  [WA] No se encontró Google Chrome o Edge en las rutas estándar.`);
  }

  const client=new Client({authStrategy:new LocalAuth({clientId:sessionId,dataPath:authDataPath}),puppeteer:puppeteerConfig});
  WA[sessionId]={client,status:'initializing',phoneNumber:null,name:null,alias:null,banned:false,crashed:false,qr:null};
  // Contador de QR generados para esta sesión (resetea en ready)
  WA[sessionId]._qrCount = 0;
  client.on('qr',async qr=>{
    WA[sessionId]._qrCount = (WA[sessionId]._qrCount||0)+1;
    // Si el QR se regenera demasiadas veces, hay problema con LocalAuth o el número está restringido
    if(WA[sessionId]._qrCount === 6){
      console.warn(`⚠️  [QR LOOP] Sesión ${sessionId} generó 6 QRs — borrando datos corruptos para forzar re-auth limpio...`);
      const sessionPath = path.join(authDataPath,`session-${sessionId}`);
      try{
        const fs=require('fs');
        if(fs.existsSync(sessionPath)){
          fs.rmSync(sessionPath,{recursive:true,force:true});
          console.log('\uD83D\uDDD1\uFE0F  Sesión '+sessionId.slice(0,8)+' — datos eliminados. Reconecta manualmente desde Cuentas WSP.');
        }
      }catch(eClean){ console.warn('No se pudo limpiar sesión:',eClean.message); }
      try{
        WA[sessionId].status='disconnected';
        await query("UPDATE wavesend.wa_sessions SET status='disconnected' WHERE id=$1",[sessionId]);
        emit('session_status',{sessionId,status:'disconnected',reason:'qr_loop'});
      }catch(_){}
    }
    const img=await QRCode.toDataURL(qr);
    WA[sessionId].qr=img;
    WA[sessionId].status='qr_ready';
    await query("UPDATE wavesend.wa_sessions SET status='qr_ready' WHERE id=$1",[sessionId]);
    io.emit('session_qr',{sessionId,qr:img,attempt:WA[sessionId]._qrCount});
    io.emit('session_status',{sessionId,status:'qr_ready'});
    const phone=WA[sessionId]?.phoneNumber||sessionId.slice(0,8);
    console.log(`📱 QR #${WA[sessionId]._qrCount}: ${phone}`);
  });
  client.on('loading_screen',pct=>emit('session_loading',{sessionId,pct}));
  client.on('authenticated',async()=>{WA[sessionId].status='authenticated';await query("UPDATE wavesend.wa_sessions SET status='authenticated' WHERE id=$1",[sessionId]);emit('session_status',{sessionId,status:'authenticated'});});
  client.on('auth_failure',async msg=>{
    const restriction = parseWARestriction(msg);
    if(restriction){
      // Restricción temporal — NO es ban permanente
      await markSessionRestricted(sessionId, restriction);
      console.log(`⏳ auth_failure con restricción temporal: ${restriction.reason?.slice(0,80)}`);
    } else if(msg&&(msg.includes('banned')||msg.includes('BANNED')||msg.includes('banned from'))){
      // Ban permanente
      WA[sessionId].status='banned'; WA[sessionId].banned=true;
      await query("UPDATE wavesend.wa_sessions SET status='banned' WHERE id=$1",[sessionId]);
      emit('session_status',{sessionId,status:'banned',error:msg});
      await createAlert('ban',`⛔ Cuenta BANEADA: +${WA[sessionId].phoneNumber||'?'}`,msg,sessionId);
    } else {
      WA[sessionId].status='auth_failure';
      await query("UPDATE wavesend.wa_sessions SET status='auth_failure' WHERE id=$1",[sessionId]);
      emit('session_status',{sessionId,status:'auth_failure',error:msg});
    }
  });
  client.on('ready',async()=>{
    const info=client.info;
    WA[sessionId].status='connected';
    WA[sessionId].phoneNumber=info.wid.user;
    WA[sessionId].name=info.pushname;
    WA[sessionId].banned=false;
    WA[sessionId].crashed=false;
    WA[sessionId]._qrCount=0; // resetear contador QR al conectar exitosamente
    // Cargar alias guardado en BD si no está en memoria
    if(!WA[sessionId].alias){
      const row=await queryOne('SELECT alias FROM wavesend.wa_sessions WHERE id=$1',[sessionId]).catch(()=>null);
      if(row?.alias)WA[sessionId].alias=row.alias;
    }
    await query('UPDATE wavesend.wa_sessions SET status=\'connected\',phone_number=$1,wa_name=$2,updated_at=NOW() WHERE id=$3',[info.wid.user,info.pushname,sessionId]);
    emit('session_ready',{sessionId,phoneNumber:info.wid.user,name:info.pushname,alias:WA[sessionId].alias});
    emit('sessions_update',await getSessionsList());
    console.log(`✅ WA Ready: +${info.wid.user}${WA[sessionId].alias?' ('+WA[sessionId].alias+')':''}`);
  });
  client.on('disconnected',async reason=>{
    // Chequear si el motivo de desconexión contiene una restricción temporal
    const restriction = parseWARestriction(reason);
    if(restriction){
      await markSessionRestricted(sessionId, restriction);
      await stopTasksForSession(sessionId,'restricted');
      stopWarmupSession(sessionId);
      return;
    }
    WA[sessionId].status='disconnected';
    const isBan=reason==='UNPAIRED'||reason==='CONFLICT'||reason==='BANNED';
    if(isBan)WA[sessionId].banned=true;
    await query(`UPDATE wavesend.wa_sessions SET status='${isBan?'banned':'disconnected'}',updated_at=NOW() WHERE id=$1`,[sessionId]);
    emit('session_status',{sessionId,status:isBan?'banned':'disconnected',reason});
    emit('sessions_update',await getSessionsList());
    if(isBan)await createAlert('ban',`⛔ Cuenta BANEADA: +${WA[sessionId].phoneNumber||'?'}`,`Razón: ${reason}`,sessionId);
    else{
      await createAlert('disconnect',`📵 Sesión desconectada: +${WA[sessionId].phoneNumber||'?'}`,`Razón: ${reason}`,sessionId);
      // Auto-reconexión solo si NO es ban
      scheduleAutoReconnect(sessionId);
    }
    await stopTasksForSession(sessionId,isBan?'banned':'disconnected');
    stopWarmupSession(sessionId);
  });
  client.on('message',async msg=>{
    if(msg.fromMe)return;
    if(msg.from.includes('@g.us'))return;

    // ── Extraer número real de WhatsApp ─────────────────────────────
    // whatsapp-web.js a veces entrega números con prefijos extra (bug conocido).
    // El número real del cliente siempre está en los últimos 9 dígitos del JID.
    const rawPhone=msg.from.replace('@c.us','').replace(/\D/g,'');
    if(!rawPhone||rawPhone.length<7)return;

    // WhatsApp a veces distorsiona el número con prefijos aleatorios.
    // Usamos el número tal como llega, pero buscamos por últimos 9 dígitos
    // para encontrar el contacto aunque el prefijo sea diferente.
    const phone=rawPhone;
    const last9=phone.slice(-9);
    const last10=phone.slice(-10);

    // Longitud máxima permisiva: algunos números internacionales llegan con
    // prefijos extra — no rechazarlos, dejar que el filtro de BD lo maneje
    if(phone.length>20)return;

    try{
      const messageCreatedAt=whatsappSqlDate(msg);
      console.log(`[MSG RAW] +${phone} (last9:${last9}) => "${(msg.body||'(media)').slice(0,40)}" sesion:${sessionId}`);

      // ── Obtener número real desde WhatsApp (puede estar distorsionado en msg.from) ──
      const contact=await msg.getContact().catch(()=>null);
      const waRealPhone=(contact?.number||'').replace(/\D/g,'');
      // Calcular sufijos para ambas variantes: la del JID y la real de WA
      const realLast9 =waRealPhone.length>=9 ?waRealPhone.slice(-9) :last9;
      const realLast10=waRealPhone.length>=10?waRealPhone.slice(-10):last10;

      // ── Buscar en task_logs si este número recibió un mensaje de alguna tarea ──
      // Buscar por ambos sufijos: el del JID distorsionado y el número real de WA
      const tl=await queryOne(
        `SELECT tl.task_id, tl.phone, ta.usuario_id
         FROM wavesend.task_logs tl
         JOIN wavesend.task_assignments ta ON ta.task_id=tl.task_id
         WHERE tl.status='sent'
           AND (
             tl.phone LIKE $1 OR tl.phone LIKE $2
             OR tl.phone LIKE $3 OR tl.phone LIKE $4
           )
         ORDER BY tl.created_at DESC LIMIT 1`,
        ['%'+last9, '%'+last10, '%'+realLast9, '%'+realLast10]
      );

      // ── Usar número real de WA si está disponible y es distinto al JID ──
      const canonPhone=waRealPhone&&waRealPhone.length>=7?waRealPhone:phone;
      if(canonPhone!==phone){
        console.log(`[MSG] Número corregido: JID=${phone} -> WA real=${canonPhone}`);
      }

      // ── Buscar en bases de datos / CRM por el número real ─────────
      const ci=await findClientData(canonPhone)||await findClientData(phone);

      // Solo aceptar mensajes de números a los que se les envió algo o están en BD
      if(!ci && !tl){
        console.log(`[MSG IGNORADO] +${phone} real=${canonPhone} no esta en BD ni en historial de envios`);
        return;
      }

      // ── Buscar chat existente SOLO en la misma sesión usando número real ──
      // NO reutilizar chats de otras sesiones: si responde desde otra sesión = chat nuevo
      let existingChat=await queryOne(
        `SELECT id,phone,session_id FROM wavesend.chats
         WHERE (phone=$1 OR phone LIKE $2 OR phone LIKE $3 OR phone LIKE $4 OR phone LIKE $5)
         AND session_id=$6
         LIMIT 1`,
        [canonPhone, '%'+last9, '%'+last10, '%'+realLast9, '%'+realLast10, sessionId]
      );

      console.log(`[MSG ACEPTADO] +${phone} real=${canonPhone} | db:${ci?.dbName||'ninguno'} | chatPrevio:${existingChat?.id||'ninguno'} | tarea:${tl?.task_id||'ninguno'} | asesor:${tl?.usuario_id||'ninguno'}`);

      // ── Upsert contacto en CRM ─────────────────────────────────────
      if(ci&&ci.data){
        // Usar el número canónico guardado en la BD, no el distorsionado
        const canonPhone=ci.data.phone||ci.data.telefono||phone;
        const savePhone=String(canonPhone).replace(/\D/g,'')||phone;
        await query(
          `INSERT INTO wavesend.contactos (phone,nombre,email,empresa,dni,ciudad,custom_data)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (phone) DO UPDATE SET
             nombre=COALESCE(EXCLUDED.nombre,wavesend.contactos.nombre),
             custom_data=EXCLUDED.custom_data,
             updated_at=NOW()`,
          [savePhone,
           ci.data.nombre||ci.data.name||null,
           ci.data.email||null,
           ci.data.empresa||null,
           ci.data.dni||null,
           ci.data.ciudad||null,
           JSON.stringify(ci.data)]
        );
      }

      // ── Nombre del contacto ────────────────────────────────────────
      const waName=contact?.pushname||contact?.name||null;
      const dbName=ci?.data?.nombre||ci?.data?.name||null;

      // ── Número canónico para guardar en chat ──────────────────────
      // Si ya existe un chat con un número conocido, mantenerlo
      // Si el número llega distorsionado, usar el del chat existente si lo hay
      const chatPhone=existingChat?.phone||canonPhone;

      let chat=existingChat?await queryOne('SELECT * FROM wavesend.chats WHERE id=$1',[existingChat.id]):null;

      if(!chat){
        // Nuevo chat — insertar primero SIN assigned_to, luego aplicar round-robin
        const tid=tl?.task_id||null;
        const chatName=dbName||waName||chatPhone;
        console.log(`[MSG NUEVO CHAT] phone=${chatPhone} taskId=${tid||'ninguno'} name="${chatName}"`);
        const rows=await query(
          `INSERT INTO wavesend.chats
             (session_id,sender_phone,phone,name,wa_name,client_data,db_name,last_msg,last_at,task_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [sessionId,
           WA[sessionId]?.phoneNumber||null,
           chatPhone,
           chatName,
           waName,
           JSON.stringify(ci?.data||{}),
           ci?.dbName||null,
           msg.body,
           messageCreatedAt,
           tid]
        );
        chat=rows[0];
        // ── Round-robin: asignar al asesor que toca en turno ─────
        if(tid){
          const asig=await assignChatRoundRobin(chat.id, tid);
          if(asig){
            chat.assigned_to=asig.usuario_id;
            console.log(`[MSG] Chat nuevo ${chat.id} → round-robin → asesor ${asig.usuario_id}`);
          } else {
            console.log(`[MSG] Chat nuevo ${chat.id} sin asesores asignados a tarea ${tid}`);
          }
        }
      }else{
        // Chat existente — actualizar
        const currentName=chat.name||'';
        const isJustNumber=/^\+?\d+$/.test(currentName.replace(/\s/g,''));
        const newName=dbName||(isJustNumber?(waName||currentName):currentName);

        // ── Asignación de chat existente ─────────────────────────────────
        // Si ya tiene asesor asignado: respetar (no reasignar en cada mensaje)
        // Si NO tiene asesor y tiene task_id: aplicar round-robin al primer respuesta
        let assignedTo=chat.assigned_to||null;
        if(!chat.assigned_to && chat.task_id){
          const asig=await assignChatRoundRobin(chat.id, chat.task_id);
          if(asig){
            assignedTo=asig.usuario_id;
            console.log(`[MSG] Chat existente ${chat.id} sin asesor → round-robin → asesor ${assignedTo}`);
          }
        } else if(chat.assigned_to){
          console.log(`[MSG] Chat ${chat.id} ya asignado a ${chat.assigned_to}, manteniendo`);
        }

        // Actualizar también el phone al número real de WA si estaba distorsionado
        const phoneToSave=canonPhone&&canonPhone!==chat.phone&&canonPhone.length>=7?canonPhone:null;
        await query(
          `UPDATE wavesend.chats SET
             unread=unread+1,
             last_msg=$1,
             last_at=$8,
             wa_name=COALESCE($2,wa_name),
             name=COALESCE($3,name),
             session_id=$5,
             assigned_to=COALESCE($6,assigned_to),
             phone=COALESCE($7,phone),
             updated_at=NOW()
           WHERE id=$4`,
          [msg.body, waName, newName, chat.id, sessionId, assignedTo, phoneToSave, messageCreatedAt]
        );
        chat=Object.assign({},chat,{name:newName,last_msg:msg.body,assigned_to:assignedTo});
        console.log(`[MSG CHAT EXISTENTE] chatId=${chat.id} name="${newName}" assigned_to=${assignedTo||'ninguno'}`);
      }

      // ── Guardar mensaje (deduplicar por wa_msg_id) ─────────────────
      const msgId=msg.id?.id||null;
      if(msgId){
        const ex=await queryOne('SELECT 1 FROM wavesend.chat_messages WHERE wa_msg_id=$1',[msgId]);
        if(ex){
          console.log(`[MSG DEDUP] ya existe wa_msg_id=${msgId}`);
          await emitChatsToAll();
          return;
        }
      }
      await query(
        'INSERT INTO wavesend.chat_messages (chat_id,from_me,text,wa_msg_id,created_at) VALUES ($1,false,$2,$3,$4)',
        [chat.id, msg.body, msgId, messageCreatedAt]
      );
      console.log(`[MSG GUARDADO] chatId=${chat.id} texto="${(msg.body||'(media)').slice(0,60)}"`);

      // Blacklist automático
      const _msgBody=(msg.body||'').trim();
      const _isStopWord=/\b(STOP|BAJA|BAJAS|NO QUIERO|CANCELAR|REMOVE|ELIMINAR|NO MAS|NO ME ESCRIBAS|QUITAR|SALIR|UNSUBSCRIBE|NO GRACIAS|BORRAR|QUÍTAME|QUITAME|BÁJAME|BAJAME)\b/i.test(_msgBody)||/^(STOP|BAJA|NO|SALIR|QUITAR|CANCEL|OUT)\s*[.!]?$/i.test(_msgBody);
      if(_isStopWord){
        await query('UPDATE wavesend.contactos SET blacklist=true WHERE phone=$1',[chatPhone]);
        // Log in task_logs if contact came from a task
        await query("INSERT INTO wavesend.task_logs (task_id,phone,status,error_msg) SELECT t.id,$1,'error','⛔ Blacklist automática: '+$2 FROM wavesend.tasks t JOIN wavesend.chats c ON c.task_id=t.id WHERE c.phone=$1 ORDER BY t.created_at DESC LIMIT 1 ON CONFLICT DO NOTHING",[chatPhone,_msgBody.slice(0,40)]).catch(()=>{});
        emit('blacklist_added',{phone:chatPhone,reason:_msgBody.slice(0,60)});
        console.log(`🚫 [Blacklist] +${chatPhone} agregado (respondió: "${_msgBody.slice(0,40)}")`);
      }

      // ── Emitir a todos los conectados ──────────────────────────────
      emit('chat_incoming',{chatId:chat.id,sessionId,phone:chatPhone,name:chat.name,text:msg.body,lastAt:messageCreatedAt});
      await emitChatsToAll();
      if(WARMUP[sessionId])WARMUP[sessionId].stats.received=(WARMUP[sessionId].stats.received||0)+1;

    }catch(err){console.error('[MSG ERROR]',err.message,err.stack?.split('\n')[1]||'');}
  });
  client.on('change_state',async state=>{
    const restriction = parseWARestriction(state);
    if(restriction){
      await markSessionRestricted(sessionId, restriction);
      await stopTasksForSession(sessionId,'restricted');
      stopWarmupSession(sessionId);
      return;
    }
    if(['CONFLICT','UNPAIRED','UNLAUNCHED'].includes(state)){WA[sessionId].banned=true;await query("UPDATE wavesend.wa_sessions SET status='banned' WHERE id=$1",[sessionId]);await createAlert('ban',`⛔ Estado crítico: ${state} en +${WA[sessionId]?.phoneNumber||'?'}`,`Estado: ${state}`,sessionId);await stopTasksForSession(sessionId,'banned');stopWarmupSession(sessionId);emit('sessions_update',await getSessionsList());}});
  client.initialize().catch(async err=>{
    const m=err?.message||String(err);
    console.error(`[WA ${sessionId}] init error: ${m}`);
    // Detectar restricción temporal antes que cualquier otra cosa
    const restriction = parseWARestriction(m);
    if(restriction){
      await markSessionRestricted(sessionId, restriction);
      return;
    }
    if(isPuppeteerError(err)){
      WA[sessionId].status='crashed';
      WA[sessionId].crashed=true;
      await query("UPDATE wavesend.wa_sessions SET status='crashed' WHERE id=$1",[sessionId]);
      await createAlert('ban',`⛔ Crash Puppeteer: +${WA[sessionId]?.phoneNumber||'?'}`,m,sessionId);
      await stopTasksForSession(sessionId,'crashed');
    } else {
      WA[sessionId].status='error';
      await query("UPDATE wavesend.wa_sessions SET status='error' WHERE id=$1",[sessionId]);
    }
    emit('session_status',{sessionId,status:WA[sessionId].status,error:m});
    emit('sessions_update',await getSessionsList());
  });
}
function destroyWASession(id){stopWarmupSession(id);try{WA[id]?.client?.destroy();}catch(_){}delete WA[id];}

// ── Warmup v2 — conversaciones reales de ida y vuelta ───────────────────────
// Conversaciones naturales: A inicia, B responde, A responde, etc.
const WARM_CONVS=[
  ['¡Hola! ¿Cómo estás?','Todo bien por acá, ¿y tú? 😊','¡Genial! Aquí andando con trabajo.','Jaja, igual. ¡Cualquier cosa me avisas!','¡Claro! Saludos 👋'],
  ['¿Todo bien?','Sí, aquí tranquilo. ¿Qué hay?','Nada, solo saludando.','¡Qué bueno saber de ti! 🙌','Igualmente, cuídate.'],
  ['¡Buenos días! ☀️','¡Buenos días! ¿Cómo amaneciste?','Muy bien gracias. ¿Y tú?','Bien, empezando el día con energía 💪','¡Así se hace! Buen día.'],
  ['Oye, ¿sigues disponible?','Sí, aquí estoy. ¿En qué te ayudo?','Solo verificando, todo bien gracias.','¡Con gusto! Para eso estamos.'],
  ['¿Recibiste lo que te mandé?','Sí, ya lo vi. Todo perfecto ✅','Perfecto, gracias por confirmar.','¡Claro! Avísame si necesitas algo más.'],
  ['¡Buenas tardes! 🌤','¡Buenas! ¿Cómo va el día?','Bastante bien, avanzando. ¿Y el tuyo?','Igual, sin queja. Saludos!','¡Saludos! Hasta luego 👋'],
  ['Hola, ¿cómo va todo?','Bien bien, avanzando en el trabajo.','¡Qué bueno! Hay que seguir adelante.','¡Exacto! Ánimo 💪'],
  ['¿Ya terminaste lo de ayer?','Sí, quedó listo anoche.','¡Perfecto! Buen trabajo.','Gracias 🙏 Fue bastante trabajo pero valió.','¡Sin duda! Se nota el esfuerzo.'],
  ['Oye, ¿a qué hora es la reunión?','A las 3pm, ¿puedes?','Sí, ahí estaré.','¡Perfecto! Nos vemos.','¡Hasta luego! 👍'],
  ['¿Viste el mensaje del grupo?','Sí, lo vi recién.','¿Qué te pareció?','Interesante, hay que revisarlo mejor.','De acuerdo, hablamos después.'],
];

function stopWarmupSession(id){
  if(!WARMUP[id])return;
  clearTimeout(WARMUP[id].timer);
  clearInterval(WARMUP[id].timer);
  const s=WARMUP[id].stats;
  delete WARMUP[id];
  emit('warmup_stopped',{sessionId:id,stats:s});
  emit('warmup_update',{sessionId:id,active:false,stats:s});
}
function stopAllWarmup(){Object.keys(WARMUP).forEach(id=>stopWarmupSession(id));}

// Simula una conversación completa entre dos sesiones turno a turno
async function simulateConversation(idA,idB,msgDelay){
  const sessA=WA[idA],sessB=WA[idB];
  if(!isSessAlive(idA)||!isSessAlive(idB))return;
  const conv=WARM_CONVS[Math.floor(Math.random()*WARM_CONVS.length)];
  emit('warmup_log',{sessionId:idA,type:'info',msg:`💬 Conversación con +${sessB.phoneNumber}`,ts:new Date().toISOString()});
  for(let t=0;t<conv.length;t++){
    // turno par → A habla a B, turno impar → B habla a A
    const isA=(t%2===0);
    const from=isA?sessA:sessB;
    const toPhone=isA?sessB.phoneNumber:sessA.phoneNumber;
    const fromId=isA?idA:idB;
    if(!isSessAlive(fromId))break;
    if(!WARMUP[idA]?.active)break;
    try{
      // Proteger el sendMessage del warmup — puede fallar si la sesión se cae
      await from.client.sendMessage(`${toPhone}@c.us`,conv[t]).catch(e=>{
        if(!isPuppeteerError(e))throw e; // re-lanzar si no es error de puppeteer
      });
      if(WARMUP[idA]){WARMUP[idA].stats.sent++;if(isA)WARMUP[idA].stats.conversations=(WARMUP[idA].stats.conversations||0)+(t===0?1:0);}
      if(WARMUP[idB]){WARMUP[idB].stats.received++;}
      await query('UPDATE wavesend.wa_sessions SET msg_count=msg_count+1 WHERE id=$1',[fromId]);
      emit('warmup_log',{sessionId:fromId,type:'ok',msg:`→ +${toPhone}: ${conv[t]}`,ts:new Date().toISOString()});
      emit('warmup_update',{sessionId:idA,active:true,stats:WARMUP[idA]?.stats||{}});
      emit('warmup_update',{sessionId:idB,active:true,stats:WARMUP[idB]?.stats||{}});
      // Delay humanizado: tiempo de lectura + tiempo de escritura del siguiente mensaje
      if(t<conv.length-1){
        const readTime=1500+Math.random()*3000;
        const typeTime=(conv[t+1]?.length||10)*55+Math.random()*2000;
        const extra=(msgDelay*1000)+(Math.random()*5000);
        await sleep(readTime+typeTime+extra);
      }
    }catch(e){
      if(WARMUP[idA])WARMUP[idA].stats.errors++;
      emit('warmup_log',{sessionId:fromId,type:'error',msg:`Error: ${e.message.slice(0,80)}`,ts:new Date().toISOString()});
      break;
    }
  }
}

async function startWarmup(cfg){
  const{sessions,msgDelay=8,cycleDelay=300,msgsPerCycle=2}=cfg;
  const ids=sessions.filter(id=>isSessAlive(id));
  if(ids.length<2)return{error:'Se necesitan al menos 2 números conectados'};
  for(const id of ids){
    WARMUP[id]={active:true,stats:{sent:0,received:0,errors:0,conversations:0},config:cfg};
    emit('warmup_update',{sessionId:id,active:true,stats:WARMUP[id].stats});
  }
  emit('warmup_started',{sessions:ids});

  const runCycle=async()=>{
    // Mezclar para variar pares cada ciclo
    const shuffled=[...ids].sort(()=>Math.random()-0.5);
    let pairs=0;
    for(let i=0;i+1<shuffled.length&&pairs<msgsPerCycle;i+=2,pairs++){
      if(!WARMUP[shuffled[i]]?.active||!WARMUP[shuffled[i+1]]?.active)continue;
      await simulateConversation(shuffled[i],shuffled[i+1],msgDelay);
      // Pausa entre conversaciones del mismo ciclo
      if(pairs+1<msgsPerCycle)await sleep(4000+Math.random()*8000);
    }
    // Si hay número impar y solo una conversación por ciclo, usar último con primero
    if(shuffled.length%2!==0&&shuffled.length>=3&&msgsPerCycle>1){
      const a=shuffled[shuffled.length-1],b=shuffled[0];
      if(WARMUP[a]?.active&&WARMUP[b]?.active)await simulateConversation(a,b,msgDelay);
    }
  };

  // Primer ciclo con pequeño delay inicial
  setTimeout(async()=>{if(Object.values(WARMUP).some(w=>w.active))await runCycle();},3000);

  // Ciclos periódicos con jitter para evitar patrones detectables
  const scheduleCycle=()=>{
    const jitter=cycleDelay*1000+(Math.random()*cycleDelay*500);
    for(const id of ids){
      if(!WARMUP[id])continue;
      WARMUP[id].timer=setTimeout(async()=>{
        if(!WARMUP[id]?.active)return;
        await runCycle();
        scheduleCycle();
      },jitter);
      break; // solo un timeout global
    }
  };
  scheduleCycle();
  return{ok:true,sessions:ids};
}

function normalizePhoneNumber(phone) {
  if (!phone) return '';
  let clean = String(phone).trim();
  clean = clean.replace(/\D/g, '');
  if (!clean) return '';
  // Si tiene 9 dígitos y empieza con 9 (Celular Perú) -> anteponer 51
  if (clean.length === 9 && clean.startsWith('9')) {
    return '51' + clean;
  }
  return clean;
}

function getRowPhone(row) {
  if (!row) return '';
  const standardVal = row.telefono || row.phone || row.numero || row.number || row.tel;
  if (standardVal !== undefined && standardVal !== null && standardVal !== '') return String(standardVal);
  const keys = Object.keys(row);
  if (keys.length > 0) {
    return String(row[keys[0]] || '');
  }
  return '';
}

// ── Task runner ──────────────────────────────────────────
async function runTask(taskId,onlyFailed=false,isResume=false){
  const task=await queryOne('SELECT * FROM wavesend.tasks WHERE id=$1',[taskId]);
  if(!task)return;
  if(!isSessAlive(task.session_id)){
    const sess=WA[task.session_id];
    const r=sess?.banned?'⛔ Número baneado':'📵 Sesión no disponible';
    await query("UPDATE wavesend.tasks SET status='error',error_msg=$1 WHERE id=$2",[r,taskId]);
    emit('task_done',{id:taskId,status:'error',reason:r});
    return;
  }
  const strategy=task.strategy_id?await queryOne('SELECT * FROM wavesend.strategies WHERE id=$1',[task.strategy_id]):null;
  const database=strategy?.database_id?await queryOne('SELECT * FROM wavesend.databases WHERE id=$1',[strategy.database_id]):null;
  let contacts=database?.rows||[];
  if(strategy?.filters?.length)contacts=applyFilters(contacts,strategy.filters);
  // ── RESUME: saltar contactos ya procesados ────────────────────────
  let _resumeSent=0,_resumeErrors=0,_totalOrig=contacts.length;
  if(isResume&&!onlyFailed){
    const _proc=await query("SELECT phone,status FROM wavesend.task_logs WHERE task_id=$1",[taskId]);
    const _done=new Set(_proc.map(r=>String(r.phone).replace(/\D/g,'')));
    _resumeSent=_proc.filter(r=>r.status==='sent').length;
    _resumeErrors=_proc.filter(r=>r.status!=='sent').length;
    _totalOrig=contacts.length;
    contacts=contacts.filter(row=>{
      const p=normalizePhoneNumber(getRowPhone(row));
      return !_done.has(p);
    });
    console.log(`▶ [Resume] Tarea ${taskId}: saltando ${_totalOrig-contacts.length} ya procesados, quedan ${contacts.length}`);
  }

  if(onlyFailed){
    const failed=await query("SELECT phone FROM wavesend.task_logs WHERE task_id=$1 AND status IN ('error','not_on_wsp','invalid')",[taskId]);
    const fp=new Set(failed.map(f=>String(f.phone).replace(/\D/g,'')));
    contacts=contacts.filter(row=>{const p=normalizePhoneNumber(getRowPhone(row));return fp.has(p);});
    await query("DELETE FROM wavesend.task_logs WHERE task_id=$1 AND status IN ('error','not_on_wsp','invalid')",[taskId]);
  }
  if(!contacts.length){
    if(isResume){
      await query("UPDATE wavesend.tasks SET status='completed',completed_at=NOW() WHERE id=$1",[taskId]);
      emit('task_done',{id:taskId,status:'completed'});
    }else{
      await query("UPDATE wavesend.tasks SET status='error',error_msg='Sin contactos' WHERE id=$1",[taskId]);
      emit('task_done',{id:taskId,status:'error'});
    }
    return;
  }
  // Al resumir: preservar contadores y no resetear started_at
  if(isResume&&!onlyFailed){
    await query('UPDATE wavesend.tasks SET status=\'running\',total_count=$1,sent_count=$2,error_count=$3 WHERE id=$4',[_totalOrig,_resumeSent,_resumeErrors,taskId]);
  }else{
    await query('UPDATE wavesend.tasks SET status=\'running\',started_at=NOW(),total_count=$1,sent_count=0,error_count=0,progress=0 WHERE id=$2',[contacts.length,taskId]);
  }

  const cfg=task.config||{};
  const blockSize   = cfg.blockSize||0;
  const blockDelay  = (cfg.blockDelay||600)*1000;
  const baseDelay   = ((cfg.msgDelay||5)*1000)+((cfg.queueDelay||0)*1000);
  // Configuración de límites y horario desde cfg (con defaults seguros)
  const sendCfg={
    dailyLimit    : cfg.dailyLimit    || DAILY_LIMIT_DEFAULT,
    hourlyLimit   : cfg.hourlyLimit   || HOURLY_LIMIT_DEFAULT,
    startHour     : cfg.startHour     ?? 8,
    endHour       : cfg.endHour       ?? 21,
    longPauseEvery: cfg.longPauseEvery|| 25,
    longPauseMin  : cfg.longPauseMin  || 10,
    longPauseMax  : cfg.longPauseMax  || 90,
  };

  const sess=WA[task.session_id], client=sess.client;
  let sentCount=isResume?_resumeSent:0;
  let errorCount=isResume?_resumeErrors:0;
  const _totalForProgress=isResume?_totalOrig:contacts.length;
  // Resetear racha de errores al iniciar
  SESS_ERROR_STREAK[task.session_id]=0;

  // In-memory stop flag — avoids a DB query every message
  let _stopped=false;
  const _stopChecker=setInterval(async()=>{
    const cur=await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1',[taskId]).catch(()=>null);
    if(cur?.status==='stopped'||cur?.status==='paused'){ _stopped=(cur.status==='stopped'); }
    else { _stopped=false; }
  },5000); // check DB every 5s instead of every message

  for(let i=0;i<contacts.length;i++){
    // ── 1. Verificar si la tarea fue detenida (in-memory flag) ───
    if(_stopped){ clearInterval(_stopChecker); break; }

    // ── 2. Verificar sesión viva ───────────────────────────────────
    if(!isSessAlive(task.session_id)){
      const r=WA[task.session_id]?.banned?'⛔ Número baneado':'⛔ Sesión perdida';
      await query("UPDATE wavesend.tasks SET status='stopped',error_msg=$1,completed_at=NOW() WHERE id=$2",[r,taskId]);
      emit('task_done',{id:taskId,status:'stopped',reason:r});
      return;
    }

    // ── 3. Verificar horario de envío — pausa nocturna hasta las 8am ────
    if(cfg.respectHours!==false && !isWithinSendingHours(sendCfg)){
      const canContinue=await sleepUntilMorning(sendCfg,taskId);
      if(!canContinue)break; // detenida manualmente durante la noche
      // Después de despertar, re-verificar sesión
      if(!isSessAlive(task.session_id)){
        const r='⛔ Sesión perdida durante pausa nocturna';
        await query("UPDATE wavesend.tasks SET status='stopped',error_msg=$1,completed_at=NOW() WHERE id=$2",[r,taskId]);
        emit('task_done',{id:taskId,status:'stopped',reason:r});
        return;
      }
    }

    // ── 4. Verificar límite diario y por hora ─────────────────────
    const limitCheck=checkLimits(task.session_id,sendCfg);
    if(limitCheck.blocked){
      console.log(`🚦 [Límite] +${sess.phoneNumber||'?'} — ${limitCheck.reason}`);
      // Si es límite por hora: esperar hasta la próxima hora
      if(limitCheck.reason.includes('hora')){
        const now=new Date();
        const msUntilNextHour=(60-now.getMinutes())*60000-(now.getSeconds()*1000);
        await query("UPDATE wavesend.tasks SET status='blocked' WHERE id=$1",[taskId]);
        emit('task_update',{id:taskId,status:'blocked',blockWait:Math.ceil(msUntilNextHour/1000),reason:limitCheck.reason});
        let w2=0;
        while(w2<msUntilNextHour){
          const sc=await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1',[taskId]);
          if(sc?.status==='stopped'||!isSessAlive(task.session_id))break;
          await sleep(5000); w2+=5000;
          emit('task_block_tick',{id:taskId,remaining:Math.ceil((msUntilNextHour-w2)/1000)});
        }
        await query("UPDATE wavesend.tasks SET status='running' WHERE id=$1",[taskId]);
        i--; continue; // reintentar este mismo contacto
      }else{
        // Límite diario: detener limpiamente
        const r=`📊 Límite diario (${sendCfg.dailyLimit} msgs). Enviados hoy: ${sentCount}`;
        await query("UPDATE wavesend.tasks SET status='stopped',error_msg=$1,completed_at=NOW() WHERE id=$2",[r,taskId]);
        emit('task_done',{id:taskId,status:'stopped',reason:r});
        return;
      }
    }

    // ── 5. Bloque de pausa programada (blockSize) ─────────────────
    if(blockSize>0&&i>0&&i%blockSize===0){
      await query("UPDATE wavesend.tasks SET status='blocked' WHERE id=$1",[taskId]);
      emit('task_update',{id:taskId,status:'blocked',blockWait:blockDelay/1000});
      let waited=0;
      while(waited<blockDelay){
        const s2=await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1',[taskId]);
        if(s2?.status==='stopped'||!isSessAlive(task.session_id))break;
        await sleep(1000);waited+=1000;
        emit('task_block_tick',{id:taskId,remaining:Math.ceil((blockDelay-waited)/1000)});
      }
      if(!isSessAlive(task.session_id)){
        await query("UPDATE wavesend.tasks SET status='stopped',error_msg='⛔ Sesión perdida durante pausa',completed_at=NOW() WHERE id=$1",[taskId]);
        emit('task_done',{id:taskId,status:'stopped'});
        return;
      }
      await query("UPDATE wavesend.tasks SET status='running' WHERE id=$1",[taskId]);
    }

    // ── 6. Verificar pausa (paused) — usa interval que ya corre ──
    while(!_stopped && WA[task.session_id]?.status==='connected'){
      const s3=await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1',[taskId]).catch(()=>null);
      if(s3?.status!=='paused')break;
      await sleep(1500);
    }
    if(_stopped||!isSessAlive(task.session_id)){ clearInterval(_stopChecker); break; }

    // ── 7. Pausa larga aleatoria cada N mensajes ──────────────────
    await maybeLongPause(i,sendCfg);

    // ── 8. Cooldown progresivo + spam cooldown ───────────────────
    // Si hay spam cooldown activo, esperar en loop hasta que expire
    while(SESS_SPAM_COOLDOWN[task.session_id]&&Date.now()<SESS_SPAM_COOLDOWN[task.session_id]){
      const remaining=Math.ceil((SESS_SPAM_COOLDOWN[task.session_id]-Date.now())/1000);
      emit('task_update',{id:taskId,status:'blocked',blockWait:remaining,
        reason:`Pausa anti-spam activa: ${Math.ceil(remaining/60)} min restantes`});
      emit('task_block_tick',{id:taskId,remaining});
      await sleep(30000); // chequear cada 30s
      const sc=await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1',[taskId]);
      if(sc?.status==='stopped')break;
    }
    if(SESS_SPAM_COOLDOWN[task.session_id]&&Date.now()>=SESS_SPAM_COOLDOWN[task.session_id]){
      delete SESS_SPAM_COOLDOWN[task.session_id];
      await query("UPDATE wavesend.tasks SET status='running',error_msg=NULL WHERE id=$1",[taskId]).catch(()=>{});
      emit('task_update',{id:taskId,status:'running',reason:'Cooldown anti-spam terminado. Reanudando.'});
    }
    await applyCooldownIfNeeded(task.session_id);

    // ── 9. Preparar contacto y mensaje ───────────────────────────
    const row=contacts[i];
    const phone=normalizePhoneNumber(getRowPhone(row));
    if(!phone||phone.length<7){
      errorCount++;
      await query("INSERT INTO wavesend.task_logs (task_id,phone,status) VALUES ($1,$2,'invalid')",[taskId,phone||'?']);
      await query('UPDATE wavesend.tasks SET error_count=$1,progress=$2 WHERE id=$3',[errorCount,Math.round(((i+1)/contacts.length)*100),taskId]);
      emit('task_progress',{id:taskId,sentCount,errorCount,progress:Math.round(((i+1)/contacts.length)*100),totalCount:contacts.length});
      continue;
    }

    const rawMsg=personalizeMsg(task.message,row);
    const msgText=humanizeMsg(rawMsg,i);
    const chatId=`${phone}@c.us`;

    try{
      // ── 10. Verificar si tiene WhatsApp (opcional — por defecto OFF para evitar detección) ──
      // checkWsp=true genera el doble de llamadas a WA Web → ban en ~50 mensajes
      const checkWsp = cfg.checkWsp === true; // solo si el usuario lo activa explícitamente
      let ok = true;
      if(checkWsp){
        try{
          ok=await Promise.race([
            client.isRegisteredUser(chatId),
            new Promise((_,rej)=>setTimeout(()=>rej(new Error('timeout')),10000))
          ]);
        }catch(ce){
          if(isPuppeteerError(ce)){
            WA[task.session_id].crashed=true;
            WA[task.session_id].status='crashed';
            await query("UPDATE wavesend.wa_sessions SET status='crashed' WHERE id=$1",[task.session_id]);
            const r='⛔ Crash al verificar (posible ban)';
            await query("UPDATE wavesend.tasks SET status='stopped',error_msg=$1,completed_at=NOW() WHERE id=$2",[r,taskId]);
            await createAlert('ban',`⛔ Crash desde +${sess.phoneNumber||'?'}`,ce.message,task.session_id);
            emit('task_done',{id:taskId,status:'stopped',reason:r});
            emit('sessions_update',await getSessionsList());
            return;
          }
          ok=true; // timeout no crítico → intentar enviar igual
        }
      }

      if(!ok){
        errorCount++;
        await query("INSERT INTO wavesend.task_logs (task_id,phone,name,status) VALUES ($1,$2,$3,'not_on_wsp')",[taskId,phone,row.nombre||'']);
        recordSendOk(task.session_id); // no es error de envío, es un número sin WA
      }else{
        // ── 11. Simular typing antes de enviar ────────────────
        await simulateTyping(client,chatId,msgText.length);

        // ── 12. Enviar mensaje ────────────────────────────────
        try{
          if(task.media_base64&&task.media_type){
            await client.sendMessage(chatId,new MessageMedia(task.media_type,task.media_base64,task.media_name||'archivo'),{caption:msgText});
          }else{
            await client.sendMessage(chatId,msgText);
          }
        }catch(se){
          if(isPuppeteerError(se)){
            WA[task.session_id].crashed=true;
            WA[task.session_id].status='crashed';
            await query("UPDATE wavesend.wa_sessions SET status='crashed' WHERE id=$1",[task.session_id]);
            const r=`⛔ Crash al enviar. Enviados: ${sentCount}/${contacts.length}`;
            await query('UPDATE wavesend.tasks SET status=\'stopped\',error_msg=$1,completed_at=NOW(),sent_count=$2,error_count=$3,progress=$4 WHERE id=$5',[r,sentCount,errorCount,Math.round((i/contacts.length)*100),taskId]);
            await createAlert('ban',`⛔ CRASH al enviar desde +${sess.phoneNumber||'?'}`,se.message,task.session_id);
            emit('task_done',{id:taskId,status:'stopped',reason:r});
            emit('sessions_update',await getSessionsList());
            return;
          }
          throw se;
        }

        // ── 13. Registrar envío exitoso ───────────────────────
        sentCount++;
        incrementCounter(task.session_id);
        recordSendOk(task.session_id);
        // msg_count update in background — don't await in hot send path
        query('UPDATE wavesend.wa_sessions SET msg_count=msg_count+1 WHERE id=$1',[task.session_id]).catch(()=>{});
        await query("INSERT INTO wavesend.task_logs (task_id,phone,name,status) VALUES ($1,$2,$3,'sent')",[taskId,phone,row.nombre||row.name||'']);
        await query('INSERT INTO wavesend.chats (session_id,sender_phone,phone,name,client_data,db_name,last_msg,last_at,task_id) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),$8) ON CONFLICT (session_id,phone) DO UPDATE SET last_at=NOW(),task_id=COALESCE(EXCLUDED.task_id,wavesend.chats.task_id)',[task.session_id,sess.phoneNumber,phone,row.nombre||row.name||phone,JSON.stringify(row),null,msgText,taskId]);
      }
    }catch(err){
      errorCount++;
      recordSendError(task.session_id);
      await query("INSERT INTO wavesend.task_logs (task_id,phone,status,error_msg) VALUES ($1,$2,'error',$3)",[taskId,phone,err.message]);
      // Detectar posible spam/soft-block → cooldown largo sin detener
      const errMsg=(err.message||'').toLowerCase();
      const isHardBan=errMsg.includes('banned')||errMsg.includes('unpaired')||errMsg.includes('conflict');
      const isSoftSpam=errMsg.includes('blocked')||errMsg.includes('spam')||errMsg.includes('rate')||errMsg.includes('too many');
      if(isHardBan){
        // Ban confirmado: detener definitivamente
        WA[task.session_id].banned=true;
        await query("UPDATE wavesend.wa_sessions SET status='banned' WHERE id=$1",[task.session_id]);
        await createAlert('ban',`⛔ Cuenta BANEADA: +${sess.phoneNumber||'?'}`,err.message,task.session_id);
        const r=`⛔ Número baneado. Enviados: ${sentCount}/${contacts.length}`;
        await query("UPDATE wavesend.tasks SET status='stopped',error_msg=$1,completed_at=NOW() WHERE id=$2",[r,taskId]);
        emit('task_done',{id:taskId,status:'stopped',reason:r});
        emit('sessions_update',await getSessionsList());
        return;
      }else if(isSoftSpam){
        // Soft block / spam detectado → cooldown 30-60 min, NO detener
        triggerSpamCooldown(task.session_id);
        // La tarea continúa — el loop de spam cooldown lo pausará automáticamente
      }
    }

    // ── 14. Actualizar progreso (batch cada 3 msgs para reducir queries) ──
    const _processed=(isResume?(_totalOrig-contacts.length):0)+(i+1);
    const progress=Math.round((_processed/_totalForProgress)*100);
    // Emit always for UI responsiveness, but batch DB writes
    emit('task_progress',{id:taskId,sentCount,errorCount,progress:Math.min(progress,100),totalCount:_totalForProgress});
    if(i%3===0||i===contacts.length-1){
      query('UPDATE wavesend.tasks SET sent_count=$1,error_count=$2,progress=$3 WHERE id=$4',[sentCount,errorCount,Math.min(progress,100),taskId]).catch(()=>{});
    }

    // ── 15. Delay entre mensajes (logarítmico humanizado) ─────────
    if(i<contacts.length-1){
      // Aplicar multiplicador de hora del día (más lento mañana temprano y tarde)
      const hourMult = (cfg.respectHours!==false) ? getHourMultiplier() : 1.0;
      await sleep(randomDelay(Math.round(baseDelay * hourMult)));
    }
  }

  clearInterval(_stopChecker);
  const s4=await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1',[taskId]);
  if(s4?.status!=='stopped'){
    const fs=errorCount===contacts.length?'failed':'completed';
    await query('UPDATE wavesend.tasks SET status=$1,completed_at=NOW() WHERE id=$2',[fs,taskId]);
    emit('task_done',{id:taskId,status:fs});
  }
  emit('sessions_update',await getSessionsList());
}


// ══════════════════════════════════════════════════════════════
// MULTI-SESIÓN: Distribuir contactos entre varios números
// ══════════════════════════════════════════════════════════════
// Estrategia:
//   1. Partir los contactos en N chunks (uno por sesión)
//   2. Crear sub-tareas virtuales en memoria por sesión
//   3. Correr cada chunk en paralelo (cada número envía su porción)
//   4. Actualizar la tarea padre con el progreso agregado
// ══════════════════════════════════════════════════════════════

async function runTaskMulti(taskId) {
  const task = await queryOne('SELECT * FROM wavesend.tasks WHERE id=$1', [taskId]);
  if (!task) return;

  // Leer lista de sesiones desde session_ids (JSONB) o session_id simple
  let sessionIds = [];
  try { sessionIds = JSON.parse(task.session_ids || '[]'); } catch(_) {}
  if (!sessionIds.length && task.session_id) sessionIds = [task.session_id];

  // Cargar contactos
  const strategy = task.strategy_id
    ? await queryOne('SELECT * FROM wavesend.strategies WHERE id=$1', [task.strategy_id])
    : null;
  const database = strategy?.database_id
    ? await queryOne('SELECT * FROM wavesend.databases WHERE id=$1', [strategy.database_id])
    : null;
  let contacts = database?.rows || [];
  if (strategy?.filters?.length) contacts = applyFilters(contacts, strategy.filters);

  // Saltar ya procesados si es resume
  const processed = await query("SELECT phone,status FROM wavesend.task_logs WHERE task_id=$1", [taskId]);
  const donePhonesSet = new Set(processed.map(r => String(r.phone).replace(/\D/g, '')));
  if (donePhonesSet.size > 0) {
    contacts = contacts.filter(row => {
      const p = normalizePhoneNumber(getRowPhone(row));
      return !donePhonesSet.has(p);
    });
    console.log(`▶ [MultiResume] ${donePhonesSet.size} ya procesados, quedan ${contacts.length}`);
  }

  if (!contacts.length) {
    await query("UPDATE wavesend.tasks SET status='completed',completed_at=NOW() WHERE id=$1", [taskId]);
    emit('task_done', { id: taskId, status: 'completed' });
    return;
  }

  const totalContacts = contacts.length;
  const prevSent  = processed.filter(r => r.status === 'sent').length;
  const prevErr   = processed.filter(r => r.status !== 'sent').length;
  const globalTotal = totalContacts + prevSent + prevErr;

  await query(
    "UPDATE wavesend.tasks SET status='running',started_at=COALESCE(started_at,NOW()),total_count=$1,sent_count=$2,error_count=$3,progress=$4,error_msg=NULL WHERE id=$5",
    [globalTotal, prevSent, prevErr, Math.round((prevSent+prevErr)/globalTotal*100)||0, taskId]
  );

  let globalSent  = prevSent;
  let globalErr   = prevErr;

  // Stop flag
  let _multiStopped = false;
  const _multiChecker = setInterval(async () => {
    const cur = await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1', [taskId]).catch(() => null);
    if (cur?.status === 'stopped' || cur?.status === 'paused') _multiStopped = (cur.status === 'stopped');
  }, 5000);

  const cfg = task.config || {};
  const baseDelay = ((cfg.msgDelay || 5) * 1000) + ((cfg.queueDelay || 0) * 1000);
  const sendCfg = {
    dailyLimit    : cfg.dailyLimit     || DAILY_LIMIT_DEFAULT,
    hourlyLimit   : cfg.hourlyLimit    || HOURLY_LIMIT_DEFAULT,
    startHour     : cfg.startHour      ?? 8,
    endHour       : cfg.endHour        ?? 21,
    longPauseEvery: cfg.longPauseEvery || 25,
    longPauseMin  : cfg.longPauseMin   || 10,
    longPauseMax  : cfg.longPauseMax   || 90,
    respectHours  : cfg.respectHours   !== false,
  };

  console.log(`🚀 [MultiTask Sequential] ${taskId.slice(0,8)} — ${sessionIds.length} número(s), ${totalContacts} contactos totales`);

  let sessionIndex = 0;

  for (let i = 0; i < contacts.length; i++) {
    if (_multiStopped) break;

    // Verificar si la tarea está en pausa (paused)
    while (!_multiStopped) {
      const s3 = await queryOne('SELECT status FROM wavesend.tasks WHERE id=$1', [taskId]).catch(() => null);
      if (s3?.status !== 'paused') break;
      await sleep(1500);
    }
    if (_multiStopped) break;

    // Horario
    if (sendCfg.respectHours && !isWithinSendingHours(sendCfg)) {
      const ok = await sleepUntilMorning(sendCfg, taskId);
      if (!ok || _multiStopped) break;
    }

    // Seleccionar sesión en Round-Robin
    let sessionId = null;
    let attempts = 0;
    
    // Filtrar sesiones vivas
    const aliveSessions = sessionIds.filter(id => isSessAlive(id));
    if (!aliveSessions.length) {
      console.warn(`[Multi] Ninguna sesión disponible para continuar en tarea ${taskId}`);
      await query("UPDATE wavesend.tasks SET status='error',error_msg='❌ Ninguna sesión disponible' WHERE id=$1", [taskId]);
      break;
    }

    while (attempts < aliveSessions.length) {
      const idx = (sessionIndex + attempts) % aliveSessions.length;
      const sId = aliveSessions[idx];
      
      const lim = checkLimits(sId, sendCfg);
      const isCooldowned = SESS_SPAM_COOLDOWN[sId] && Date.now() < SESS_SPAM_COOLDOWN[sId];

      if (!lim.blocked && !isCooldowned) {
        sessionId = sId;
        sessionIndex = (idx + 1) % aliveSessions.length; // Avanzar
        break;
      }
      attempts++;
    }

    if (!sessionId) {
      console.log(`⏳ [Multi] Todas las sesiones de la tarea están limitadas o en cooldown. Esperando 30 segundos...`);
      await query("UPDATE wavesend.tasks SET status='blocked',error_msg='⏳ Esperando liberación de límites...' WHERE id=$1", [taskId]);
      emit('task_update', { id: taskId, status: 'blocked', reason: 'Cuentas en límite de envío o pausa de spam' });
      await sleep(30000);
      await query("UPDATE wavesend.tasks SET status='running',error_msg=NULL WHERE id=$1", [taskId]);
      i--; continue; // reintentar este mismo contacto
    }

    const sess = WA[sessionId];
    const client = sess.client;

    // Pausa larga
    await maybeLongPause(i, sendCfg);
    await applyCooldownIfNeeded(sessionId);

    const row = contacts[i];
    const phone = normalizePhoneNumber(getRowPhone(row));
    
    if (!phone || phone.length < 7) {
      globalErr++;
      query("INSERT INTO wavesend.task_logs (task_id,phone,status) VALUES ($1,$2,'invalid')", [taskId, phone||'?']).catch(()=>{});
      continue;
    }

    const rawMsg = personalizeMsg(task.message, row);
    const msgText = humanizeMsg(rawMsg, i);
    const chatId  = `${phone}@c.us`;

    try {
      await simulateTyping(client, chatId, msgText.length);

      if (task.media_base64 && task.media_type) {
        await client.sendMessage(chatId, new MessageMedia(task.media_type, task.media_base64, task.media_name||'archivo'), { caption: msgText });
      } else {
        await client.sendMessage(chatId, msgText);
      }

      globalSent++;
      incrementCounter(sessionId);
      recordSendOk(sessionId);

      // DB en background
      query("INSERT INTO wavesend.task_logs (task_id,phone,name,status) VALUES ($1,$2,$3,'sent')",
        [taskId, phone, row.nombre||row.name||'']).catch(()=>{});
      query('INSERT INTO wavesend.chats (session_id,sender_phone,phone,name,client_data,db_name,last_msg,last_at,task_id) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),$8) ON CONFLICT (session_id,phone) DO UPDATE SET last_at=NOW(),task_id=COALESCE(EXCLUDED.task_id,wavesend.chats.task_id)',
        [sessionId, sess.phoneNumber, phone, row.nombre||row.name||phone, JSON.stringify(row), null, msgText, taskId]).catch(()=>{});
      query('UPDATE wavesend.wa_sessions SET msg_count=msg_count+1 WHERE id=$1', [sessionId]).catch(()=>{});

    } catch(err) {
      globalErr++;
      recordSendError(sessionId);
      query("INSERT INTO wavesend.task_logs (task_id,phone,status,error_msg) VALUES ($1,$2,'error',$3)",
        [taskId, phone, err.message]).catch(()=>{});

      const em = (err.message||'').toLowerCase();
      if (em.includes('banned')||em.includes('unpaired')) {
        WA[sessionId].banned = true;
        query("UPDATE wavesend.wa_sessions SET status='banned' WHERE id=$1", [sessionId]).catch(()=>{});
        console.log(`⛔ [Multi] +${sess.phoneNumber||'?'} BANEADO`);
      } else if (em.includes('blocked')||em.includes('spam')||em.includes('rate')) {
        triggerSpamCooldown(sessionId);
      }
    }

    // Progreso
    const prog = Math.min(Math.round((globalSent + globalErr) / globalTotal * 100), 100);
    query('UPDATE wavesend.tasks SET sent_count=$1,error_count=$2,progress=$3 WHERE id=$4',
      [globalSent, globalErr, prog, taskId]).catch(()=>{});
    emit('task_progress', { id: taskId, sentCount: globalSent, errorCount: globalErr, progress: prog, totalCount: globalTotal });

    // Delay humanizado entre mensajes
    if (i < contacts.length - 1) {
      const hourMult = sendCfg.respectHours ? getHourMultiplier() : 1.0;
      await sleep(randomDelay(Math.round(baseDelay * hourMult)));
    }
  }

  clearInterval(_multiChecker);

  // Finalizar tarea padre
  const finalProg = Math.min(Math.round((globalSent + globalErr) / globalTotal * 100), 100);
  const finalStatus = globalErr === totalContacts ? 'failed' : 'completed';
  await query('UPDATE wavesend.tasks SET status=$1,completed_at=NOW(),sent_count=$2,error_count=$3,progress=$4 WHERE id=$5',
    [_multiStopped ? 'stopped' : finalStatus, globalSent, globalErr, finalProg, taskId]);
  emit('task_done', { id: taskId, status: _multiStopped ? 'stopped' : finalStatus });
  emit('sessions_update', await getSessionsList());
  console.log(`🏁 [MultiTask] ${taskId.slice(0,8)} — ${globalSent} enviados, ${globalErr} errores, estado: ${_multiStopped?'stopped':finalStatus}`);
}

async function runValidator(valId){
  const val=await queryOne('SELECT * FROM wavesend.validators WHERE id=$1',[valId]);
  if(!val)return;
  const sess=WA[val.session_id];
  if(!sess||sess.status!=='connected'){await query("UPDATE wavesend.validators SET status='error' WHERE id=$1",[valId]);emit('validator_update',{id:valId,status:'error'});return;}
  await query("UPDATE wavesend.validators SET status='running',progress=0,results='[]'::jsonb WHERE id=$1",[valId]);
  const numbers=val.numbers||[],results=[];let hasWsp=0,noWsp=0;
  const BATCH=5;
  for(let i=0;i<numbers.length;i+=BATCH){
    const s=await queryOne('SELECT status FROM wavesend.validators WHERE id=$1',[valId]);
    if(s?.status==='stopped')break;
    const batch=numbers.slice(i,i+BATCH);
    const checks=await Promise.allSettled(batch.map(async n=>{const raw=normalizePhoneNumber(n);if(!raw||raw.length<7)return{number:n,status:'invalid'};const has=await sess.client.isRegisteredUser(`${raw}@c.us`).catch(()=>false);return{number:raw,original:n,status:has?'has_wsp':'no_wsp'};}));
    checks.forEach(c=>{const r=c.value||{number:'?',status:'error'};results.push(r);if(r.status==='has_wsp')hasWsp++;else if(r.status==='no_wsp')noWsp++;});
    const progress=Math.min(Math.round(((i+BATCH)/numbers.length)*100),100);
    await query('UPDATE wavesend.validators SET progress=$1,results=$2::jsonb,has_wsp=$3,no_wsp=$4 WHERE id=$5',[progress,JSON.stringify(results),hasWsp,noWsp,valId]);
    emit('validator_update',{id:valId,progress,hasWsp,noWsp,latest:results.slice(-BATCH)});
    await sleep(500);
  }
  await query('UPDATE wavesend.validators SET status=\'completed\',completed_at=NOW(),results=$1::jsonb,has_wsp=$2,no_wsp=$3,progress=100 WHERE id=$4',[JSON.stringify(results),hasWsp,noWsp,valId]);
  emit('validator_done',{id:valId,hasWsp,noWsp,total:numbers.length});
}

cron.schedule('* * * * *',async()=>{
  // Tareas programadas normales
  const scheduled=await query("SELECT id FROM wavesend.tasks WHERE status='scheduled' AND scheduled_at<=NOW()");
  scheduled.forEach(t=>runTask(t.id));
  // Tareas en pausa nocturna: reanudar si ya es hora de inicio
  // (cubre el caso de reinicio del servidor durante la noche)
  const sleeping=await query("SELECT id,config FROM wavesend.tasks WHERE status='sleeping'");
  for(const t of sleeping){
    const cfg=(t.config||{});
    const startH=cfg.startHour??8;
    const endH=cfg.endHour??19;
    const h=new Date().getHours();
    if(h>=startH&&h<endH){
      // Es hora de despertar → reanudar
      await query("UPDATE wavesend.tasks SET status='running',error_msg=NULL WHERE id=$1",[t.id]);
      emit('task_update',{id:t.id,status:'running',reason:'Reanudando tras pausa nocturna'});
      console.log(`☀️  [Cron] Reanudando tarea dormida: ${t.id}`);
      setTimeout(()=>runTask(t.id),1000);
    }
  }
});

async function restoreSessions(){
  // Limpiar instancias anteriores
  Object.keys(WA).forEach(id=>{try{WA[id]?.client?.destroy();}catch(_){}delete WA[id];});

  // Detener tareas activas (sleeping se mantienen para que el cron las reanude)
  await query("UPDATE wavesend.tasks SET status='stopped',error_msg='Servidor reiniciado' WHERE status IN ('running','paused','blocked')");
  await query("UPDATE wavesend.wa_sessions SET status='disconnected' WHERE status IN ('connected','authenticated','qr_ready','initializing') AND phone_number IS NULL");

  // Solo restaurar sesiones que estaban conectadas con número guardado
  const rows=await query("SELECT id,phone_number,alias FROM wavesend.wa_sessions WHERE status='connected' AND phone_number IS NOT NULL ORDER BY updated_at ASC");

  console.log('💡 TIP: Si un número pide QR en bucle, bórralo y reconéctalo manualmente.');

  if(!rows.length){
    console.log('ℹ️  Sin sesiones previas que restaurar.');
    return;
  }

  console.log(`\n🔄 Restaurando ${rows.length} sesión(es) — una por una para no saturar Puppeteer...`);
  console.log('   (esto puede tardar varios minutos si tienes muchos números)\n');

  // ── Restaurar DE UNA EN UNA ───────────────────────────────────────────────
  // Motivo: Puppeteer/Chromium necesita tiempo para inicializar cada instancia.
  // Lanzar 2+ al mismo tiempo causa que se solapen y fallen silenciosamente.
  // El primer número siempre tarda más — Chromium arranca desde cero.
  // Los siguientes usan la instancia ya calentada y van mucho más rápido.
  const TIMEOUT_FIRST       = 180000; // 3 min para el primero (Chromium frío)
  const TIMEOUT_PER_SESSION = 90000;  // 90s para los demás
  const DELAY_BETWEEN       = 8000;   // 8s entre sesiones

  let connected = 0, failed = 0;

  // Helper para intentar conectar una sesión con timeout y reintento opcional
  const tryConnect = (r, label, timeoutMs, attempt=1) => new Promise(resolve=>{
    try{
      // Si ya hay una instancia previa del mismo ID, destruirla antes
      if(WA[r.id]?.client){ try{ WA[r.id].client.destroy(); }catch(_){} delete WA[r.id]; }

      createWASession(r.id);

      setTimeout(()=>{
        const c = WA[r.id]?.client;
        if(!c){
          console.log(`  ❌ ${label}: client no creado (intento ${attempt})`);
          resolve('no_client');
          return;
        }

        const timeout = setTimeout(()=>{
          const st = WA[r.id]?.status || '?';
          if(st !== 'connected'){
            console.log(`  ⚠️  ${label} — no conectó en ${timeoutMs/1000}s (estado: ${st}, intento ${attempt})`);
            console.log(`      → Puppeteer sigue corriendo en background, puede conectar después`);
          }
          resolve('timeout');
        }, timeoutMs);

        c.once('ready', ()=>{
          clearTimeout(timeout);
          console.log(`  ✅ ${label} — conectado`);
          resolve('ok');
        });
        c.once('auth_failure', msg=>{
          clearTimeout(timeout);
          console.log(`  🔒 ${label} — auth failure: ${msg||'?'}`);
          resolve('auth_failure');
        });
        c.once('disconnected', reason=>{
          if(WA[r.id]?.status !== 'connected'){
            clearTimeout(timeout);
            console.log(`  📵 ${label} — desconectado: ${reason||'?'}`);
            resolve('disconnected');
          }
        });
      }, 800);

    }catch(e){
      console.log(`  ❌ ${label}: ${e.message}`);
      resolve('error');
    }
  });

  for(let i=0; i<rows.length; i++){
    const r = rows[i];
    const label = r.alias ? `${r.alias} (+${r.phone_number})` : `+${r.phone_number}`;
    const isFirst = i === 0;
    const timeoutMs = isFirst ? TIMEOUT_FIRST : TIMEOUT_PER_SESSION;

    if(isFirst) console.log(`  [${i+1}/${rows.length}] Iniciando ${label}... (primer arranque — Chromium en frío, puede tardar hasta 3 min)`);
    else console.log(`  [${i+1}/${rows.length}] Iniciando ${label}...`);

    let result = await tryConnect(r, label, timeoutMs, 1);

    // Reintento automático solo para el primer número si falló por timeout
    if(isFirst && result === 'timeout' && WA[r.id]?.status !== 'connected'){
      console.log(`  🔁 ${label} — reintentando automáticamente (Chromium suele tardar más en el primer arranque)...`);
      await sleep(5000);
      result = await tryConnect(r, label, TIMEOUT_PER_SESSION, 2);
    }

    if(result === 'ok') connected++;
    else failed++;

    // Esperar entre sesiones — no lanzar la siguiente hasta que la anterior
    // haya terminado su ciclo de inicialización (aunque sea por timeout)
    if(i < rows.length-1){
      const wait = DELAY_BETWEEN + Math.floor(Math.random()*3000);
      console.log(`  ⏸  Esperando ${Math.round(wait/1000)}s antes del siguiente número...\n`);
      await sleep(wait);
    }
  }

  console.log(`\n✅ Restauración completada: ${connected} conectados, ${failed} pendientes/fallidos`);
  if(failed > 0){
    console.log(`   Los ${failed} pendientes pueden conectar solos en los próximos minutos.`);
    console.log(`   Si persiste, ve a Cuentas WSP → Reconectar.`);
  }
}

// ════ ROUTES ═════════════════════════════════════════════

// Auth
app.post('/api/auth/login',async(req,res)=>{try{await checkLicenseOnline().catch(err => console.error('[LoginSync] Error:', err.message));const{username,password}=req.body,ip=req.ip;
const activeSockets = await io.fetchSockets();
const isAlreadyConnected = activeSockets.some(s => s.user && s.user.username === username);
if (isAlreadyConnected) {
  return res.status(403).json({error:'Este usuario ya tiene una sesión activa en otra computadora.'});
}
const user=await queryOne('SELECT * FROM wavesend.usuarios WHERE username=$1 AND activo=true',[username]);if(!user){await auditLog(null,username||'unknown','LOGIN_FAILED',`IP: ${ip}`,ip);return res.status(401).json({error:'Credenciales incorrectas'});}const ok=await bcrypt.compare(password,user.password);if(!ok){await auditLog(user.id,user.username,'LOGIN_FAILED',`IP: ${ip}`,ip);return res.status(401).json({error:'Credenciales incorrectas'});}const token=jwt.sign({id:user.id,username:user.username,rol:user.rol,nombre:user.nombre},SECRET,{expiresIn:'12h'});const rt=jwt.sign({id:user.id,type:'refresh'},SECRET,{expiresIn:'30d'});REFRESH_TOKENS.set(rt,{userId:user.id,expires:Date.now()+30*24*3600*1000});await auditLog(user.id,user.username,'LOGIN',`IP: ${ip}`,ip);res.json({token,refreshToken:rt,user:{id:user.id,username:user.username,nombre:user.nombre,rol:user.rol}});}catch(e){res.status(500).json({error:e.message});}});
app.post('/api/auth/refresh',async(req,res)=>{try{const{refreshToken}=req.body;if(!refreshToken)return res.status(401).json({error:'Refresh token requerido'});const entry=REFRESH_TOKENS.get(refreshToken);if(!entry||entry.expires<Date.now())return res.status(401).json({error:'Token expirado'});let p;try{p=jwt.verify(refreshToken,SECRET);}catch(e){return res.status(401).json({error:'Token inválido'});}const user=await queryOne('SELECT * FROM wavesend.usuarios WHERE id=$1 AND activo=true',[p.id]);if(!user)return res.status(401).json({error:'Usuario no encontrado'});res.json({token:jwt.sign({id:user.id,username:user.username,rol:user.rol,nombre:user.nombre},SECRET,{expiresIn:'12h'})});}catch(e){res.status(500).json({error:e.message});}});
app.get('/api/auth/me',authMiddleware,async(req,res)=>{const u=await queryOne('SELECT id,username,nombre,rol,email,avatar_url FROM wavesend.usuarios WHERE id=$1',[req.user.id]);res.json(u);});

// ─── helper: emit usuarios list to admins only ───────────
async function emitUsuarios(){emit('usuarios_update',await query('SELECT id,username,nombre,rol,email,activo,created_at FROM wavesend.usuarios ORDER BY created_at'));}
async function emitTasks(){emit('tasks_update',await query('SELECT * FROM wavesend.v_task_stats ORDER BY created_at DESC'));}
async function emitValidators(){emit('validators_update',await query('SELECT id,name,status,progress,has_wsp,no_wsp,created_at,completed_at,jsonb_array_length(numbers) AS total FROM wavesend.validators ORDER BY created_at DESC'));}
async function emitLlamadas(){emit('llamadas_update',await query('SELECT l.*,u.nombre AS asesor_nombre FROM wavesend.llamadas l LEFT JOIN wavesend.usuarios u ON u.id=l.asesor_id ORDER BY l.created_at DESC LIMIT 200'));}

// Usuarios
app.get('/api/usuarios',authMiddleware,requireAdmin,async(_,res)=>res.json(await query('SELECT id,username,nombre,rol,email,activo,created_at FROM wavesend.usuarios ORDER BY created_at')));
app.post('/api/usuarios',authMiddleware,requireAdmin,async(req,res)=>{try{const{username,password,nombre,rol,email}=req.body;if(!username||!password)return res.status(400).json({error:'Requerido: username, password'});const hash=await bcrypt.hash(password,12);const u=await queryOne('INSERT INTO wavesend.usuarios (username,password,nombre,rol,email) VALUES ($1,$2,$3,$4,$5) RETURNING id,username,nombre,rol',[username,hash,nombre||username,rol||'asesor',email||null]);await auditLog(req.user.id,req.user.username,'CREATE_USER',`usuario: ${username}`,req.ip);await emitUsuarios();res.json(u);}catch(e){res.status(400).json({error:e.message});}});
app.put('/api/usuarios/:id',authMiddleware,requireAdmin,async(req,res)=>{try{const{nombre,rol,email,activo,password}=req.body;if(password){const h=await bcrypt.hash(password,12);await query('UPDATE wavesend.usuarios SET nombre=$1,rol=$2,email=$3,activo=$4,password=$5,updated_at=NOW() WHERE id=$6',[nombre,rol,email,activo,h,req.params.id]);}else{await query('UPDATE wavesend.usuarios SET nombre=$1,rol=$2,email=$3,activo=$4,updated_at=NOW() WHERE id=$5',[nombre,rol,email,activo,req.params.id]);}await auditLog(req.user.id,req.user.username,'UPDATE_USER',`id: ${req.params.id}`,req.ip);await emitUsuarios();res.json({ok:true});}catch(e){res.status(400).json({error:e.message});}});
app.delete('/api/usuarios/:id',authMiddleware,requireAdmin,async(req,res)=>{await query('UPDATE wavesend.usuarios SET activo=false WHERE id=$1',[req.params.id]);await auditLog(req.user.id,req.user.username,'DEACTIVATE_USER',`id: ${req.params.id}`,req.ip);await emitUsuarios();res.json({ok:true});});

// Sessions
app.get('/api/sessions',authMiddleware,async(_,res)=>res.json(await getSessionsList()));
app.post('/api/sessions',authMiddleware,requireAdmin,async(req,res)=>{
  const alias=(req.body?.alias||'').trim()||null;
  const row=await queryOne('INSERT INTO wavesend.wa_sessions (alias) VALUES ($1) RETURNING id',[alias]);
  createWASession(row.id);
  if(alias&&WA[row.id])WA[row.id].alias=alias;
  await auditLog(req.user.id,req.user.username,'CREATE_SESSION',alias||'',req.ip);
  emit('sessions_update',await getSessionsList());
  res.json({sessionId:row.id});
});
app.patch('/api/sessions/:id/alias',authMiddleware,requireAdmin,async(req,res)=>{
  const alias=(req.body?.alias||'').trim()||null;
  await query('UPDATE wavesend.wa_sessions SET alias=$1 WHERE id=$2',[alias,req.params.id]);
  if(WA[req.params.id])WA[req.params.id].alias=alias;
  emit('sessions_update',await getSessionsList());
  res.json({ok:true});
});
app.delete('/api/sessions/:id',authMiddleware,requireAdmin,async(req,res)=>{
  try{
    destroyWASession(req.params.id);
    // NULL out FK references before deleting to avoid constraint errors
    await query('UPDATE wavesend.llamadas   SET session_id=NULL WHERE session_id=$1',[req.params.id]);
    await query('UPDATE wavesend.validators SET session_id=NULL WHERE session_id=$1',[req.params.id]);
    await query('UPDATE wavesend.chats      SET session_id=NULL WHERE session_id=$1',[req.params.id]);
    await query('UPDATE wavesend.tasks      SET session_id=NULL WHERE session_id=$1',[req.params.id]);
    await query('DELETE FROM wavesend.wa_sessions WHERE id=$1',[req.params.id]);
    emit('sessions_update',await getSessionsList());
    res.json({ok:true});
  }catch(e){res.status(500).json({error:e.message});}
});
app.post('/api/sessions/cleanup',authMiddleware,requireAdmin,async(req,res)=>{
  try{
    const g=await query("SELECT id FROM wavesend.wa_sessions WHERE status IN ('disconnected','error','auth_failure','crashed','banned','qr_ready') OR (status='connected' AND phone_number IS NULL)");
    for(const x of g){
      destroyWASession(x.id);
      await query('UPDATE wavesend.llamadas   SET session_id=NULL WHERE session_id=$1',[x.id]);
      await query('UPDATE wavesend.validators SET session_id=NULL WHERE session_id=$1',[x.id]);
      await query('UPDATE wavesend.chats      SET session_id=NULL WHERE session_id=$1',[x.id]);
      await query('UPDATE wavesend.tasks      SET session_id=NULL WHERE session_id=$1',[x.id]);
      await query('DELETE FROM wavesend.wa_sessions WHERE id=$1',[x.id]);
    }
    emit('sessions_update',await getSessionsList());
    res.json({ok:true,removed:g.length});
  }catch(e){res.status(500).json({error:e.message});}
});
app.get('/api/sessions/:id/qr',async(req,res)=>{const s=WA[req.params.id];if(!s)return res.status(404).json({error:'Not found'});res.json({qr:s.qr||null,status:s.status});});
// Restringir manualmente un número
app.post('/api/sessions/:id/restrict',authMiddleware,requireAdmin,async(req,res)=>{
  const{hours=24,reason='Restricción manual'}=req.body;
  const until=new Date(Date.now()+parseInt(hours)*3600*1000);
  const restriction={hours:parseInt(hours),minutes:null,until,reason};
  if(WA[req.params.id]) await markSessionRestricted(req.params.id,restriction);
  else await query(`UPDATE wavesend.wa_sessions SET status='restricted',restricted_until=$1,restriction_reason=$2 WHERE id=$3`,[until.toISOString(),reason,req.params.id]);
  res.json({ok:true,until:until.toISOString()});
});
// Limpiar restricción
app.post('/api/sessions/:id/unrestrict',authMiddleware,requireAdmin,async(req,res)=>{
  await query(`UPDATE wavesend.wa_sessions SET status='disconnected',restricted_until=NULL,restriction_reason=NULL WHERE id=$1`,[req.params.id]);
  if(WA[req.params.id]){WA[req.params.id].status='disconnected';WA[req.params.id].restrictedUntil=null;WA[req.params.id].restricted=false;}
  emit('sessions_update',await getSessionsList());
  res.json({ok:true});
});

// Databases

// ── Etiquetas ────────────────────────────────────────────────
app.get('/api/etiquetas',authMiddleware,async(_,res)=>{
  const rows=await query('SELECT e.*,COUNT(DISTINCT d.id) AS db_count,COUNT(DISTINCT s.id) AS strat_count FROM wavesend.etiquetas e LEFT JOIN wavesend.databases d ON d.etiqueta_id=e.id LEFT JOIN wavesend.strategies s ON s.etiqueta_id=e.id GROUP BY e.id ORDER BY e.nombre');
  res.json(rows);
});
app.post('/api/etiquetas',authMiddleware,requireAdmin,async(req,res)=>{
  const{nombre,color='#6366f1',tipo='both'}=req.body;
  if(!nombre)return res.status(400).json({error:'Nombre requerido'});
  try{
    const e=await queryOne('INSERT INTO wavesend.etiquetas(nombre,color,tipo,created_by) VALUES($1,$2,$3,$4) RETURNING *',[nombre.trim(),color,tipo,req.user.id]);
    res.json(e);
  }catch(e){ if(e.code==='23505')return res.status(400).json({error:'Ya existe esa etiqueta'}); res.status(500).json({error:e.message}); }
});
app.put('/api/etiquetas/:id',authMiddleware,requireAdmin,async(req,res)=>{
  const{nombre,color,tipo}=req.body;
  const e=await queryOne('UPDATE wavesend.etiquetas SET nombre=$1,color=$2,tipo=$3 WHERE id=$4 RETURNING *',[nombre,color,tipo,req.params.id]);
  res.json(e);
});
app.delete('/api/etiquetas/:id',authMiddleware,requireAdmin,async(req,res)=>{
  await query('UPDATE wavesend.databases SET etiqueta_id=NULL WHERE etiqueta_id=$1',[req.params.id]);
  await query('UPDATE wavesend.strategies SET etiqueta_id=NULL WHERE etiqueta_id=$1',[req.params.id]);
  await query('DELETE FROM wavesend.etiquetas WHERE id=$1',[req.params.id]);
  res.json({ok:true});
});
app.patch('/api/databases/:id/etiqueta',authMiddleware,requireAdmin,async(req,res)=>{
  const{etiquetaId}=req.body;
  await query('UPDATE wavesend.databases SET etiqueta_id=$1 WHERE id=$2',[etiquetaId||null,req.params.id]);
  res.json({ok:true});
});
app.patch('/api/strategies/:id/etiqueta',authMiddleware,requireAdmin,async(req,res)=>{
  const{etiquetaId}=req.body;
  await query('UPDATE wavesend.strategies SET etiqueta_id=$1 WHERE id=$2',[etiquetaId||null,req.params.id]);
  res.json({ok:true});
});

app.get('/api/databases',authMiddleware,async(_,res)=>res.json(await query('SELECT d.id,d.name,d.headers,d.row_count,d.created_at,d.etiqueta_id,e.nombre AS etiqueta_nombre,e.color AS etiqueta_color FROM wavesend.databases d LEFT JOIN wavesend.etiquetas e ON e.id=d.etiqueta_id ORDER BY d.created_at DESC')));
app.post('/api/databases',authMiddleware,upload.single('file'),async(req,res)=>{try{if(!req.file)return res.status(400).json({error:'Archivo requerido'});const wb=XLSX.read(req.file.buffer,{type:'buffer'});const rows=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{defval:''});if(!rows.length)return res.status(400).json({error:'Archivo vacío'});const db=await queryOne('INSERT INTO wavesend.databases (name,headers,rows,row_count,created_by) VALUES ($1,$2,$3::jsonb,$4,$5) RETURNING id,name,row_count,headers',[req.body.name||req.file.originalname,JSON.stringify(Object.keys(rows[0])),JSON.stringify(rows),rows.length,req.user.id]);await auditLog(req.user.id,req.user.username,'UPLOAD_DB',`${db.name}: ${rows.length}`,req.ip);emit('databases_update',await query('SELECT id,name,headers,row_count,created_at FROM wavesend.databases ORDER BY created_at DESC'));res.json(db);}catch(e){res.status(500).json({error:e.message});}});
app.delete('/api/databases/:id',authMiddleware,requireAdmin,async(req,res)=>{await query('DELETE FROM wavesend.databases WHERE id=$1',[req.params.id]);emit('databases_update',await query('SELECT id,name,headers,row_count,created_at FROM wavesend.databases ORDER BY created_at DESC'));res.json({ok:true});});
app.post('/api/databases/:id/preview',authMiddleware,async(req,res)=>{const db=await queryOne('SELECT rows,headers FROM wavesend.databases WHERE id=$1',[req.params.id]);if(!db)return res.status(404).json({error:'Not found'});const filtered=applyFilters(db.rows,req.body.filters||[]);res.json({total:db.rows.length,filtered:filtered.length,preview:filtered.slice(0,10)});});
app.get('/api/databases/:id/first-row',authMiddleware,async(req,res)=>{const db=await queryOne('SELECT rows FROM wavesend.databases WHERE id=$1',[req.params.id]);if(!db||!db.rows?.length)return res.json({row:null});res.json({row:db.rows[0]});});
app.get('/api/sample-excel',(_,res)=>{const data=[{telefono:'+51987654321',nombre:'Juan Pérez',dni:'12345678',empresa:'TechCorp',ciudad:'Lima',descuento:'20'},{telefono:'+51912345678',nombre:'María García',dni:'87654321',empresa:'StartupXYZ',ciudad:'Cusco',descuento:'15'}];const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(data),'Contactos');res.setHeader('Content-Disposition','attachment; filename=contactos-ejemplo.xlsx');res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.send(XLSX.write(wb,{type:'buffer',bookType:'xlsx'}));});

// Strategies
app.get('/api/strategies',authMiddleware,async(_,res)=>res.json(await query('SELECT s.*,e.nombre AS etiqueta_nombre,e.color AS etiqueta_color FROM wavesend.strategies s LEFT JOIN wavesend.etiquetas e ON e.id=s.etiqueta_id ORDER BY s.created_at DESC')));
app.post('/api/strategies',authMiddleware,async(req,res)=>{try{const{id,name,databaseId,filters,description}=req.body;let result;if(id){await query('UPDATE wavesend.strategies SET name=$1,database_id=$2,filters=$3::jsonb,description=$4,updated_at=NOW() WHERE id=$5',[name,databaseId,JSON.stringify(filters||[]),description||'',id]);result=await queryOne('SELECT * FROM wavesend.strategies WHERE id=$1',[id]);}else{result=await queryOne('INSERT INTO wavesend.strategies (name,database_id,filters,description,created_by) VALUES ($1,$2,$3::jsonb,$4,$5) RETURNING *',[name,databaseId,JSON.stringify(filters||[]),description||'',req.user.id]);}emit('strategies_update',await query('SELECT * FROM wavesend.strategies ORDER BY created_at DESC'));res.json(result);}catch(e){res.status(500).json({error:e.message});}});
app.put('/api/strategies/:id',authMiddleware,async(req,res)=>{const{name,databaseId,filters,description}=req.body;await query('UPDATE wavesend.strategies SET name=$1,database_id=$2,filters=$3::jsonb,description=$4,updated_at=NOW() WHERE id=$5',[name,databaseId,JSON.stringify(filters||[]),description||'',req.params.id]);const r=await queryOne('SELECT * FROM wavesend.strategies WHERE id=$1',[req.params.id]);emit('strategies_update',await query('SELECT * FROM wavesend.strategies ORDER BY created_at DESC'));res.json(r);});
app.delete('/api/strategies/:id',authMiddleware,requireAdmin,async(req,res)=>{await query('DELETE FROM wavesend.strategies WHERE id=$1',[req.params.id]);emit('strategies_update',await query('SELECT * FROM wavesend.strategies ORDER BY created_at DESC'));res.json({ok:true});});

// Templates
app.get('/api/templates',authMiddleware,async(_,res)=>res.json(await query('SELECT * FROM wavesend.templates ORDER BY created_at')));
app.post('/api/templates',authMiddleware,async(req,res)=>{const t=await queryOne('INSERT INTO wavesend.templates (name,emoji,body,tags,created_by) VALUES ($1,$2,$3,$4::jsonb,$5) RETURNING *',[req.body.name,req.body.emoji||'📋',req.body.body,JSON.stringify(req.body.tags||[]),req.user.id]);emit('templates_update',await query('SELECT * FROM wavesend.templates ORDER BY created_at'));res.json(t);});
app.delete('/api/templates/:id',authMiddleware,async(req,res)=>{await query('DELETE FROM wavesend.templates WHERE id=$1',[req.params.id]);emit('templates_update',await query('SELECT * FROM wavesend.templates ORDER BY created_at'));res.json({ok:true});});

// Tasks
app.get('/api/tasks',authMiddleware,async(req,res)=>{const rows=req.user.rol==='admin'?await query('SELECT * FROM wavesend.v_task_stats ORDER BY created_at DESC'):await query('SELECT vt.* FROM wavesend.v_task_stats vt JOIN wavesend.task_assignments ta ON ta.task_id=vt.id WHERE ta.usuario_id=$1 ORDER BY vt.created_at DESC',[req.user.id]);res.json(rows);});
app.post('/api/tasks',authMiddleware,requireAdmin,upload.single('media'),async(req,res)=>{try{const body=req.body,config=typeof body.config==='string'?JSON.parse(body.config):(body.config||{});let mb=null,mt=null,mn=null;if(req.file){mb=req.file.buffer.toString('base64');mt=req.file.mimetype;mn=req.file.originalname;}const sendTime=body.sendTime||null; const task=await queryOne('INSERT INTO wavesend.tasks (name,strategy_id,session_id,message,config,media_base64,media_type,media_name,scheduled_at,send_time,status,created_by) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12) RETURNING *',[body.name||`Tarea ${new Date().toLocaleString()}`,body.strategyId||null,body.sessionId||null,body.message||'',JSON.stringify(config),mb,mt,mn,body.scheduledAt||null,sendTime,body.scheduledAt?'scheduled':'pending',req.user.id]);if(body.asesores){const ids=typeof body.asesores==='string'?JSON.parse(body.asesores):body.asesores;for(const uid of ids)await query('INSERT INTO wavesend.task_assignments (task_id,usuario_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[task.id,uid]);}await auditLog(req.user.id,req.user.username,'CREATE_TASK',task.name,req.ip);await emitTasks();res.json(task);const sessionIds = typeof body.sessionIds==='string' ? JSON.parse(body.sessionIds) : (body.sessionIds||[]);
    // If multi-session: save session_ids and use runTaskMulti
    if(sessionIds.length>1){
      await query('UPDATE wavesend.tasks SET session_ids=$1::jsonb WHERE id=$2',[JSON.stringify(sessionIds),task.id]);
      if(!body.scheduledAt)setTimeout(()=>runTaskMulti(task.id),400);
    }else{
      if(!body.scheduledAt)setTimeout(()=>runTask(task.id),400);
    }}catch(e){res.status(500).json({error:e.message});}});
app.post('/api/tasks/:id/stop',authMiddleware,async(req,res)=>{await query("UPDATE wavesend.tasks SET status='stopped',completed_at=NOW() WHERE id=$1",[req.params.id]);await emitTasks();res.json({ok:true});});
app.post('/api/tasks/:id/pause',authMiddleware,async(req,res)=>{await query("UPDATE wavesend.tasks SET status='paused' WHERE id=$1",[req.params.id]);await emitTasks();res.json({ok:true});});
app.post('/api/tasks/:id/resume',authMiddleware,async(req,res)=>{await emitTasks();runTask(req.params.id,false,true);res.json({ok:true});});
app.delete('/api/tasks/:id',authMiddleware,requireAdmin,async(req,res)=>{await query('DELETE FROM wavesend.tasks WHERE id=$1',[req.params.id]);await emitTasks();res.json({ok:true});});
app.get('/api/tasks/search-client',authMiddleware,async(req,res)=>{
  try{
    const q=String(req.query.q||'').trim();
    if(q.length<2)return res.json([]);
    const bare=q.replace(/\D/g,'');
    const pattern='%'+q.toLowerCase()+'%';
    const phonePattern=bare.length>=4?'%'+bare+'%':null;
    // Buscar en task_logs por nombre, phone, y unir con datos de base de datos
    const rows=await query(
      `SELECT DISTINCT ON (tl.phone)
         tl.phone, tl.name, tl.status, tl.created_at,
         t.name AS task_name, t.id AS task_id,
         ta.usuario_id,
         u.nombre AS asesor_nombre,
         db_row.data AS db_data
       FROM wavesend.task_logs tl
       JOIN wavesend.tasks t ON t.id=tl.task_id
       LEFT JOIN wavesend.task_assignments ta ON ta.task_id=tl.task_id
       LEFT JOIN wavesend.usuarios u ON u.id=ta.usuario_id
       LEFT JOIN LATERAL (
         SELECT jsonb_build_object('nombre', c.nombre, 'email', c.email, 'empresa', c.empresa, 'dni', c.dni, 'ciudad', c.ciudad, 'phone', c.phone) AS data
         FROM wavesend.contactos c
         WHERE c.phone LIKE '%'||RIGHT(tl.phone,9)
         LIMIT 1
       ) db_row ON true
       WHERE tl.status='sent'
         AND (
           LOWER(tl.name) LIKE $1
           ${phonePattern?'OR tl.phone LIKE $2':''}
           OR EXISTS (
             SELECT 1 FROM wavesend.contactos c
             WHERE c.phone LIKE '%'||RIGHT(tl.phone,9)
               AND (LOWER(c.nombre) LIKE $1 ${phonePattern?'OR c.phone LIKE $2':''} OR LOWER(c.dni::text) LIKE $1)
           )
         )
       ORDER BY tl.phone, tl.created_at DESC
       LIMIT 30`,
      phonePattern?[pattern,phonePattern]:[pattern]
    );
    res.json(rows);
  }catch(e){res.status(500).json({error:e.message});}
});

app.get('/api/tasks/:id/logs',authMiddleware,async(req,res)=>{const{page=1,limit=100}=req.query,offset=(parseInt(page)-1)*parseInt(limit);const logs=await query('SELECT * FROM wavesend.task_logs WHERE task_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3',[req.params.id,limit,offset]);const total=await queryOne('SELECT COUNT(*) FROM wavesend.task_logs WHERE task_id=$1',[req.params.id]);res.json({logs,total:parseInt(total?.count||0),page:parseInt(page)});});
app.post('/api/tasks/:id/assign',authMiddleware,requireAdmin,async(req,res)=>{const{asesores}=req.body;await query('DELETE FROM wavesend.task_assignments WHERE task_id=$1',[req.params.id]);for(const uid of(asesores||[]))await query('INSERT INTO wavesend.task_assignments (task_id,usuario_id) VALUES ($1,$2)',[req.params.id,uid]);await auditLog(req.user.id,req.user.username,'ASSIGN_TASK',`task ${req.params.id}`,req.ip);await emitTasks();res.json({ok:true});});
app.post('/api/tasks/:id/reassign',authMiddleware,requireAdmin,async(req,res)=>{
  try{
    const{newSessionId}=req.body;
    if(!newSessionId)return res.status(400).json({error:'newSessionId requerido'});
    if(!isSessAlive(newSessionId))return res.status(400).json({error:'Sesión no disponible o no conectada'});
    const task=await queryOne('SELECT * FROM wavesend.tasks WHERE id=$1',[req.params.id]);
    if(!task)return res.status(404).json({error:'Tarea no encontrada'});
    // Update session and reset to pending/running
    await query('UPDATE wavesend.tasks SET session_id=$1,status=\'pending\',error_msg=NULL,completed_at=NULL WHERE id=$2',[newSessionId,req.params.id]);
    await auditLog(req.user.id,req.user.username,'REASSIGN_TASK',`Tarea ${task.name} → sesión ${newSessionId}`,req.ip);
    await emitTasks();
    res.json({ok:true});
    // Resume from where it left off
    setTimeout(()=>runTask(req.params.id,false,true),500);
  }catch(e){res.status(500).json({error:e.message});}
});

app.post('/api/tasks/:id/retry-failed',authMiddleware,requireAdmin,async(req,res)=>{const task=await queryOne('SELECT * FROM wavesend.tasks WHERE id=$1',[req.params.id]);if(!task)return res.status(404).json({error:'Not found'});const fc=await queryOne("SELECT COUNT(*) FROM wavesend.task_logs WHERE task_id=$1 AND status IN ('error','not_on_wsp','invalid')",[req.params.id]);if(!parseInt(fc?.count||0))return res.status(400).json({error:'Sin fallidos para reintentar'});await emitTasks();res.json({ok:true,failedCount:parseInt(fc.count)});setTimeout(()=>runTask(req.params.id,true),400);});

// ── Editar tarea pendiente/stopped ──────────────────────────────────────
app.put('/api/tasks/:id',authMiddleware,requireAdmin,upload.single('media'),async(req,res)=>{
  try{
    const task=await queryOne('SELECT * FROM wavesend.tasks WHERE id=$1',[req.params.id]);
    if(!task)return res.status(404).json({error:'Tarea no encontrada'});
    if(!['pending','stopped','completed','failed','scheduled'].includes(task.status))
      return res.status(400).json({error:`No se puede editar una tarea en estado "${task.status}"`});
    const body=req.body,config=typeof body.config==='string'?JSON.parse(body.config):(body.config||task.config||{});
    let mb=task.media_base64,mt=task.media_type,mn=task.media_name;
    if(req.file){mb=req.file.buffer.toString('base64');mt=req.file.mimetype;mn=req.file.originalname;}
    await query(
      'UPDATE wavesend.tasks SET name=$1,strategy_id=$2,session_id=$3,message=$4,config=$5::jsonb,media_base64=$6,media_type=$7,media_name=$8,scheduled_at=$9,status=$10 WHERE id=$11',
      [body.name||task.name,body.strategyId!==undefined?body.strategyId:task.strategy_id,
       body.sessionId!==undefined?body.sessionId:task.session_id,
       body.message!==undefined?body.message:task.message,JSON.stringify(config),
       mb,mt,mn,body.scheduledAt!==undefined?body.scheduledAt:task.scheduled_at,
       body.scheduledAt?'scheduled':'pending',req.params.id]
    );
    if(body.asesores!==undefined){
      const ids=typeof body.asesores==='string'?JSON.parse(body.asesores):body.asesores;
      await query('DELETE FROM wavesend.task_assignments WHERE task_id=$1',[req.params.id]);
      for(const uid of(ids||[]))await query('INSERT INTO wavesend.task_assignments (task_id,usuario_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[req.params.id,uid]);
    }
    await auditLog(req.user.id,req.user.username,'EDIT_TASK',task.name,req.ip);
    await emitTasks();
    res.json({ok:true});
  }catch(e){res.status(500).json({error:e.message});}
});

// ── Clonar/reutilizar tarea (crea copia en estado pending) ──────────────
app.post('/api/tasks/:id/clone',authMiddleware,requireAdmin,async(req,res)=>{
  try{
    const src=await queryOne('SELECT * FROM wavesend.tasks WHERE id=$1',[req.params.id]);
    if(!src)return res.status(404).json({error:'Tarea no encontrada'});
    const newName=(req.body.name||`${src.name} (copia)`);
    const newTask=await queryOne(
      'INSERT INTO wavesend.tasks (name,strategy_id,session_id,message,config,media_base64,media_type,media_name,scheduled_at,status,created_by) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11) RETURNING *',
      [newName,src.strategy_id,src.session_id,src.message,
       JSON.stringify(src.config||{}),src.media_base64,src.media_type,src.media_name,
       req.body.scheduledAt||null,req.body.scheduledAt?'scheduled':'pending',req.user.id]
    );
    const assigns=await query('SELECT usuario_id FROM wavesend.task_assignments WHERE task_id=$1',[src.id]);
    for(const a of assigns)await query('INSERT INTO wavesend.task_assignments (task_id,usuario_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[newTask.id,a.usuario_id]);
    await auditLog(req.user.id,req.user.username,'CLONE_TASK',`${src.name} => ${newName}`,req.ip);
    await emitTasks();
    res.json(newTask);
    if(!req.body.scheduledAt&&!req.body.noRun)setTimeout(()=>runTask(newTask.id),400);
  }catch(e){res.status(500).json({error:e.message});}
});

// ── Sesiones bloqueadas por tareas activas ──────────────────────────────
app.get('/api/sessions/locked',authMiddleware,async(_,res)=>{
  try{
    const active=await query(
      "SELECT DISTINCT session_id FROM wavesend.tasks WHERE status IN ('running','paused','blocked','sleeping') AND session_id IS NOT NULL"
    );
    res.json({locked:active.map(r=>r.session_id)});
  }catch(e){res.status(500).json({error:e.message});}
});

// ── Preview de plantilla con datos reales de la base ────────────────────
app.post('/api/templates/preview',authMiddleware,async(req,res)=>{
  try{
    const{template,databaseId,rowIndex=0,filters=[]}=req.body;
    if(!template)return res.status(400).json({error:'template requerido'});
    let row={};
    if(databaseId){
      const db=await queryOne('SELECT rows FROM wavesend.databases WHERE id=$1',[databaseId]);
      if(db&&db.rows&&db.rows.length){
        const filtered=applyFilters(db.rows,filters);
        row=filtered[Math.min(rowIndex,filtered.length-1)]||db.rows[0]||{};
      }
    }
    const preview=personalizeMsg(template,row);
    const unresolved=[...new Set((preview.match(/\{(\w+)\}/g)||[]))];
    res.json({preview,row,unresolved});
  }catch(e){res.status(500).json({error:e.message});}
});


// Fix existing chat names from DB — run once after upgrade
app.post('/api/chats/fix-names', authMiddleware, requireAdmin, async (req, res) => {
  try {
    // Find chats where name is just a number (phone)
    const chats = await query(`
      SELECT id, phone, name FROM wavesend.chats
      WHERE name ~ '^\\+?[0-9]+$' OR name = phone
      LIMIT 500
    `);
    let fixed = 0;
    for (const chat of chats) {
      const ci = await findClientData(chat.phone);
      if (ci?.data?.nombre || ci?.data?.name) {
        const newName = ci.data.nombre || ci.data.name;
        await query('UPDATE wavesend.chats SET name=$1, client_data=$2, db_name=$3 WHERE id=$4',
          [newName, JSON.stringify(ci.data), ci.dbName, chat.id]);
        fixed++;
      }
    }
    await emitChatsToAll();
    res.json({ ok: true, total: chats.length, fixed });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Chats
app.get('/api/chats',authMiddleware,async(req,res)=>{
  const{page=1,limit=100,etiqueta,status,q}=req.query,offset=(parseInt(page)-1)*parseInt(limit);
  let sql,params;
  // Use 'ch' alias to avoid conflict with internal view alias 'c'
  const knownFilter=`(
    ch.task_id IS NOT NULL
    OR EXISTS (SELECT 1 FROM wavesend.contactos ct WHERE ct.phone LIKE '%' || RIGHT(ch.phone,9))
    OR EXISTS (SELECT 1 FROM wavesend.task_logs tl WHERE tl.phone LIKE '%' || RIGHT(ch.phone,9) AND tl.status='sent')
  )`;
  if(req.user.rol==='admin'){
    params=[];
    sql=`SELECT * FROM wavesend.v_chats_completo ch WHERE ${knownFilter}`;
    if(q){params.push(`%${q}%`);const n=params.length;sql+=` AND (ch.name ILIKE $${n} OR ch.phone LIKE $${n})`;}
    if(etiqueta){params.push(`["${etiqueta}"]`);sql+=` AND ch.etiquetas @> $${params.length}::jsonb`;}
    if(status){params.push(status);sql+=` AND ch.status=$${params.length}`;}
    sql+=` ORDER BY ch.last_at DESC NULLS LAST LIMIT ${limit} OFFSET ${offset}`;
  }else{
    params=[req.user.id];
    sql=`SELECT DISTINCT ch.* FROM wavesend.v_chats_completo ch
         WHERE ch.assigned_to=$1
         AND ${knownFilter}`;
    if(q){params.push(`%${q}%`);const n=params.length;sql+=` AND (ch.name ILIKE $${n} OR ch.phone LIKE $${n})`;}
    if(etiqueta){params.push(`["${etiqueta}"]`);sql+=` AND ch.etiquetas @> $${params.length}::jsonb`;}
    if(status){params.push(status);sql+=` AND ch.status=$${params.length}`;}
    sql+=` ORDER BY ch.last_at DESC NULLS LAST LIMIT ${limit} OFFSET ${offset}`;
  }
  res.json(await query(sql,params));
});
app.get('/api/chats/:id',authMiddleware,async(req,res)=>{const chat=await queryOne('SELECT * FROM wavesend.v_chats_completo WHERE id=$1',[req.params.id]);if(!chat)return res.status(404).json({error:'Chat no encontrado'});if(req.user.rol!=='admin'){const ok=await queryOne('SELECT 1 FROM wavesend.chats WHERE id=$1 AND assigned_to=$2',[req.params.id,req.user.id]);if(!ok)return res.status(403).json({error:'Sin acceso a este chat'});}await query('UPDATE wavesend.chats SET unread=0 WHERE id=$1',[req.params.id]);if(!chat.client_data||Object.keys(chat.client_data||{}).length===0){const ci=await findClientData(chat.phone);if(ci){chat.client_data=ci.data;chat.db_name=ci.dbName;}}const messages=await query('SELECT * FROM wavesend.chat_messages WHERE chat_id=$1 ORDER BY created_at ASC',[req.params.id]);res.json({...chat,messages});});
app.post('/api/chats/:id/send',authMiddleware,async(req,res)=>{try{const chat=await queryOne('SELECT * FROM wavesend.chats WHERE id=$1',[req.params.id]);if(!chat)return res.status(404).json({error:'Chat no encontrado'});if(req.user.rol!=='admin'){const ok=await queryOne('SELECT 1 FROM wavesend.chats WHERE id=$1 AND assigned_to=$2',[req.params.id,req.user.id]);if(!ok)return res.status(403).json({error:'Sin acceso'});}const sess=WA[chat.session_id];if(!sess||sess.status!=='connected')return res.status(400).json({error:`Sesión desconectada (${sess?.status||'sin sesión'})`});const{text}=req.body;if(!text?.trim())return res.status(400).json({error:'Mensaje vacío'});
// Obtener número real para el JID — puede que chat.phone sea el JID distorsionado
// Buscar el número canónico: primero en client_data, luego en task_logs
let realPhone=chat.phone;
try{
  // Intentar obtener número real desde task_logs (el que se usó al enviar la campaña)
  const tlPhone=await queryOne(
    `SELECT tl.phone FROM wavesend.task_logs tl
     WHERE (tl.phone LIKE $1 OR tl.phone LIKE $2) AND tl.status='sent'
     ORDER BY tl.created_at DESC LIMIT 1`,
    ['%'+chat.phone.slice(-9), '%'+chat.phone.slice(-10)]
  );
  if(tlPhone?.phone) realPhone=tlPhone.phone;
  // También revisar client_data si tiene phone real
  if(chat.client_data?.phone) realPhone=String(chat.client_data.phone).replace(/\D/g,'');
}catch(_){}

// Enviar mensaje — primero intentar getChatById con número real,
// con fallback a sendMessage directo
const jid=`${realPhone}@c.us`;
let sent=false;
try{
  const wc=await Promise.race([
    sess.client.getChatById(jid).catch(()=>null),
    new Promise(r=>setTimeout(()=>r(null),4000))
  ]);
  if(wc && typeof wc==='object' && typeof wc.sendMessage==='function'){
    await wc.sendMessage(text.trim());
    sent=true;
  }
}catch(_){}
if(!sent) await sess.client.sendMessage(jid,text.trim());
const sentAt=appSqlDate();
const msg=await queryOne('INSERT INTO wavesend.chat_messages (chat_id,from_me,text,created_at) VALUES ($1,true,$2,$3) RETURNING *',[chat.id,text.trim(),sentAt]);await query('UPDATE wavesend.chats SET last_msg=$1,last_at=$2 WHERE id=$3',[text.trim(),sentAt,chat.id]);await query('UPDATE wavesend.wa_sessions SET msg_count=msg_count+1 WHERE id=$1',[chat.session_id]);await auditLog(req.user.id,req.user.username,'SEND_MSG',`→ +${chat.phone}: ${text.slice(0,60)}`,req.ip);emit('msg_sent',{chatId:chat.id,message:msg});res.json({ok:true,message:msg});}catch(e){console.error('send error:',e.message);res.status(500).json({error:e.message});}});
app.post('/api/chats/:id/read',authMiddleware,async(req,res)=>{await query('UPDATE wavesend.chats SET unread=0 WHERE id=$1',[req.params.id]);res.json({ok:true});});
app.post('/api/chats/:id/assign',authMiddleware,requireAdmin,async(req,res)=>{await query('UPDATE wavesend.chats SET assigned_to=$1 WHERE id=$2',[req.body.userId,req.params.id]);await auditLog(req.user.id,req.user.username,'ASSIGN_CHAT',`chat ${req.params.id}`,req.ip);await emitChatsToAll();res.json({ok:true});});
app.post('/api/chats/:id/status',authMiddleware,async(req,res)=>{await query('UPDATE wavesend.chats SET status=$1 WHERE id=$2',[req.body.status,req.params.id]);await emitChatsToAll();res.json({ok:true});});
app.post('/api/chats/:id/etiqueta',authMiddleware,async(req,res)=>{const{etiqueta,action}=req.body;const chat=await queryOne('SELECT etiquetas FROM wavesend.chats WHERE id=$1',[req.params.id]);if(!chat)return res.status(404).json({error:'Not found'});let tags=chat.etiquetas||[];if(action==='add'&&!tags.includes(etiqueta))tags.push(etiqueta);if(action==='remove')tags=tags.filter(t=>t!==etiqueta);await query('UPDATE wavesend.chats SET etiquetas=$1::jsonb WHERE id=$2',[JSON.stringify(tags),req.params.id]);await emitChatsToAll();res.json({ok:true,etiquetas:tags});});
app.get('/api/chats/:id/notas',authMiddleware,async(req,res)=>{res.json(await query('SELECT * FROM wavesend.chat_notas WHERE chat_id=$1 ORDER BY created_at ASC',[req.params.id]));});
app.post('/api/chats/:id/notas',authMiddleware,async(req,res)=>{const n=await queryOne('INSERT INTO wavesend.chat_notas (chat_id,usuario_id,texto) VALUES ($1,$2,$3) RETURNING *',[req.params.id,req.user.id,req.body.texto]);emit('nota_added',{chatId:req.params.id,nota:n});res.json(n);});
app.delete('/api/chats/notas/:notaId',authMiddleware,async(req,res)=>{await query('DELETE FROM wavesend.chat_notas WHERE id=$1 AND usuario_id=$2',[req.params.notaId,req.user.id]);emit('nota_deleted',{notaId:req.params.notaId});res.json({ok:true});});

// CRM
app.get('/api/crm/contactos',authMiddleware,async(req,res)=>{const{q,etiqueta,page=1,limit=100}=req.query,offset=(parseInt(page)-1)*parseInt(limit);const params=[];let sql;if(req.user.rol==='admin'){sql='SELECT c.*,u.nombre AS asesor_nombre FROM wavesend.contactos c LEFT JOIN wavesend.usuarios u ON u.id=c.assigned_to WHERE c.blacklist=false';}else{params.push(req.user.id);sql='SELECT c.*,u.nombre AS asesor_nombre FROM wavesend.contactos c LEFT JOIN wavesend.usuarios u ON u.id=c.assigned_to WHERE c.blacklist=false AND c.assigned_to=$1';}if(q){params.push(`%${q}%`);const n=params.length;sql+=` AND (c.nombre ILIKE $${n} OR c.phone ILIKE $${n} OR c.empresa ILIKE $${n} OR c.dni ILIKE $${n})`;}if(etiqueta){params.push(`["${etiqueta}"]`);sql+=` AND c.etiquetas @> $${params.length}::jsonb`;}sql+=` ORDER BY c.updated_at DESC LIMIT ${limit} OFFSET ${offset}`;res.json(await query(sql,params));});
app.get('/api/crm/contactos/:id',authMiddleware,async(req,res)=>{const c=await queryOne('SELECT * FROM wavesend.contactos WHERE id=$1',[req.params.id]);if(!c)return res.status(404).json({error:'Not found'});if(req.user.rol!=='admin'&&c.assigned_to!==req.user.id)return res.status(403).json({error:'Sin acceso'});const chats=await query('SELECT id,last_msg,last_at,status FROM wavesend.chats WHERE phone=$1 ORDER BY last_at DESC LIMIT 10',[c.phone]);const llamadas=await query('SELECT l.*,u.nombre AS asesor_nombre FROM wavesend.llamadas l LEFT JOIN wavesend.usuarios u ON u.id=l.asesor_id WHERE l.phone=$1 ORDER BY l.created_at DESC LIMIT 20',[c.phone]);res.json({...c,chats,llamadas});});
app.put('/api/crm/contactos/:id',authMiddleware,async(req,res)=>{const{nombre,email,empresa,dni,ciudad,etiquetas,notas}=req.body;await query('UPDATE wavesend.contactos SET nombre=$1,email=$2,empresa=$3,dni=$4,ciudad=$5,etiquetas=$6::jsonb,notas=$7,updated_at=NOW() WHERE id=$8',[nombre,email,empresa,dni,ciudad,JSON.stringify(etiquetas||[]),notas,req.params.id]);emit('crm_update',{id:req.params.id,nombre,email,empresa});res.json({ok:true});});
app.post('/api/crm/cargar-base',authMiddleware,requireAdmin,upload.single('file'),async(req,res)=>{try{const{asesorId,nombre}=req.body;if(!req.file)return res.status(400).json({error:'Archivo requerido'});if(!asesorId)return res.status(400).json({error:'asesorId requerido'});const wb=XLSX.read(req.file.buffer,{type:'buffer'});const rows=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{defval:''});if(!rows.length)return res.status(400).json({error:'Archivo vacío'});let inserted=0,updated=0;for(const row of rows){const phone=String(row.telefono||row.phone||row.numero||row.number||row.tel||'').replace(/\D/g,'');if(!phone||phone.length<7)continue;const nc=row.nombre||row.name||null;const ex=await queryOne('SELECT id FROM wavesend.contactos WHERE phone=$1',[phone]);if(ex){await query('UPDATE wavesend.contactos SET nombre=COALESCE($1,nombre),email=COALESCE($2,email),empresa=COALESCE($3,empresa),dni=COALESCE($4,dni),ciudad=COALESCE($5,ciudad),custom_data=$6,assigned_to=$7,updated_at=NOW() WHERE id=$8',[nc,row.email||null,row.empresa||null,row.dni||null,row.ciudad||null,JSON.stringify(row),asesorId,ex.id]);updated++;}else{await query('INSERT INTO wavesend.contactos (phone,nombre,email,empresa,dni,ciudad,custom_data,assigned_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',[phone,nc,row.email||null,row.empresa||null,row.dni||null,row.ciudad||null,JSON.stringify(row),asesorId]);inserted++;}}await auditLog(req.user.id,req.user.username,'CRM_LOAD',`${nombre||req.file.originalname}: ${inserted} nuevos`,req.ip);emit('crm_loaded',{inserted,updated,total:rows.length});res.json({ok:true,inserted,updated,total:rows.length});}catch(e){res.status(500).json({error:e.message});}});
app.post('/api/crm/contactos/:id/asignar',authMiddleware,requireAdmin,async(req,res)=>{await query('UPDATE wavesend.contactos SET assigned_to=$1 WHERE id=$2',[req.body.asesorId,req.params.id]);emit('crm_update',{id:req.params.id,assigned_to:req.body.asesorId});res.json({ok:true});});

// Count contacts per asesor (for quitar-base preview)
app.get('/api/crm/contactos/count',authMiddleware,requireAdmin,async(req,res)=>{
  const{asesorId}=req.query;
  if(!asesorId)return res.json({count:0});
  const r=await queryOne('SELECT COUNT(*) FROM wavesend.contactos WHERE assigned_to=$1 AND blacklist=false',[asesorId]);
  res.json({count:parseInt(r?.count||0)});
});

// Quitar base asignada a un asesor (desasignar todos sus contactos)
app.post('/api/crm/quitar-base',authMiddleware,requireAdmin,async(req,res)=>{
  try{
    const{asesorId}=req.body;
    if(!asesorId)return res.status(400).json({error:'asesorId requerido'});
    const result=await query('UPDATE wavesend.contactos SET assigned_to=NULL WHERE assigned_to=$1',[asesorId]);
    const removed=result.rowCount||0;
    await auditLog(req.user.id,req.user.username,'CRM_QUITAR_BASE',`Desasignados ${removed} contactos de asesor ${asesorId}`,req.ip);
    emit('crm_loaded',{removed,total:removed});
    res.json({ok:true,removed});
  }catch(e){res.status(500).json({error:e.message});}
});

// Llamadas
app.post('/api/llamadas',authMiddleware,async(req,res)=>{try{const{sessionId,phone,contactName,nota,estado}=req.body;if(!sessionId)return res.status(400).json({error:'sessionId requerido'});if(!phone)return res.status(400).json({error:'phone requerido'});const sess=WA[sessionId];if(!sess||sess.status!=='connected')return res.status(400).json({error:'Sesión no disponible'});const raw=String(phone).replace(/\D/g,'');const call=await queryOne('INSERT INTO wavesend.llamadas (asesor_id,session_id,phone,contact_name,estado,notas) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',[req.user.id,sessionId,raw,contactName||null,estado||'iniciada',nota||null]);await auditLog(req.user.id,req.user.username,'CALL',`→ +${raw}`,req.ip);await emitLlamadas();res.json({ok:true,callId:call.id,phone:raw});}catch(e){res.status(500).json({error:e.message});}});
app.get('/api/llamadas',authMiddleware,async(req,res)=>{const rows=req.user.rol==='admin'?await query('SELECT l.*,u.nombre AS asesor_nombre FROM wavesend.llamadas l LEFT JOIN wavesend.usuarios u ON u.id=l.asesor_id ORDER BY l.created_at DESC LIMIT 200'):await query('SELECT l.*,u.nombre AS asesor_nombre FROM wavesend.llamadas l LEFT JOIN wavesend.usuarios u ON u.id=l.asesor_id WHERE l.asesor_id=$1 ORDER BY l.created_at DESC LIMIT 200',[req.user.id]);res.json(rows);});
app.put('/api/llamadas/:id',authMiddleware,async(req,res)=>{const{estado,duracionSeg,notas}=req.body;await query('UPDATE wavesend.llamadas SET estado=$1,duracion_seg=$2,notas=$3 WHERE id=$4',[estado,duracionSeg,notas,req.params.id]);await emitLlamadas();res.json({ok:true});});

// Validators
// ── Pre-validar contactos de una estrategia antes de lanzar tarea ──────
// Valida en lotes de 3 con delay entre cada uno para no saturar WA
// Emite progress vía socket. Devuelve { jobId } para polling.
const PRE_VAL_JOBS = {}; // jobId → { status, total, done, hasWsp, noWsp, validPhones, invalidPhones }

app.post('/api/tasks/pre-validate', authMiddleware, requireAdmin, async(req,res)=>{
  try{
    const { sessionId, strategyId } = req.body;
    if(!sessionId||!strategyId) return res.status(400).json({error:'sessionId y strategyId requeridos'});
    if(!isSessAlive(sessionId)) return res.status(400).json({error:'Sesión no disponible'});

    const strategy = await queryOne('SELECT * FROM wavesend.strategies WHERE id=$1',[strategyId]);
    const database = strategy?.database_id ? await queryOne('SELECT * FROM wavesend.databases WHERE id=$1',[strategy.database_id]) : null;
    let contacts = database?.rows||[];
    if(strategy?.filters?.length) contacts = applyFilters(contacts, strategy.filters);
    if(!contacts.length) return res.status(400).json({error:'Sin contactos en la estrategia'});

    const jobId = require('crypto').randomUUID();
    PRE_VAL_JOBS[jobId] = {
      status:'running', total:contacts.length, done:0,
      hasWsp:0, noWsp:0, invalid:0,
      validPhones:[], invalidPhones:[], validRows:[]
    };
    res.json({ jobId, total:contacts.length });

    // Run validation in background
    const sess = WA[sessionId];
    const BATCH = 3; // small batch to avoid detection
    const job = PRE_VAL_JOBS[jobId];

    ;(async()=>{
      for(let i=0; i<contacts.length; i+=BATCH){
        if(job.status==='stopped') break;
        const batch = contacts.slice(i, i+BATCH);
        const results = await Promise.allSettled(batch.map(async row=>{
          const phone = String(row.telefono||row.phone||row.numero||row.number||row.tel||'').replace(/\D/g,'');
          if(!phone||phone.length<7) return { row, phone, has:null, invalid:true };
          try{
            const has = await Promise.race([
              sess.client.isRegisteredUser(`${phone}@c.us`),
              new Promise((_,rej)=>setTimeout(()=>rej(new Error('timeout')),8000))
            ]);
            return { row, phone, has:!!has, invalid:false };
          }catch(e){ return { row, phone, has:true, invalid:false }; } // timeout → assume valid, don't skip
        }));

        results.forEach(r=>{
          if(r.status!=='fulfilled') return;
          const { row, phone, has, invalid } = r.value;
          job.done++;
          if(invalid){ job.invalid++; }
          else if(has){ job.hasWsp++; job.validPhones.push(phone); job.validRows.push(row); }
          else{ job.noWsp++; job.invalidPhones.push(phone); }
        });

        const progress = Math.round((job.done/job.total)*100);
        emit('preval_progress',{ jobId, done:job.done, total:job.total, progress, hasWsp:job.hasWsp, noWsp:job.noWsp });

        // Delay between batches — use long pause to avoid detection
        if(i+BATCH < contacts.length){
          await sleep(2000 + Math.random()*2000); // 2-4s between batches
        }
      }
      job.status = 'completed';
      emit('preval_done',{ jobId, hasWsp:job.hasWsp, noWsp:job.noWsp, total:job.total, invalid:job.invalid });
      // Auto-cleanup after 10 min
      setTimeout(()=>{ delete PRE_VAL_JOBS[jobId]; }, 600000);
    })().catch(e=>{
      job.status='error';
      emit('preval_error',{ jobId, error:e.message });
    });
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.get('/api/tasks/pre-validate/:jobId', authMiddleware, async(req,res)=>{
  const job = PRE_VAL_JOBS[req.params.jobId];
  if(!job) return res.status(404).json({error:'Job no encontrado o expirado'});
  res.json({ status:job.status, done:job.done, total:job.total, hasWsp:job.hasWsp, noWsp:job.noWsp, invalid:job.invalid });
});

app.post('/api/tasks/pre-validate/:jobId/stop', authMiddleware, async(req,res)=>{
  const job = PRE_VAL_JOBS[req.params.jobId];
  if(job) job.status='stopped';
  res.json({ok:true});
});

// When launching task with pre-validated results: accept validRows directly
app.post('/api/tasks/launch-validated', authMiddleware, requireAdmin, upload.single('media'), async(req,res)=>{
  try{
    const body = req.body;
    const config = typeof body.config==='string' ? JSON.parse(body.config) : (body.config||{});
    const jobId = body.jobId;
    const job = PRE_VAL_JOBS[jobId];
    if(!job||!job.validRows.length) return res.status(400).json({error:'Job no encontrado o sin contactos válidos'});

    // Build a temporary in-memory database with only valid contacts
    const validRows = job.validRows;
    const headers = validRows.length ? Object.keys(validRows[0]) : [];
    const tempDb = await queryOne(
      'INSERT INTO wavesend.databases (name,headers,rows,row_count,created_by) VALUES ($1,$2,$3::jsonb,$4,$5) RETURNING id',
      [`[Pre-validado] ${body.name||'Tarea'}`, JSON.stringify(headers), JSON.stringify(validRows), validRows.length, req.user.id]
    );

    // Create a strategy pointing to this temp db (no filters needed — already filtered)
    const tempStrat = await queryOne(
      'INSERT INTO wavesend.strategies (name,database_id,filters,created_by) VALUES ($1,$2,$3::jsonb,$4) RETURNING id',
      [`[Pre-val] ${body.name||'Tarea'}`, tempDb.id, '[]', req.user.id]
    );

    let mb=null,mt=null,mn=null;
    if(req.file){ mb=req.file.buffer.toString('base64'); mt=req.file.mimetype; mn=req.file.originalname; }

    const sendTime = body.sendTime||null;
    const task = await queryOne(
      'INSERT INTO wavesend.tasks (name,strategy_id,session_id,message,config,media_base64,media_type,media_name,scheduled_at,send_time,status,created_by) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11,$12) RETURNING *',
      [body.name||`Tarea ${new Date().toLocaleString()}`, tempStrat.id, body.sessionId||null, body.message||'', JSON.stringify(config), mb,mt,mn, body.scheduledAt||null, sendTime, body.scheduledAt?'scheduled':'pending', req.user.id]
    );

    const sessionIds = typeof body.sessionIds==='string' ? JSON.parse(body.sessionIds) : (body.sessionIds||[]);
    if(sessionIds.length>1){
      await query('UPDATE wavesend.tasks SET session_ids=$1::jsonb WHERE id=$2',[JSON.stringify(sessionIds),task.id]);
    }
    if(body.asesores){
      const ids = typeof body.asesores==='string' ? JSON.parse(body.asesores) : body.asesores;
      for(const uid of ids) await query('INSERT INTO wavesend.task_assignments (task_id,usuario_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[task.id,uid]);
    }

    await auditLog(req.user.id,req.user.username,'CREATE_TASK_VALIDATED',`${task.name} (${validRows.length} validados de ${job.total})`,req.ip);
    await emitTasks();
    res.json(task);

    // Cleanup job
    delete PRE_VAL_JOBS[jobId];

    if(!body.scheduledAt){
      if(sessionIds.length>1) setTimeout(()=>runTaskMulti(task.id),400);
      else setTimeout(()=>runTask(task.id),400);
    }
  }catch(e){ res.status(500).json({error:e.message}); }
});

app.get('/api/validators',authMiddleware,async(_,res)=>res.json(await query('SELECT id,name,status,progress,has_wsp,no_wsp,created_at,completed_at,jsonb_array_length(numbers) AS total FROM wavesend.validators ORDER BY created_at DESC')));
app.post('/api/validators',authMiddleware,upload.single('file'),async(req,res)=>{try{const{sessionId,name}=req.body;if(!sessionId)return res.status(400).json({error:'sessionId requerido'});let numbers=[];if(req.file){const wb=XLSX.read(req.file.buffer,{type:'buffer'});const rows=XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]],{header:1,defval:''});numbers=rows.flat().map(v=>String(v).replace(/\s/g,'')).filter(v=>/^\+?\d{7,15}$/.test(v));}if(!numbers.length)return res.status(400).json({error:'Sin números válidos'});const val=await queryOne('INSERT INTO wavesend.validators (name,session_id,numbers,created_by) VALUES ($1,$2,$3::jsonb,$4) RETURNING id',[name||`Validación ${new Date().toLocaleString()}`,sessionId,JSON.stringify(numbers),req.user.id]);await emitValidators();res.json({id:val.id,total:numbers.length});setTimeout(()=>runValidator(val.id),300);}catch(e){res.status(500).json({error:e.message});}});
app.post('/api/validators/:id/stop',authMiddleware,async(req,res)=>{await query("UPDATE wavesend.validators SET status='stopped' WHERE id=$1",[req.params.id]);await emitValidators();res.json({ok:true});});
app.get('/api/validators/:id/export',async(req,res)=>{const token=req.query.token||req.headers.authorization?.replace('Bearer ','');if(!token)return res.status(401).json({error:'Token requerido'});try{jwt.verify(token,SECRET);}catch(e){return res.status(401).json({error:'Token inválido'});}const v=await queryOne('SELECT * FROM wavesend.validators WHERE id=$1',[req.params.id]);if(!v)return res.status(404).json({error:'Not found'});const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet((v.results||[]).map(r=>({numero:r.number,tiene_wsp:r.status==='has_wsp'?'SI':'NO'}))),'Todos');const wW=(v.results||[]).filter(r=>r.status==='has_wsp').map(r=>({numero:r.number}));const nW=(v.results||[]).filter(r=>r.status==='no_wsp').map(r=>({numero:r.number}));if(wW.length)XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(wW),'Con_WhatsApp');if(nW.length)XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(nW),'Sin_WhatsApp');res.setHeader('Content-Disposition',`attachment; filename=validacion-${v.id.slice(0,8)}.xlsx`);res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');res.send(XLSX.write(wb,{type:'buffer',bookType:'xlsx'}));});

// Warmup
app.get('/api/warmup/status',authMiddleware,requireAdmin,async(_,res)=>{if(!WARMUP_ENABLED)return res.json({});const s={};for(const[id,w]of Object.entries(WARMUP))s[id]={active:w.active,stats:w.stats};res.json(s);});
app.post('/api/warmup/start',authMiddleware,requireAdmin,async(req,res)=>{if(!WARMUP_ENABLED)return res.status(403).json({error:'La función de calentamiento está deshabilitada.'});const{sessions,msgDelay=5,cycleDelay=60,msgsPerCycle=3}=req.body;if(!sessions?.length)return res.status(400).json({error:'sessions requerido'});const result=await startWarmup({sessions,msgDelay,cycleDelay,msgsPerCycle});if(result.error)return res.status(400).json({error:result.error});res.json(result);});
app.post('/api/warmup/stop',authMiddleware,requireAdmin,async(req,res)=>{if(!WARMUP_ENABLED)return res.json({ok:true});const{sessionId}=req.body;if(sessionId)stopWarmupSession(sessionId);else stopAllWarmup();res.json({ok:true});});

// Dashboard
app.get('/api/dashboard/stats',authMiddleware,async(req,res)=>{try{const[sC,tC,cC,mC,byDay,wk]=await Promise.all([queryOne("SELECT COUNT(*) FROM wavesend.wa_sessions WHERE status='connected'"),queryOne("SELECT COUNT(*) FROM wavesend.tasks WHERE status='running'"),queryOne("SELECT COUNT(*) FROM wavesend.chats WHERE last_at > NOW()-INTERVAL '24h'"),queryOne('SELECT COALESCE(SUM(msg_count),0) AS total FROM wavesend.wa_sessions'),query("SELECT DATE(created_at) as day, COUNT(*) as count FROM wavesend.task_logs WHERE status='sent' AND created_at > NOW()-INTERVAL '7d' GROUP BY DATE(created_at) ORDER BY day"),queryOne("SELECT COUNT(*) FROM wavesend.task_logs WHERE status='sent' AND created_at > NOW()-INTERVAL '7d'")]);const tStats=await query('SELECT status,COUNT(*) as count FROM wavesend.tasks GROUP BY status');const topA=await query("SELECT u.nombre, COUNT(DISTINCT c.id) as chats FROM wavesend.usuarios u LEFT JOIN wavesend.chats c ON c.assigned_to=u.id WHERE u.rol='asesor' GROUP BY u.id,u.nombre ORDER BY chats DESC LIMIT 5");res.json({sessions_connected:parseInt(sC?.count||0),tasks_running:parseInt(tC?.count||0),chats_today:parseInt(cC?.count||0),msgs_total:parseInt(mC?.total||0),msgs_week:parseInt(wk?.count||0),msgs_by_day:byDay,task_stats:tStats,top_asesores:topA});}catch(e){res.status(500).json({error:e.message});}});

// Alertas
app.get('/api/alertas',authMiddleware,async(_,res)=>res.json(await query('SELECT * FROM wavesend.alertas ORDER BY created_at DESC LIMIT 50')));
app.post('/api/alertas/:id/read',authMiddleware,async(req,res)=>{await query('UPDATE wavesend.alertas SET leida=true WHERE id=$1',[req.params.id]);emit('alerts_update',await query('SELECT * FROM wavesend.alertas WHERE leida=false ORDER BY created_at DESC LIMIT 20'));res.json({ok:true});});
app.post('/api/alertas/read-all',authMiddleware,async(_,res)=>{await query('UPDATE wavesend.alertas SET leida=true');emit('alerts_update',[]);res.json({ok:true});});

// Quick Replies (respuestas rápidas con /)
app.get('/api/quick-replies',authMiddleware,async(_,res)=>res.json(await query('SELECT * FROM wavesend.quick_replies WHERE activo=true ORDER BY created_at')));
app.post('/api/quick-replies',authMiddleware,async(req,res)=>{const{shortcut,text,categoria}=req.body;if(!shortcut||!text)return res.status(400).json({error:'shortcut y text requeridos'});const r=await queryOne('INSERT INTO wavesend.quick_replies (shortcut,text,categoria,created_by) VALUES ($1,$2,$3,$4) RETURNING *',[shortcut.replace(/^\//,''),text,categoria||'general',req.user.id]);emit('quick_replies_update',await query('SELECT * FROM wavesend.quick_replies WHERE activo=true ORDER BY created_at'));res.json(r);});
app.put('/api/quick-replies/:id',authMiddleware,async(req,res)=>{const{shortcut,text,categoria}=req.body;await query('UPDATE wavesend.quick_replies SET shortcut=$1,text=$2,categoria=$3,updated_at=NOW() WHERE id=$4',[shortcut,text,categoria,req.params.id]);emit('quick_replies_update',await query('SELECT * FROM wavesend.quick_replies WHERE activo=true ORDER BY created_at'));res.json({ok:true});});
app.delete('/api/quick-replies/:id',authMiddleware,async(req,res)=>{await query('UPDATE wavesend.quick_replies SET activo=false WHERE id=$1',[req.params.id]);emit('quick_replies_update',await query('SELECT * FROM wavesend.quick_replies WHERE activo=true ORDER BY created_at'));res.json({ok:true});});

// Auto-reconnect status
app.get('/api/sessions/:id/reconnect-status',authMiddleware,async(req,res)=>{const ar=AUTO_RECONNECT[req.params.id];res.json({scheduled:!!ar,attempts:ar?.attempts||0,maxAttempts:MAX_RECONNECT_ATTEMPTS});});

// ─── Estadísticas de riesgo por sesión ─────────────────────────────────
app.get('/api/sessions/:id/risk',authMiddleware,async(req,res)=>{
  try{
    const sid=req.params.id;
    const sess=WA[sid];
    const row=await queryOne('SELECT msg_count,created_at FROM wavesend.wa_sessions WHERE id=$1',[sid]);
    if(!row)return res.status(404).json({error:'Sesión no encontrada'});
    // Mensajes enviados hoy
    const todayStart=new Date(); todayStart.setHours(0,0,0,0);
    const todaySent=await queryOne(
      "SELECT COUNT(*) FROM wavesend.task_logs tl JOIN wavesend.tasks t ON t.id=tl.task_id WHERE t.session_id=$1 AND tl.status='sent' AND tl.created_at>=$2",
      [sid,todayStart]
    );
    const msgsToday=parseInt(todaySent?.count||0);
    // Mensajes en última hora
    const hourAgo=new Date(Date.now()-3600000);
    const lastHour=await queryOne(
      "SELECT COUNT(*) FROM wavesend.task_logs tl JOIN wavesend.tasks t ON t.id=tl.task_id WHERE t.session_id=$1 AND tl.status='sent' AND tl.created_at>=$2",
      [sid,hourAgo]
    );
    const msgsLastHour=parseInt(lastHour?.count||0);
    // Edad del número en días
    const ageDays=Math.floor((Date.now()-new Date(row.created_at))/(86400000));
    // Errores recientes
    const errStreak=SESS_ERROR_STREAK[sid]||0;
    const spamCooldown=!!SESS_SPAM_COOLDOWN[sid]&&Date.now()<SESS_SPAM_COOLDOWN[sid];
    // ── Calcular score de riesgo (0=seguro, 100=crítico) ─────────
    let risk=0;
    // Factor 1: mensajes hoy vs límite seguro por edad
    const safeDaily=ageDays<7?80:ageDays<30?150:250;
    risk+=Math.min(40, Math.floor((msgsToday/safeDaily)*40));
    // Factor 2: velocidad última hora
    const safeHourly=ageDays<7?15:ageDays<30?30:50;
    risk+=Math.min(30, Math.floor((msgsLastHour/safeHourly)*30));
    // Factor 3: errores consecutivos
    risk+=Math.min(20, errStreak*5);
    // Factor 4: spam cooldown activo
    if(spamCooldown)risk+=20;
    risk=Math.min(100,risk);
    // Nivel de riesgo
    const level=risk<25?'safe':risk<50?'moderate':risk<75?'high':'critical';
    const labels={safe:'✅ Seguro',moderate:'⚠️ Moderado',high:'🔴 Alto',critical:'⛔ Crítico'};
    res.json({
      sessionId:sid,
      phoneNumber:sess?.phoneNumber||row.phone_number,
      risk,level,label:labels[level],
      msgsToday,msgsLastHour,
      safeDaily,safeHourly,
      ageDays,totalMsgs:row.msg_count||0,
      errStreak,spamCooldown,
      recommendation:
        level==='safe'     ?'Puedes seguir enviando con normalidad.':
        level==='moderate' ?'Reduce la velocidad o toma un descanso de 30min.':
        level==='high'     ?'Detén los envíos por 2-4 horas.':
                            '⛔ Detén inmediatamente. Riesgo de ban.',
    });
  }catch(e){res.status(500).json({error:e.message});}
});
app.post('/api/sessions/:id/reconnect-cancel',authMiddleware,requireAdmin,async(req,res)=>{const ar=AUTO_RECONNECT[req.params.id];if(ar?.timer)clearTimeout(ar.timer);delete AUTO_RECONNECT[req.params.id];res.json({ok:true});});

// ─── Task report export ─────────────────────────────────────────────
app.get('/api/tasks/:id/export',async(req,res)=>{
  // Support token via query param for direct download links
  if(!req.headers.authorization&&req.query.token){
    req.headers.authorization=`Bearer ${req.query.token}`;
  }
  return authMiddleware(req,res,async()=>{
  try{
    const task=await queryOne('SELECT t.*,s.name AS strategy_name,ws.phone_number AS session_phone FROM wavesend.tasks t LEFT JOIN wavesend.strategies s ON s.id=t.strategy_id LEFT JOIN wavesend.wa_sessions ws ON ws.id=t.session_id WHERE t.id=$1',[req.params.id]);
    if(!task)return res.status(404).json({error:'Tarea no encontrada'});
    const logs=await query('SELECT phone,name,status,error_msg,created_at FROM wavesend.task_logs WHERE task_id=$1 ORDER BY created_at ASC',[req.params.id]);
    // Build Excel workbook
    const wb=XLSX.utils.book_new();
    // Sheet 1: Resumen
    const duration=task.completed_at&&task.started_at?Math.round((new Date(task.completed_at)-new Date(task.started_at))/60000):null;
    const errorRate=task.total_count>0?Math.round((task.error_count/task.total_count)*100):0;
    const summary=[
      ['Campo','Valor'],
      ['Tarea',task.name],
      ['Estado',task.status],
      ['Número emisor',task.session_phone||'N/A'],
      ['Estrategia',task.strategy_name||'N/A'],
      ['Total contactos',task.total_count],
      ['Enviados ✅',task.sent_count],
      ['Errores ❌',task.error_count],
      ['Tasa de error',errorRate+'%'],
      ['Progreso',task.progress+'%'],
      ['Inicio',task.started_at?new Date(task.started_at).toLocaleString('es'):'—'],
      ['Fin',task.completed_at?new Date(task.completed_at).toLocaleString('es'):'—'],
      ['Duración',duration?duration+' minutos':'En curso'],
      ['Creada',new Date(task.created_at).toLocaleString('es')],
    ];
    XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(summary),'Resumen');
    const stripCC = (phone) => {
      const p = String(phone || '').replace(/\D/g, '');
      if (p.startsWith('51') && p.length === 11 && p.charAt(2) === '9') return p.slice(2);
      return p;
    };
    // Sheet 2: Logs detallados
    const logRows=[['Teléfono','Nombre','Estado','Error','Fecha/Hora'],...logs.map(l=>[stripCC(l.phone),l.name||'',l.status,l.error_msg||'',new Date(l.created_at).toLocaleString('es')])];
    XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(logRows),'Detalle');
    // Sheet 3: Solo enviados
    const sentRows=[['Teléfono','Nombre','Enviado a las'],...logs.filter(l=>l.status==='sent').map(l=>[stripCC(l.phone),l.name||'',new Date(l.created_at).toLocaleString('es')])];
    XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(sentRows),'Enviados');
    // Sheet 4: Solo fallidos
    const errRows=[['Teléfono','Nombre','Motivo del error'],...logs.filter(l=>l.status!=='sent').map(l=>[stripCC(l.phone),l.name||'',l.error_msg||l.status])];
    XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(errRows),'Fallidos');
    const buf=XLSX.write(wb,{type:'buffer',bookType:'xlsx'});
    const fname=`reporte_${task.name.replace(/[^a-z0-9]/gi,'_').slice(0,30)}_${new Date().toISOString().slice(0,10)}.xlsx`;
    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition',`attachment; filename="${fname}"`);
    res.send(buf);
  }catch(e){res.status(500).json({error:e.message});}
  });
});

// ─── Session stats: msgs per day last 30 days ────────────────────────
app.get('/api/sessions/:id/stats',authMiddleware,async(req,res)=>{
  try{
    const sid=req.params.id;
    // Daily msgs last 30 days
    const daily=await query(
      "SELECT DATE(tl.created_at) AS day, COUNT(*) AS sent, COUNT(CASE WHEN tl.status!='sent' THEN 1 END) AS errors FROM wavesend.task_logs tl JOIN wavesend.tasks t ON t.id=tl.task_id WHERE t.session_id=$1 AND tl.created_at >= NOW()-INTERVAL '30 days' GROUP BY DATE(tl.created_at) ORDER BY day ASC",
      [sid]
    );
    // Total by status
    const totals=await queryOne(
      "SELECT COUNT(*) FILTER(WHERE tl.status='sent') AS total_sent, COUNT(*) FILTER(WHERE tl.status!='sent') AS total_errors, COUNT(DISTINCT t.id) AS total_tasks FROM wavesend.task_logs tl JOIN wavesend.tasks t ON t.id=tl.task_id WHERE t.session_id=$1",
      [sid]
    );
    // Best day
    const best=await queryOne(
      "SELECT DATE(tl.created_at) AS day, COUNT(*) AS sent FROM wavesend.task_logs tl JOIN wavesend.tasks t ON t.id=tl.task_id WHERE t.session_id=$1 AND tl.status='sent' GROUP BY DATE(tl.created_at) ORDER BY sent DESC LIMIT 1",
      [sid]
    );
    res.json({daily,totals,best});
  }catch(e){res.status(500).json({error:e.message});}
});

// ─── All sessions health summary ────────────────────────────────────
app.get('/api/sessions/health',authMiddleware,async(req,res)=>{
  try{
    const sessions=await query('SELECT id,phone_number,alias,status,msg_count,created_at FROM wavesend.wa_sessions ORDER BY created_at DESC');
    const todayStart=new Date(); todayStart.setHours(0,0,0,0);
    const hourAgo=new Date(Date.now()-3600000);
    const results=await Promise.all(sessions.map(async s=>{
      const [todaySent,lastHour,weekSent]=await Promise.all([
        queryOne("SELECT COUNT(*) FROM wavesend.task_logs tl JOIN wavesend.tasks t ON t.id=tl.task_id WHERE t.session_id=$1 AND tl.status='sent' AND tl.created_at>=$2",[s.id,todayStart]),
        queryOne("SELECT COUNT(*) FROM wavesend.task_logs tl JOIN wavesend.tasks t ON t.id=tl.task_id WHERE t.session_id=$1 AND tl.status='sent' AND tl.created_at>=$2",[s.id,hourAgo]),
        queryOne("SELECT COUNT(*) FROM wavesend.task_logs tl JOIN wavesend.tasks t ON t.id=tl.task_id WHERE t.session_id=$1 AND tl.status='sent' AND tl.created_at>=NOW()-INTERVAL '7d'",[s.id]),
      ]);
      const msgsToday=parseInt(todaySent?.count||0);
      const msgsHour=parseInt(lastHour?.count||0);
      const msgsWeek=parseInt(weekSent?.count||0);
      const ageDays=Math.floor((Date.now()-new Date(s.created_at))/86400000);
      const safeDaily=ageDays<7?80:ageDays<30?150:250;
      const errStreak=SESS_ERROR_STREAK[s.id]||0;
      const spamCooldown=!!SESS_SPAM_COOLDOWN[s.id]&&Date.now()<SESS_SPAM_COOLDOWN[s.id];
      let risk=0;
      risk+=Math.min(40,Math.floor((msgsToday/safeDaily)*40));
      risk+=Math.min(30,Math.floor((msgsHour/(ageDays<7?15:ageDays<30?30:50))*30));
      risk+=Math.min(20,errStreak*5);
      if(spamCooldown)risk+=20;
      risk=Math.min(100,risk);
      const level=risk<25?'safe':risk<50?'moderate':risk<75?'high':'critical';
      return{...s,msgsToday,msgsHour,msgsWeek,ageDays,risk,level,safeDaily,errStreak,spamCooldown};
    }));
    res.json(results);
  }catch(e){res.status(500).json({error:e.message});}
});

// Audit
app.get('/api/audit',authMiddleware,requireAdmin,async(req,res)=>{const{limit=100,offset=0}=req.query;res.json(await query('SELECT * FROM wavesend.audit_log ORDER BY created_at DESC LIMIT $1 OFFSET $2',[limit,offset]));});

// Socket
io.on('connection',async socket=>{
  const token=socket.handshake.auth?.token||socket.handshake.query?.token;
  if(token){try{socket.user=jwt.verify(token,SECRET);socket.join(`user_${socket.user.id}`);if(socket.user.rol==='admin')socket.join('admins');}catch(e){socket.user=null;}}
  if(socket.user){
    const user=socket.user;
    socket.emit('sessions_update',await getSessionsList());
    socket.emit('databases_update',await query('SELECT id,name,headers,row_count,created_at FROM wavesend.databases ORDER BY created_at DESC'));
    socket.emit('strategies_update',await query('SELECT * FROM wavesend.strategies ORDER BY created_at DESC'));
    const tasks=user.rol==='admin'?await query('SELECT * FROM wavesend.v_task_stats ORDER BY created_at DESC'):await query('SELECT vt.* FROM wavesend.v_task_stats vt JOIN wavesend.task_assignments ta ON ta.task_id=vt.id WHERE ta.usuario_id=$1',[user.id]);
    socket.emit('tasks_update',tasks);
    socket.emit('templates_update',await query('SELECT * FROM wavesend.templates ORDER BY created_at'));
    // Use broader filter: task_id, contactos, OR task_logs history
    const knownChatFilter=`(ch.task_id IS NOT NULL OR EXISTS (SELECT 1 FROM wavesend.contactos ct WHERE ct.phone LIKE '%' || RIGHT(ch.phone,9)) OR EXISTS (SELECT 1 FROM wavesend.task_logs tl WHERE tl.phone LIKE '%' || RIGHT(ch.phone,9) AND tl.status='sent'))`;
    const chats=user.rol==='admin'
      ? await query(`SELECT * FROM wavesend.v_chats_completo ch WHERE ${knownChatFilter} ORDER BY ch.last_at DESC NULLS LAST LIMIT 500`)
      : await query(`SELECT DISTINCT ch.* FROM wavesend.v_chats_completo ch WHERE ${knownChatFilter} AND (ch.assigned_to=$1 OR (ch.task_id IS NOT NULL AND EXISTS (SELECT 1 FROM wavesend.task_assignments ta WHERE ta.task_id=ch.task_id AND ta.usuario_id=$1))) ORDER BY ch.last_at DESC NULLS LAST LIMIT 300`,[user.id]);
    socket.emit('chats_update',chats);
    socket.emit('alerts_update',await query('SELECT * FROM wavesend.alertas WHERE leida=false ORDER BY created_at DESC LIMIT 20'));
    // Send additional state for complete real-time sync
    if(user.rol==='admin'){
      socket.emit('usuarios_update',await query('SELECT id,username,nombre,rol,email,activo,created_at FROM wavesend.usuarios ORDER BY created_at'));
    }
    const llamadas=user.rol==='admin'
      ? await query('SELECT l.*,u.nombre AS asesor_nombre FROM wavesend.llamadas l LEFT JOIN wavesend.usuarios u ON u.id=l.asesor_id ORDER BY l.created_at DESC LIMIT 100')
      : await query('SELECT l.*,u.nombre AS asesor_nombre FROM wavesend.llamadas l LEFT JOIN wavesend.usuarios u ON u.id=l.asesor_id WHERE l.asesor_id=$1 ORDER BY l.created_at DESC LIMIT 100',[user.id]);
    socket.emit('llamadas_update',llamadas);
    socket.emit('validators_update',await query('SELECT id,name,status,progress,has_wsp,no_wsp,created_at,completed_at,jsonb_array_length(numbers) AS total FROM wavesend.validators ORDER BY created_at DESC'));
    socket.emit('quick_replies_update',await query('SELECT * FROM wavesend.quick_replies WHERE activo=true ORDER BY created_at'));
    const wStatus={};for(const[id,w]of Object.entries(WARMUP))wStatus[id]={active:w.active,stats:w.stats};
    if(Object.keys(wStatus).length)socket.emit('warmup_status',wStatus);
  }else{
    socket.emit('sessions_update',await getSessionsList());
  }
});

const PORT=process.env.PORT||3001;
server.listen(PORT, '0.0.0.0', async()=>{
  const os = require('os');
  const networkInterfaces = os.networkInterfaces();
  let localIp = null;
  for (const name of Object.keys(networkInterfaces)) {
    for (const net of networkInterfaces[name]) {
      if ((net.family === 'IPv4' || net.family === 4) && !net.internal) {
        localIp = net.address;
        break;
      }
    }
    if (localIp) break;
  }
  console.log(`\n🚀 WaleLink v4 (SQLite)  →  http://localhost:${PORT}`);
  if (localIp) {
    console.log(`📡 Acceso desde la red local  →  http://${localIp}:${PORT}`);
  }
  console.log(`🔐 Rate Limit: ON | Helmet: ${helmet?'ON':'OFF'} | Warmup: ON`);

  // Iniciar la validación periódica de la licencia en segundo plano
  setInterval(async () => {
    try {
      await checkLicenseOnline();
      io.emit('license_update', getLicenseStatus());
      // Notificar lista de usuarios actualizada
      const usersList = await query('SELECT id,username,nombre,rol,email,activo,created_at FROM usuarios ORDER BY created_at');
      io.emit('usuarios_update', usersList);
    } catch (err) {
      console.error('Error en validación de licencia en cron:', err.message);
    }
  }, 60 * 1000); // Cada 60 segundos (1 minuto)

  // Primera validación al arrancar
  checkLicenseOnline().then(() => {
    console.log('✔ Estado de licencia inicial:', getLicenseStatus().message);
    io.emit('license_update', getLicenseStatus());
  });

  await restoreSessions().catch(e=>console.error('Session restore:',e.message));
});
