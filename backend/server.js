'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const bcrypt = require('bcrypt');
const admin = require('firebase-admin');

const isProd = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 10000;
const DAY_MS = 86400000;
const COOKIE = 'kontra_session';
const PUBLIC_DIR = path.join(__dirname, '../public');

// SESSION_SECRET : obligatoire en production, jamais dérivée d'une clé privée
const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET) {
  if (isProd) {
    console.error('[boot] SESSION_SECRET manquante en production. Arrêt.');
    process.exit(1);
  }
  console.warn('[boot] SESSION_SECRET manquante en développement. Valeur temporaire.');
}

const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
if (!ADMIN_EMAIL || !ADMIN_PASSWORD_HASH && isProd) {
  if (isProd) {
    console.error('[boot] ADMIN_EMAIL ou ADMIN_PASSWORD_HASH manquante en production. Arrêt.');
    process.exit(1);
  }
}

// Firebase (optionnel, ne plante pas si manquant en dev)
let db, auth;
try {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    let sa = raw;
    if (!sa.startsWith('{')) sa = Buffer.from(sa, 'base64').toString('utf8');
    const parsed = JSON.parse(sa);
    if (parsed.private_key) parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
    admin.initializeApp({ credential: admin.credential.cert(parsed) });
    db = admin.firestore();
    db.settings({ ignoreUndefinedProperties: true });
    auth = admin.auth();
    console.log('[boot] Firebase initialisé');
  } else {
    console.warn('[boot] FIREBASE_SERVICE_ACCOUNT manquant. Certaines fonctions seront limitées.');
  }
} catch (e) {
  console.error('[boot] Erreur Firebase:', e.message);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Sécurité : headers
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://www.gstatic.com', 'https://apis.google.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https://*.googleusercontent.com'],
      connectSrc: ["'self'", 'https://*.googleapis.com', 'https://*.firebaseapp.com', 'https://www.gstatic.com'],
      frameSrc: ["'self'", 'https://*.firebaseapp.com', 'https://accounts.google.com', 'https://apis.google.com'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      manifestSrc: ["'self'"],
      workerSrc: ["'self'"],
      ...(isProd ? { upgradeInsecureRequests: [] } : {})
    }
  },
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  hsts: isProd ? { maxAge: 31536000, includeSubDomains: true } : false
}));
app.use(compression());

// CORS restreint
const allowedOrigins = new Set();
[process.env.APP_BASE_URL, process.env.ADMIN_BASE_URL].filter(Boolean).forEach(u => allowedOrigins.add(u.replace(/\/+$/, '')));
if (!isProd) {
  allowedOrigins.add('http://localhost:3000');
  allowedOrigins.add('http://127.0.0.1:5500');
}
app.use(cors({
  origin(origin, cb) {
    if (!origin || allowedOrigins.has(origin)) return cb(null, true);
    return cb(null, false);
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  maxAge: 600
}));

app.use(express.json({ limit: '20kb' }));

// Rate limit global
app.use('/api', rateLimit({ windowMs: 60000, limit: 900, standardHeaders: 'draft-7', legacyHeaders: false }));

// Middleware : en-têtes anti-cache pour les API
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Helpers
const cookieOpts = () => ({ httpOnly: true, secure: isProd, sameSite: 'lax', path: '/' });
const clearCookie = (res) => res.clearCookie(COOKIE, cookieOpts());

function readCookie(req, name) {
  const h = req.headers.cookie;
  if (!h) return '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch (_) { return ''; }
    }
  }
  return '';
}

// ==================== ROUTES AUTH (email/mot de passe) ====================
app.post('/api/auth/register', rateLimit({ windowMs: 10*60000, limit: 30 }), async (req, res) => {
  try {
    const { email, password, name } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email_password_required' });
    if (password.length < 8) return res.status(400).json({ error: 'password_too_short' });

    const emailKey = crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
    const userRef = db.collection('users').doc(emailKey);
    const snap = await userRef.get();
    if (snap.exists) return res.status(409).json({ error: 'email_exists' });

    const hash = await bcrypt.hash(password, 10);
    const now = Date.now();
    await userRef.set({
      email: email.trim().toLowerCase(),
      name: name || email.split('@')[0],
      passwordHash: hash,
      createdAt: now,
      plan: 'trial',
      planExpiresAt: now + 14 * DAY_MS,
      banned: false
    });

    const token = crypto.randomBytes(32).toString('hex');
    res.cookie(COOKIE, token, { ...cookieOpts(), maxAge: 14 * DAY_MS });
    // stocker la session en mémoire (ou dans Redis en prod)
    if (!global.sessions) global.sessions = new Map();
    global.sessions.set(token, { uid: emailKey, email: email.trim().toLowerCase(), expiresAt: now + 14 * DAY_MS });

    return res.json({ ok: true, email: email.trim().toLowerCase(), name: name || email.split('@')[0] });
  } catch (e) {
    console.error('[auth/register]', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/auth/login', rateLimit({ windowMs: 10*60000, limit: 40 }), async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email_password_required' });

    const emailKey = crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
    const snap = await db.collection('users').doc(emailKey).get();
    if (!snap.exists) return res.status(401).json({ error: 'invalid_credentials' });

    const data = snap.data();
    if (data.banned) return res.status(403).json({ error: 'banned' });

    const ok = await bcrypt.compare(password, data.passwordHash);
    if (!ok) return res.status(401).json({ error: 'invalid_credentials' });

    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    res.cookie(COOKIE, token, { ...cookieOpts(), maxAge: 14 * DAY_MS });
    if (!global.sessions) global.sessions = new Map();
    global.sessions.set(token, { uid: emailKey, email: email.trim().toLowerCase(), expiresAt: now + 14 * DAY_MS });

    return res.json({ ok: true, email: email.trim().toLowerCase(), name: data.name || email.split('@')[0] });
  } catch (e) {
    console.error('[auth/login]', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  const token = readCookie(req, COOKIE);
  if (token && global.sessions) global.sessions.delete(token);
  clearCookie(res);
  return res.json({ ok: true });
});

app.get('/api/me', async (req, res) => {
  try {
    const token = readCookie(req, COOKIE);
    if (!token || !global.sessions || !global.sessions.has(token)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const session = global.sessions.get(token);
    if (session.expiresAt < Date.now()) {
      global.sessions.delete(token);
      clearCookie(res);
      return res.status(401).json({ error: 'unauthorized' });
    }
    const snap = await db.collection('users').doc(session.uid).get();
    if (!snap.exists) return res.status(404).json({ error: 'not_found' });
    const data = snap.data();
    return res.json({
      ok: true,
      email: data.email,
      name: data.name || '',
      plan: data.plan || 'trial',
      planExpiresAt: data.planExpiresAt || 0
    });
  } catch (e) {
    console.error('[api/me]', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

// ==================== ROUTES ADMIN (protégées) ====================
function requireAdmin(req, res, next) {
  const token = readCookie(req, COOKIE);
  if (!token || !global.sessions || !global.sessions.has(token)) {
    return res.status(404).json({ error: 'not_found' });
  }
  const session = global.sessions.get(token);
  if (session.expiresAt < Date.now()) {
    global.sessions.delete(token);
    clearCookie(res);
    return res.status(404).json({ error: 'not_found' });
  }
  if (session.email !== ADMIN_EMAIL) {
    return res.status(404).json({ error: 'not_found' });
  }
  // CSRF double-submit
  if (['POST','PUT','PATCH','DELETE'].includes(req.method)) {
    const csrf = req.get('X-CSRF-Token') || '';
    if (csrf !== token) return res.status(403).json({ error: 'csrf_invalid' });
  }
  next();
}

app.post('/api/admin/login', rateLimit({ windowMs: 10*60000, limit: 10 }), async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (email.trim().toLowerCase() !== ADMIN_EMAIL) return res.status(401).json({ error: 'invalid_credentials' });
    if (!ADMIN_PASSWORD_HASH) return res.status(503).json({ error: 'admin_not_configured' });
    const ok = await bcrypt.compare(password, ADMIN_PASSWORD_HASH);
    if (!ok) return res.status(401).json({ error: 'invalid_credentials' });

    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    res.cookie(COOKIE, token, { ...cookieOpts(), maxAge: 14 * DAY_MS });
    if (!global.sessions) global.sessions = new Map();
    global.sessions.set(token, { uid: 'admin', email: ADMIN_EMAIL, expiresAt: now + 14 * DAY_MS, isAdmin: true });
    return res.json({ ok: true });
  } catch (e) {
    console.error('[admin/login]', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/admin/logout', (req, res) => {
  const token = readCookie(req, COOKIE);
  if (token && global.sessions) global.sessions.delete(token);
  clearCookie(res);
  return res.json({ ok: true });
});

app.get('/api/admin/me', (req, res) => {
  const token = readCookie(req, COOKIE);
  if (!token || !global.sessions || !global.sessions.has(token)) return res.status(401).json({ error: 'unauthorized' });
  const s = global.sessions.get(token);
  if (s.expiresAt < Date.now() || s.email !== ADMIN_EMAIL) {
    if (global.sessions) global.sessions.delete(token);
    clearCookie(res);
    return res.status(401).json({ error: 'unauthorized' });
  }
  return res.json({ ok: true, email: ADMIN_EMAIL, isAdmin: true });
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const snap = await db.collection('users').get();
    const items = snap.docs.map(d => {
      const dta = d.data();
      return {
        uid: d.id,
        email: dta.email,
        name: dta.name || '',
        plan: dta.plan || 'trial',
        planExpiresAt: dta.planExpiresAt || 0,
        banned: !!dta.banned,
        createdAt: dta.createdAt || 0
      };
    });
    return res.json({ ok: true, items });
  } catch (e) {
    console.error('[admin/users]', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/admin/users/:uid/ban', requireAdmin, async (req, res) => {
  try {
    const { uid } = req.params;
    const { banned } = req.body || {};
    await db.collection('users').doc(uid).update({ banned: !!banned });
    return res.json({ ok: true });
  } catch (e) {
    console.error('[admin/ban]', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.delete('/api/admin/users/:uid', requireAdmin, async (req, res) => {
  try {
    const { uid } = req.params;
    await db.collection('users').doc(uid).delete();
    return res.json({ ok: true });
  } catch (e) {
    console.error('[admin/delete]', e.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

// ==================== ROUTES PUBLICES ====================
app.get(['/', '/index', '/index.html'], (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});
app.get('/login', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
app.get('/login.html', (req, res) => res.redirect(301, '/login'));
app.get('/app', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'app.html'));
app.get('/app.html', (req, res) => res.redirect(301, '/app'));
app.get('/conditions', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'conditions.html'));
app.get('/conditions.html', (req, res) => res.redirect(301, '/conditions'));
app.get('/confidentialite', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'confidentialite.html'));
app.get('/confidentialite.html', (req, res) => res.redirect(301, '/confidentialite'));

// Admin page : servie uniquement si admin connecté, sinon 404
app.get(['/admin', '/admin.html'], (req, res) => {
  const token = readCookie(req, COOKIE);
  if (!token || !global.sessions || !global.sessions.has(token)) {
    return res.status(404).type('text').send('Page introuvable');
  }
  const session = global.sessions.get(token);
  if (session.expiresAt < Date.now() || session.email !== ADMIN_EMAIL) {
    if (global.sessions) global.sessions.delete(token);
    clearCookie(res);
    return res.status(404).type('text').send('Page introuvable');
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

// Statiques
app.use(express.static(PUBLIC_DIR, {
  index: false,
  dotfiles: 'ignore',
  maxAge: '1d',
  setHeaders(res, p) {
    if (/(sw\.js|manifest\.json)$/i.test(p)) res.setHeader('Cache-Control', 'no-cache');
  }
}));

// 404
app.use((req, res) => res.status(404).type('text').send('Page introuvable'));

// Gestionnaire d'erreurs
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  console.error('[error]', req.method, req.path, err && err.message);
  return res.status(500).json({ error: 'server_error' });
});

const server = app.listen(PORT, '0.0.0.0', () => console.log('[kontra-africa] port ' + PORT));
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

async function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.message));
