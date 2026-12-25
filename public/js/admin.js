'use strict';

/* Les administrateurs et leurs codes de parrainage. Modifiable avec la variable ADMIN_EMAILS. */
const crypto = require('crypto');

const ADMIN_EMAILS = String(process.env.ADMIN_EMAILS || 'optisitedigital@gmail.com,chakrichie74@gmail.com')
  .split(',')
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

const codeOf = (email) => crypto.createHash('sha256').update(email).digest('hex').slice(0, 8);
const CODES = new Set(ADMIN_EMAILS.map(codeOf));
const isAdminEmail = (email) => ADMIN_EMAILS.includes(String(email || '').trim().toLowerCase());

/* Un admin doit être connecté avec Google : aucun mot de passe à deviner. */
function isAdminUser(decoded) {
  return (
    decoded.email_verified === true &&
    Boolean(decoded.firebase) &&
    decoded.firebase.sign_in_provider === 'google.com' &&
    isAdminEmail(decoded.email)
  );
}

module.exports = { ADMIN_EMAILS, CODES, codeOf, isAdminEmail, isAdminUser };
