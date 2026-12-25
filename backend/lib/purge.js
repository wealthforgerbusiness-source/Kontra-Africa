'use strict';

/* Supprime toutes les données d'un compte, puis son accès. Utilisé par l'admin et le cron. */
const admin = require('firebase-admin');

async function deleteDocs(docs) {
  const db = admin.firestore();
  for (let i = 0; i < docs.length; i += 400) {
    const batch = db.batch();
    docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref || d));
    await batch.commit();
  }
}

module.exports = async function purgeAccount(uid) {
  const db = admin.firestore();
  const own = db.collection('memberships').doc(uid);
  const link = await own.get();
  if (link.exists) {
    await db.collection('users').doc(link.data().ownerUid).collection('members').doc(uid).delete();
  }

  const found = await Promise.all([
    db.collection('memberships').where('ownerUid', '==', uid).get(),
    db.collection('invites').where('ownerUid', '==', uid).get(),
    db.collection('payments').where('uid', '==', uid).get(),
    db.collection('processedTx').where('uid', '==', uid).get()
  ]);
  await deleteDocs(found.flatMap((s) => s.docs));
  await db.recursiveDelete(db.collection('users').doc(uid));
  await deleteDocs([own, db.collection('checkoutLocks').doc(uid), db.collection('subscriptions').doc(uid)]);

  try {
    await admin.auth().deleteUser(uid);
  } catch (err) {
    if (!err || err.code !== 'auth/user-not-found') throw err;
  }
};
