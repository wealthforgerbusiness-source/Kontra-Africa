'use strict';

const express = require('express');
const admin = require('firebase-admin');
const plans = require('../config/plans');

const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;
const router = express.Router();

const DAY_MS = 86400000;
const TERMS_VERSION = '2026-10';
const ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || 'optisitedigital@gmail.com')
  .trim()
  .toLowerCase();

const EMPTY_LIMITS = {
  products: 0,
  salesPerMonth: 0,
  customers: 0,
  remindersPerMonth: 0,
  users: 0
};

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

async function requireUser(req, res, next) {
  const match = /^Bearer\s+(\S+)$/.exec(req.get('Authorization') || '');
  if (!match) return res.status(401).json({ error: 'unauthorized' });
  try {
    req.user = await admin.auth().verifyIdToken(match[1]);
    return next();
  } catch (_err) {
    return res.status(401).json({ error: 'unauthorized' });
  }
}

function isAdminUser(decoded) {
  return (
    decoded.email_verified === true &&
    typeof decoded.email === 'string' &&
    decoded.email.trim().toLowerCase() === ADMIN_EMAIL
  );
}

async function syncClaims(uid, sub, makeAdmin) {
  const user = await admin.auth().getUser(uid);
  const current = user.customClaims || {};
  const next = Object.assign({}, current, {
    subUntil: Number(sub.expiresAtMs) || 0,
    plan: sub.planId || ''
  });
  if (makeAdmin) next.admin = true;
  else delete next.admin;

  const same =
    current.subUntil === next.subUntil &&
    current.plan === next.plan &&
    Boolean(current.admin) === Boolean(next.admin);
  if (!same) await admin.auth().setCustomUserClaims(uid, next);
}

function needsTerms(sub, makeAdmin) {
  if (makeAdmin) return false;
  return sub.termsVersion !== TERMS_VERSION;
}

function view(sub, now, makeAdmin) {
  const expiresAtMs = Number(sub.expiresAtMs) || 0;
  const lapsed = expiresAtMs <= now;
  const status = sub.status === 'expired' || lapsed ? 'expired' : sub.status;
  const plan = plans.getPlan(sub.planId) || null;
  const deleteAtMs = Number(sub.deleteAtMs) || null;

  return {
    status,
    planId: plan ? plan.id : null,
    planName: plan ? plan.name : 'Aucun forfait',
    limits: plan ? plan.limits : EMPTY_LIMITS,
    expiresAtMs,
    daysLeft: lapsed ? 0 : Math.ceil((expiresAtMs - now) / DAY_MS),
    deleteAtMs,
    daysUntilDelete: deleteAtMs ? Math.max(0, Math.ceil((deleteAtMs - now) / DAY_MS)) : null,
    country: typeof sub.country === 'string' ? sub.country : null,
    currency: typeof sub.currency === 'string' ? sub.currency : null,
    needsTerms: needsTerms(sub, makeAdmin),
    termsVersion: TERMS_VERSION
  };
}

router.use(requireUser);

router.post(
  '/init',
  wrap(async (req, res) => {
    const uid = req.user.uid;
    const email = typeof req.user.email === 'string' ? req.user.email : '';
    if (!email) return res.status(400).json({ error: 'email_required' });
    if (req.user.email_verified !== true) {
      return res.status(403).json({ error: 'email_not_verified' });
    }

    const accepted = Boolean(req.body) && req.body.acceptTerms === true;
    const makeAdmin = isAdminUser(req.user);
    const now = Date.now();
    const subRef = db.collection('subscriptions').doc(uid);
    const statsRef = db.collection('adminStats').doc('global');

    const sub = await db.runTransaction(async (t) => {
      const subSnap = await t.get(subRef);

      if (subSnap.exists) {
        const current = subSnap.data();
        if (accepted && current.termsVersion !== TERMS_VERSION) {
          const patch = { termsVersion: TERMS_VERSION, termsAcceptedAtMs: now, updatedAtMs: now };
          t.update(subRef, patch);
          return Object.assign({}, current, patch);
        }
        return current;
      }

      if (!makeAdmin && !accepted) return null;

      const terms = accepted ? { termsVersion: TERMS_VERSION, termsAcceptedAtMs: now } : {};
      const graceDays = Number(plans.BILLING.expiredGraceDays) || 30;
      const doc = Object.assign(
        {
          status: 'expired',
          planId: null,
          createdAtMs: now,
          expiresAtMs: now,
          deleteAtMs: now + graceDays * DAY_MS,
          updatedAtMs: now
        },
        terms
      );

      t.create(subRef, doc);
      if (!makeAdmin) {
        t.set(
          statsRef,
          {
            counters: {
              total: FieldValue.increment(1),
              expired: FieldValue.increment(1)
            },
            updatedAtMs: now
          },
          { merge: true }
        );
      }
      return doc;
    });

    res.set('Cache-Control', 'no-store');
    if (!sub) return res.status(400).json({ error: 'terms_required' });

    await syncClaims(uid, sub, makeAdmin);

    return res.json({
      ok: true,
      isAdmin: makeAdmin,
      refreshToken: true,
      subscription: view(sub, now, makeAdmin)
    });
  })
);

router.get(
  '/me',
  wrap(async (req, res) => {
    const snap = await db.collection('subscriptions').doc(req.user.uid).get();
    res.set('Cache-Control', 'no-store');
    if (!snap.exists) return res.status(404).json({ error: 'no_subscription' });

    const sub = snap.data();
    const now = Date.now();
    const makeAdmin = isAdminUser(req.user);
    const expectedPlan = sub.planId || '';
    const stale =
      req.user.subUntil !== (Number(sub.expiresAtMs) || 0) ||
      (req.user.plan || '') !== expectedPlan ||
      Boolean(req.user.admin) !== makeAdmin;

    return res.json({
      ok: true,
      isAdmin: makeAdmin,
      refreshToken: stale,
      subscription: view(sub, now, makeAdmin)
    });
  })
);

module.exports = router;
