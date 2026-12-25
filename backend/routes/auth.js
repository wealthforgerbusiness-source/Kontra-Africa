'use strict';

const express = require('express');
const admin = require('firebase-admin');
const plans = require('../config/plans');

const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;
const router = express.Router();

const DAY_MS = 86400000;
const TERMS_VERSION = '2026-10';
const { CODES, isAdminUser } = require('../lib/admins');

const EMPTY_LIMITS = {
  products: 0,
  salesPerMonth: 0,
  customers: 0,
  remindersPerMonth: 0,
  sellers: 0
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
  const trial = sub.status === 'trial';
  const plan = plans.getPlan(sub.planId) || null;
  const deleteAtMs = Number(sub.deleteAtMs) || null;

  return {
    status,
    planId: plan ? plan.id : null,
    planName: trial ? 'Essai gratuit' : plan ? plan.name : 'Aucun forfait',
    limits: trial ? plans.TRIAL.limits : plan ? plan.limits : EMPTY_LIMITS,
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

/* Essai offert une seule fois : nouveaux comptes et comptes bloqués sans avoir jamais eu d'essai ni payé. */
function trialFields(now) {
  const end = now + plans.TRIAL.days * DAY_MS;
  return {
    status: 'trial',
    planId: null,
    trialEndsAtMs: end,
    expiresAtMs: end,
    deleteAtMs: end + plans.BILLING.expiredGraceDays * DAY_MS,
    updatedAtMs: now
  };
}

const neverHadTrial = (s) => !s.planId && !s.trialEndsAtMs && !s.lastPaymentId;

/* Vue du compte : celle du patron si l'utilisateur est vendeur dans une boutique. */
async function accountView(uid, own, now, makeAdmin) {
  const link = await db.collection('memberships').doc(uid).get();
  if (link.exists) {
    const ownerUid = link.data().ownerUid;
    const [ownerSub, profile] = await db.getAll(
      db.collection('subscriptions').doc(ownerUid),
      db.collection('users').doc(ownerUid)
    );
    if (ownerSub.exists) {
      return Object.assign(view(ownerSub.data(), now, true), {
        needsTerms: needsTerms(own, makeAdmin),
        deleteAtMs: null,
        daysUntilDelete: null,
        role: 'seller',
        shopId: ownerUid,
        shopName: (profile.exists && profile.data().businessName) || 'Boutique',
        hasTeam: true
      });
    }
  }
  const team = await db.collection('users').doc(uid).collection('members').limit(1).get();
  return Object.assign(view(own, now, makeAdmin), { role: 'owner', shopId: uid, hasTeam: !team.empty });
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
        let current = subSnap.data();
        if (neverHadTrial(current)) {
          const patch = trialFields(now);
          t.update(subRef, patch);
          current = Object.assign({}, current, patch);
        }
        if (accepted && current.termsVersion !== TERMS_VERSION) {
          const patch = { termsVersion: TERMS_VERSION, termsAcceptedAtMs: now, updatedAtMs: now };
          t.update(subRef, patch);
          return Object.assign({}, current, patch);
        }
        return current;
      }

      if (!makeAdmin && !accepted) return null;
      /* Les nouveaux comptes passent obligatoirement par Google. */
      if (((req.user.firebase || {}).sign_in_provider) !== 'google.com') return { googleRequired: true };

      const terms = accepted ? { termsVersion: TERMS_VERSION, termsAcceptedAtMs: now } : {};
      const doc = Object.assign({ createdAtMs: now }, trialFields(now), terms);

      const body = req.body || {};
      const ref = CODES.has(body.ref) ? body.ref : null;
      if (ref) doc.referredBy = ref;
      const profile = {};
      const shopName = String(body.shopName || '').trim().slice(0, 80);
      const phone = String(body.phone || '').trim().slice(0, 24);
      if (shopName) profile.businessName = shopName;
      if (phone) profile.phone = phone;

      t.create(subRef, doc);
      if (Object.keys(profile).length) t.set(db.collection('users').doc(uid), profile, { merge: true });
      if (!makeAdmin) {
        t.set(db.collection('adminStats').doc('referrals'), { [ref || 'direct']: FieldValue.increment(1) }, { merge: true });
      }
      if (!makeAdmin) {
        t.set(
          statsRef,
          {
            counters: {
              total: FieldValue.increment(1),
              trial: FieldValue.increment(1)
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
    if (sub.googleRequired) return res.status(403).json({ error: 'google_required' });

    await syncClaims(uid, sub, makeAdmin);

    return res.json({
      ok: true,
      isAdmin: makeAdmin,
      refreshToken: true,
      subscription: await accountView(uid, sub, now, makeAdmin)
    });
  })
);

router.get(
  '/me',
  wrap(async (req, res) => {
    const snap = await db.collection('subscriptions').doc(req.user.uid).get();
    res.set('Cache-Control', 'no-store');
    if (!snap.exists) return res.status(404).json({ error: 'no_subscription' });

    let sub = snap.data();
    const now = Date.now();
    if (neverHadTrial(sub)) {
      const patch = trialFields(now);
      await snap.ref.update(patch);
      sub = Object.assign({}, sub, patch);
    }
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
      subscription: await accountView(req.user.uid, sub, now, makeAdmin)
    });
  })
);

module.exports = router;
