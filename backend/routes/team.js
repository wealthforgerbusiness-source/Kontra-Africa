'use strict';

const crypto = require('crypto');
const express = require('express');
const admin = require('firebase-admin');
const plans = require('../config/plans');

const db = admin.firestore();
const router = express.Router();
const INVITE_MS = 48 * 3600 * 1000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const members = (uid) => db.collection('users').doc(uid).collection('members');

router.use(
  wrap(async (req, res, next) => {
    const match = /^Bearer\s+(\S+)$/.exec(req.get('Authorization') || '');
    try {
      req.user = await admin.auth().verifyIdToken(match[1]);
    } catch (_err) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (req.user.email_verified !== true) return res.status(403).json({ error: 'email_not_verified' });
    res.set('Cache-Control', 'no-store');
    return next();
  })
);

function seatLimit(sub) {
  if (!sub || !['trial', 'active'].includes(sub.status) || !(sub.expiresAtMs > Date.now())) return 0;
  if (sub.status === 'trial') return plans.TRIAL.limits.sellers;
  const plan = plans.getPlan(sub.planId);
  return plan ? plan.limits.sellers : 0;
}

router.get(
  '/',
  wrap(async (req, res) => {
    const [sub, list] = await Promise.all([
      db.collection('subscriptions').doc(req.user.uid).get(),
      members(req.user.uid).get()
    ]);
    const max = seatLimit(sub.data());
    res.json({
      max,
      members: list.docs.map((d) => ({ uid: d.id, name: d.data().name, active: d.data().seat <= max }))
    });
  })
);

router.post(
  '/invite',
  wrap(async (req, res) => {
    const uid = req.user.uid;
    if ((await db.collection('memberships').doc(uid).get()).exists) return res.status(403).json({ error: 'forbidden' });
    const [sub, list] = await Promise.all([db.collection('subscriptions').doc(uid).get(), members(uid).get()]);
    if (list.size >= seatLimit(sub.data())) return res.status(409).json({ error: 'seat_limit' });

    const code = Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
    const old = await db.collection('invites').where('ownerUid', '==', uid).get();
    await Promise.all(old.docs.map((d) => d.ref.delete()));
    await db.collection('invites').doc(code).create({ ownerUid: uid, expiresAtMs: Date.now() + INVITE_MS });
    return res.json({ code });
  })
);

router.post(
  '/join',
  wrap(async (req, res) => {
    const uid = req.user.uid;
    const code = String((req.body && req.body.code) || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 8) return res.status(400).json({ error: 'bad_code' });

    const error = await db.runTransaction(async (t) => {
      const inviteRef = db.collection('invites').doc(code);
      const linkRef = db.collection('memberships').doc(uid);
      const invite = await t.get(inviteRef);
      if (!invite.exists || invite.data().expiresAtMs < Date.now()) return 'bad_code';
      const ownerUid = invite.data().ownerUid;
      if (ownerUid === uid) return 'own_code';
      if ((await t.get(linkRef)).exists) return 'already_member';
      if (!(await t.get(members(uid).limit(1))).empty) return 'has_team';

      const sub = await t.get(db.collection('subscriptions').doc(ownerUid));
      const list = await t.get(members(ownerUid));
      const taken = new Set(list.docs.map((d) => d.data().seat));
      let seat = 1;
      while (taken.has(seat)) seat += 1;
      if (seat > seatLimit(sub.data())) return 'seat_limit';

      const name = String(req.user.name || req.user.email).slice(0, 60);
      t.create(members(ownerUid).doc(uid), { name, seat, joinedAtMs: Date.now() });
      t.create(linkRef, { ownerUid });
      t.delete(inviteRef);
      return null;
    });
    if (error) return res.status(409).json({ error });
    return res.json({ ok: true });
  })
);

router.post(
  '/remove',
  wrap(async (req, res) => {
    const sellerUid = String((req.body && req.body.uid) || '');
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(sellerUid)) return res.status(400).json({ error: 'invalid' });
    const ref = members(req.user.uid).doc(sellerUid);
    if (!(await ref.get()).exists) return res.status(404).json({ error: 'not_found' });
    await Promise.all([ref.delete(), db.collection('memberships').doc(sellerUid).delete()]);
    return res.json({ ok: true });
  })
);

router.post(
  '/leave',
  wrap(async (req, res) => {
    const linkRef = db.collection('memberships').doc(req.user.uid);
    const link = await linkRef.get();
    if (link.exists) {
      await Promise.all([members(link.data().ownerUid).doc(req.user.uid).delete(), linkRef.delete()]);
    }
    res.json({ ok: true });
  })
);

module.exports = router;
