'use strict';

const express = require('express');
const admin = require('firebase-admin');
const plans = require('../config/plans');
const purgeAccount = require('../lib/purge');
const { ADMIN_EMAILS, codeOf, isAdminEmail, isAdminUser } = require('../lib/admins');

const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;
const AggregateField = admin.firestore.AggregateField;
const router = express.Router();

const DAY_MS = 86400000;
const STATS_TTL_MS = 60 * 1000;
const MONTHS_BACK = 6;
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 50;
const MAX_FALLBACK_SCAN = 100;
const MAX_MRR_SCAN = 1000;
const UID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const PAY_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MONTH_ID_RE = /^\d{4}-\d{2}$/;
const STATUSES = ['trial', 'active', 'expired'];
const CURRENCIES = Object.freeze(['USD', 'XOF', 'XAF', 'CDF']);
let statsCache = { at: 0, body: null };

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

async function requireAdmin(req, res, next) {
  const match = /^Bearer\s+(\S+)$/.exec(req.get('Authorization') || '');
  if (!match) return res.status(401).json({ error: 'unauthorized' });
  try {
    const decoded = await admin.auth().verifyIdToken(match[1], true);
    if (decoded.admin !== true || !isAdminUser(decoded)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    req.user = decoded;
    res.set('Cache-Control', 'no-store');
    return next();
  } catch (_err) {
    return res.status(401).json({ error: 'unauthorized' });
  }
}

function monthId(date) {
  return date.toISOString().slice(0, 7);
}

function lastMonths(now) {
  const ids = [];
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  for (let i = 0; i < MONTHS_BACK; i += 1) {
    ids.push(monthId(d));
    d.setUTCMonth(d.getUTCMonth() - 1);
  }
  return ids;
}

function getRate(cur) {
  if (cur === 'USD') return 1;
  if (plans.USD_RATES && Number.isFinite(Number(plans.USD_RATES[cur]))) {
    return Number(plans.USD_RATES[cur]);
  }
  return null;
}

function toUsd(byCurrency) {
  let total = 0;
  Object.keys(byCurrency || {}).forEach((cur) => {
    const rate = getRate(cur);
    const value = Number(byCurrency[cur]);
    if (rate && Number.isFinite(value)) total += value / rate;
  });
  return Math.round(total * 100) / 100;
}

function cleanMap(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  Object.keys(value).forEach((k) => {
    const n = Number(value[k]);
    if (Number.isFinite(n)) out[k] = Math.round(n * 100) / 100;
  });
  return out;
}

function monthView(id, data) {
  const d = data || {};
  const gross = cleanMap(d.gross);
  const fee = cleanMap(d.fee);
  const net = cleanMap(d.net);
  return {
    month: id,
    paidCount: Number(d.paidCount) || 0,
    deletedCount: Number(d.deletedCount) || 0,
    gross,
    fee,
    net,
    grossUsd: Number.isFinite(Number(d.grossUsd)) ? Number(d.grossUsd) : toUsd(gross),
    feeUsd: Number.isFinite(Number(d.feeUsd)) ? Number(d.feeUsd) : toUsd(fee),
    netUsd: Number.isFinite(Number(d.netUsd)) ? Number(d.netUsd) : toUsd(net),
    byCountry: d.byCountry && typeof d.byCountry === 'object' ? d.byCountry : {}
  };
}

function emptyMrr() {
  const zero = {};
  CURRENCIES.forEach((cur) => {
    zero[cur] = 0;
  });
  const byPlan = {};
  plans.PAID_PLAN_IDS.forEach((id) => {
    byPlan[id] = 0;
  });
  return {
    mrr: zero,
    mrrUsd: 0,
    activeByCurrency: Object.assign({}, zero),
    activeByPlan: byPlan
  };
}

function mrrUsdFromPlans(activeByPlan) {
  let total = 0;
  plans.PAID_PLAN_IDS.forEach((id) => {
    const plan = plans.getPlan(id);
    const count = Number(activeByPlan[id]) || 0;
    if (plan && Number.isFinite(Number(plan.priceUsd))) {
      total += count * Number(plan.priceUsd);
    }
  });
  return Math.round(total * 100) / 100;
}

async function computeMrrAggregate() {
  const col = db.collection('subscriptions');
  const [sums, planCounts] = await Promise.all([
    Promise.all(
      CURRENCIES.map((cur) =>
        col
          .where('status', '==', 'active')
          .where('currency', '==', cur)
          .aggregate({ total: AggregateField.sum('paidAmount'), count: AggregateField.count() })
          .get()
      )
    ),
    Promise.all(
      plans.PAID_PLAN_IDS.map((id) =>
        col.where('status', '==', 'active').where('planId', '==', id).count().get()
      )
    )
  ]);

  const mrr = {};
  const activeByCurrency = {};
  CURRENCIES.forEach((cur, i) => {
    const data = sums[i].data();
    mrr[cur] = Number(data.total) || 0;
    activeByCurrency[cur] = Number(data.count) || 0;
  });

  const activeByPlan = {};
  plans.PAID_PLAN_IDS.forEach((id, i) => {
    activeByPlan[id] = planCounts[i].data().count;
  });

  const mrrUsd = mrrUsdFromPlans(activeByPlan) || toUsd(mrr);
  return { mrr, mrrUsd, activeByCurrency, activeByPlan };
}

async function computeMrrScan() {
  const snap = await db.collection('subscriptions').where('status', '==', 'active').limit(MAX_MRR_SCAN).get();
  const base = emptyMrr();
  snap.forEach((d) => {
    const s = d.data();
    const cur = typeof s.currency === 'string' && s.currency in base.mrr ? s.currency : 'USD';
    base.mrr[cur] += Number(s.paidAmount) || 0;
    base.activeByCurrency[cur] += 1;
    if (s.planId in base.activeByPlan) base.activeByPlan[s.planId] += 1;
  });
  base.mrrUsd = mrrUsdFromPlans(base.activeByPlan) || toUsd(base.mrr);
  return base;
}

async function computeMrr() {
  try {
    return await computeMrrAggregate();
  } catch (err) {
    console.error('computeMrr aggregate:', err && err.message ? err.message : err);
    try {
      return await computeMrrScan();
    } catch (err2) {
      console.error('computeMrr scan:', err2 && err2.message ? err2.message : err2);
      return emptyMrr();
    }
  }
}

function addMaps(target, source) {
  Object.keys(source || {}).forEach((k) => {
    const n = Number(source[k]);
    if (Number.isFinite(n)) target[k] = (target[k] || 0) + n;
  });
}

async function buildStats() {
  const now = new Date();
  const ids = lastMonths(now);

  const [statsSnap, mrr] = await Promise.all([db.collection('adminStats').limit(36).get(), computeMrr()]);
  const byId = new Map();
  statsSnap.forEach((d) => byId.set(d.id, d.data()));

  const global = byId.get('global') || {};
  const c = global.counters || {};

  const months = ids.map((id) => monthView(id, byId.get(id) || null));

  const totals = { paidCount: 0, gross: {}, fee: {}, net: {}, grossUsd: 0, feeUsd: 0, netUsd: 0 };
  const countries = {};
  byId.forEach((data, id) => {
    if (!MONTH_ID_RE.test(id)) return;
    totals.paidCount += Number(data.paidCount) || 0;
    addMaps(totals.gross, data.gross);
    addMaps(totals.fee, data.fee);
    addMaps(totals.net, data.net);
    const by = data.byCountry && typeof data.byCountry === 'object' ? data.byCountry : {};
    Object.keys(by).forEach((code) => {
      const perCur = by[code] && typeof by[code] === 'object' ? by[code] : {};
      Object.keys(perCur).forEach((cur) => {
        const v = perCur[cur] || {};
        const key = code + '|' + cur;
        if (!countries[key]) countries[key] = { country: code, currency: cur, count: 0, gross: 0, net: 0 };
        countries[key].count += Number(v.count) || 0;
        countries[key].gross += Number(v.gross) || 0;
        countries[key].net += Number(v.net) || 0;
      });
    });
  });

  totals.grossUsd = toUsd(totals.gross);
  totals.feeUsd = toUsd(totals.fee);
  totals.netUsd = toUsd(totals.net);

  return {
    ok: true,
    generatedAtMs: now.getTime(),
    countsAtMs: Number(global.countsAtMs) || null,
    counters: {
      total: Number(c.total) || 0,
      trial: Number(c.trial) || 0,
      active: Number(c.active) || 0,
      expired: Number(c.expired) || 0,
      deleted: Number(c.deleted) || 0,
      deletedTrial: Number(c.deletedTrial) || 0,
      deletedPaid: Number(c.deletedPaid) || 0,
      deletedManual: Number(c.deletedManual) || 0
    },
    mrr,
    totals: {
      paidCount: totals.paidCount,
      gross: cleanMap(totals.gross),
      fee: cleanMap(totals.fee),
      net: cleanMap(totals.net),
      grossUsd: totals.grossUsd,
      feeUsd: totals.feeUsd,
      netUsd: totals.netUsd
    },
    countries: Object.keys(countries).map((k) => countries[k]),
    thisMonth: months[0],
    months
  };
}

function userView(sub, authUser, now) {
  const expiresAtMs = Number(sub.expiresAtMs) || 0;
  const deleteAtMs = Number(sub.deleteAtMs) || null;
  return {
    uid: sub.__uid,
    email: authUser && authUser.email ? authUser.email : null,
    name: authUser && authUser.displayName ? authUser.displayName : null,
    status: sub.status || 'expired',
    planId: sub.planId || null,
    country: sub.country || null,
    currency: sub.currency || null,
    createdAtMs: Number(sub.createdAtMs) || null,
    expiresAtMs,
    daysLeft: expiresAtMs > now ? Math.ceil((expiresAtMs - now) / DAY_MS) : 0,
    deleteAtMs,
    daysUntilDelete: deleteAtMs ? Math.max(0, Math.ceil((deleteAtMs - now) / DAY_MS)) : null,
    isAdmin: authUser ? isAdminEmail(authUser.email) : false
  };
}

router.use(requireAdmin);

router.get('/ping', (req, res) => {
  res.json({ ok: true, email: req.user.email });
});

router.get(
  '/stats',
  wrap(async (_req, res) => {
    const now = Date.now();
    if (statsCache.body && now - statsCache.at < STATS_TTL_MS) {
      return res.json(statsCache.body);
    }
    const body = await buildStats();
    statsCache = { at: now, body };
    return res.json(body);
  })
);

router.get(
  '/users',
  wrap(async (req, res) => {
    const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_PAGE_LIMIT));
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    if (status && !STATUSES.includes(status)) return res.status(400).json({ error: 'invalid' });

    const before = req.query.before !== undefined ? Number(req.query.before) : null;
    if (before !== null && !Number.isFinite(before)) return res.status(400).json({ error: 'invalid' });

    let docs;
    let hasMore;
    try {
      let query = db.collection('subscriptions');
      if (status) query = query.where('status', '==', status);
      query = query.orderBy('createdAtMs', 'desc');
      if (before !== null) query = query.startAfter(before);
      const snap = await query.limit(limit + 1).get();
      hasMore = snap.size > limit;
      docs = snap.docs.slice(0, limit);
    } catch (err) {
      console.error('users query:', err && err.message ? err.message : err);
      let fb = db.collection('subscriptions');
      if (status) fb = fb.where('status', '==', status);
      const snap = await fb.limit(MAX_FALLBACK_SCAN).get();
      const all = snap.docs
        .filter((d) => before === null || (Number(d.data().createdAtMs) || 0) < before)
        .sort((a, b) => (Number(b.data().createdAtMs) || 0) - (Number(a.data().createdAtMs) || 0));
      docs = all.slice(0, limit);
      hasMore = all.length > limit;
    }
    const subs = docs.map((d) => Object.assign({ __uid: d.id }, d.data()));

    const authMap = new Map();
    if (subs.length) {
      const result = await admin.auth().getUsers(subs.map((s) => ({ uid: s.__uid })));
      result.users.forEach((u) => authMap.set(u.uid, u));
    }

    const now = Date.now();
    const users = subs.map((s) => userView(s, authMap.get(s.__uid), now));
    const last = subs.length ? Number(subs[subs.length - 1].createdAtMs) : null;

    return res.json({
      ok: true,
      users,
      nextBefore: hasMore && Number.isFinite(last) ? last : null
    });
  })
);

router.get(
  '/payments',
  wrap(async (req, res) => {
    const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || DEFAULT_PAGE_LIMIT));
    let query = db.collection('payments').orderBy('createdAtMs', 'desc');
    if (req.query.before !== undefined) {
      const before = Number(req.query.before);
      if (!Number.isFinite(before)) return res.status(400).json({ error: 'invalid' });
      query = query.startAfter(before);
    }
    const snap = await query.limit(limit + 1).get();
    const hasMore = snap.size > limit;
    const docs = snap.docs.slice(0, limit);

    const payments = docs.map((d) => {
      const p = d.data();
      return {
        id: d.id,
        uid: p.uid,
        planId: p.planId,
        country: p.country,
        currency: p.currency,
        amount: p.amount,
        type: p.type,
        status: p.status,
        net: p.net !== undefined ? p.net : null,
        fee: p.fee !== undefined ? p.fee : null,
        network: p.network || null,
        createdAtMs: p.createdAtMs,
        paidAtMs: p.paidAtMs || null
      };
    });
    const last = payments.length ? payments[payments.length - 1].createdAtMs : null;

    return res.json({
      ok: true,
      payments,
      nextBefore: hasMore && Number.isFinite(last) ? last : null
    });
  })
);

router.get(
  '/alerts',
  wrap(async (_req, res) => {
    const [review, unmatched] = await Promise.all([
      db.collection('payments').where('status', '==', 'REVIEW').limit(25).get(),
      db.collection('unmatchedPayments').limit(25).get()
    ]);

    return res.json({
      ok: true,
      review: review.docs.map((d) => {
        const p = d.data();
        return {
          id: d.id,
          uid: p.uid,
          planId: p.planId,
          amount: p.amount,
          currency: p.currency,
          reason: p.failReason || null,
          saspayTxId: p.saspayTxId || null,
          createdAtMs: p.createdAtMs
        };
      }),
      unmatched: unmatched.docs.map((d) => {
        const p = d.data();
        return {
          id: d.id,
          reason: p.reason || null,
          amount: p.amount || null,
          currency: p.currency || null,
          country: p.country || null,
          network: p.network || null,
          createdAtMs: p.createdAtMs || null
        };
      })
    });
  })
);

router.post(
  '/users/:uid/delete',
  wrap(async (req, res) => {
    const uid = req.params.uid;
    if (!UID_RE.test(uid)) return res.status(400).json({ error: 'invalid' });
    if (!req.body || req.body.confirm !== true) {
      return res.status(400).json({ error: 'confirmation_required' });
    }
    if (uid === req.user.uid) return res.status(403).json({ error: 'cannot_delete_admin' });

    let authUser = null;
    try {
      authUser = await admin.auth().getUser(uid);
    } catch (err) {
      if (!err || err.code !== 'auth/user-not-found') throw err;
    }
    if (authUser && isAdminEmail(authUser.email)) {
      return res.status(403).json({ error: 'cannot_delete_admin' });
    }

    const subRef = db.collection('subscriptions').doc(uid);
    const subSnap = await subRef.get();
    const sub = subSnap.exists ? subSnap.data() : null;
    if (!authUser && !sub) return res.status(404).json({ error: 'not_found' });

    await purgeAccount(uid);

    if (sub) {
      const counters = {
        total: FieldValue.increment(-1),
        deleted: FieldValue.increment(1),
        deletedManual: FieldValue.increment(1)
      };
      if (STATUSES.includes(sub.status)) counters[sub.status] = FieldValue.increment(-1);
      if (sub.lastPaymentId) counters.deletedPaid = FieldValue.increment(1);
      else counters.deletedTrial = FieldValue.increment(1);

      const now = Date.now();
      await Promise.all([
        db.collection('adminStats').doc('global').set({ counters, updatedAtMs: now }, { merge: true }),
        db
          .collection('adminStats')
          .doc(monthId(new Date(now)))
          .set({ deletedCount: FieldValue.increment(1), updatedAtMs: now }, { merge: true })
      ]);
    }

    statsCache = { at: 0, body: null };
    return res.json({ ok: true });
  })
);

router.post(
  '/users/:uid/activate',
  wrap(async (req, res) => {
    const uid = req.params.uid;
    const planId = req.body && req.body.planId;
    const days = Number(req.body && req.body.days);
    if (!UID_RE.test(uid) || !plans.isPaidPlan(planId) || !Number.isInteger(days) || days < 1 || days > 366) {
      return res.status(400).json({ error: 'invalid' });
    }
    await admin.auth().getUser(uid);

    const ref = db.collection('subscriptions').doc(uid);
    const expiresAtMs = await db.runTransaction(async (t) => {
      const snap = await t.get(ref);
      const prev = snap.exists ? snap.data() : {};
      const now = Date.now();
      const extend = prev.status === 'active' && prev.planId === planId && prev.expiresAtMs > now;
      const end = (extend ? prev.expiresAtMs : now) + days * DAY_MS;
      if (!prev.hasPaid) {
        const key = (prev.referredBy || 'direct') + '_paid';
        t.set(db.collection('adminStats').doc('referrals'), { [key]: FieldValue.increment(1) }, { merge: true });
      }
      t.set(
        ref,
        {
          status: 'active',
          planId,
          currency: 'USD',
          paidAmount: plans.getPlan(planId).priceUsd,
          createdAtMs: prev.createdAtMs || now,
          expiresAtMs: end,
          manualActivationAtMs: now,
          hasPaid: true,
          updatedAtMs: now,
          deleteAtMs: FieldValue.delete(),
          warnedAtMs: FieldValue.delete()
        },
        { merge: true }
      );
      return end;
    });

    statsCache = { at: 0, body: null };
    return res.json({ ok: true, expiresAtMs });
  })
);

router.get(
  '/referrals',
  wrap(async (req, res) => {
    const snap = await db.collection('adminStats').doc('referrals').get();
    const data = snap.data() || {};
    const base = String(process.env.APP_BASE_URL || '').replace(/\/+$/, '');
    const count = (key) => ({ signups: data[key] || 0, paid: data[key + '_paid'] || 0 });
    res.json({
      rows: ADMIN_EMAILS.map((email) =>
        Object.assign(
          {
            email,
            me: email === String(req.user.email).toLowerCase(),
            link: base + '/login.html?mode=signup&ref=' + codeOf(email)
          },
          count(codeOf(email))
        )
      ),
      direct: count('direct')
    });
  })
);

router.post(
  '/payments/:id/dismiss',
  wrap(async (req, res) => {
    const id = req.params.id;
    if (!PAY_ID_RE.test(id)) return res.status(400).json({ error: 'invalid' });

    const unmatchedRef = db.collection('unmatchedPayments').doc(id);
    const payRef = db.collection('payments').doc(id);
    const [unmatched, pay] = await db.getAll(unmatchedRef, payRef);

    if (unmatched.exists) await unmatchedRef.delete();
    else if (pay.exists && pay.data().status === 'REVIEW') {
      await payRef.update({ status: 'DISMISSED', dismissedAtMs: Date.now() });
    } else {
      return res.status(404).json({ error: 'not_found' });
    }
    return res.json({ ok: true });
  })
);

module.exports = router;
