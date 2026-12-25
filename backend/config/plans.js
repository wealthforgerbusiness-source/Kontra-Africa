'use strict';

/* ==========================================================================
   Kontra Africa — Catalogue d'offres (backend) — SÉCURISÉ
   - 4 forfaits payants uniquement : Starter $3, Standard $5, Business $10, Pro $20
   - Prix en USD uniquement (SaaSPay gère la conversion locale au paiement)
   - Aucun montant en monnaie locale stocké ici
   - Objets figés (Object.freeze) pour empêcher toute modification à l'exécution
   - Validation stricte des identifiants de plan et de pays
   ========================================================================== */

const BILLING = Object.freeze({
  cycleDays: 30,
  expiredGraceDays: 30,
  warnBeforeDeleteDays: Object.freeze([14, 7, 3, 1])
});

/* Plans payants : prix en USD, pas de conversion locale */
const PLANS = Object.freeze({
  starter: Object.freeze({
    id: 'starter',
    name: 'Starter',
    priceUsd: 3,
    rank: 1,
    limits: Object.freeze({
      products: 50,
      salesPerMonth: 100,
      customers: 10,
      remindersPerMonth: 10,
      sellers: 0
    })
  }),
  standard: Object.freeze({
    id: 'standard',
    name: 'Standard',
    priceUsd: 5,
    rank: 2,
    limits: Object.freeze({
      products: 200,
      salesPerMonth: 500,
      customers: 30,
      remindersPerMonth: 30,
      sellers: 2
    })
  }),
  business: Object.freeze({
    id: 'business',
    name: 'Business',
    priceUsd: 10,
    rank: 3,
    limits: Object.freeze({
      products: 1000,
      salesPerMonth: 2000,
      customers: 100,
      remindersPerMonth: 100,
      sellers: 5
    })
  }),
  pro: Object.freeze({
    id: 'pro',
    name: 'Pro',
    priceUsd: 20,
    rank: 4,
    limits: Object.freeze({
      products: 5000,
      salesPerMonth: 10000,
      customers: 500,
      remindersPerMonth: 500,
      sellers: 20
    })
  })
});

const TRIAL = Object.freeze({
  days: 14,
  limits: Object.freeze({ products: 20, salesPerMonth: 30, customers: 5, remindersPerMonth: 3, sellers: 1 })
});

const PAID_PLAN_IDS = Object.freeze(['starter', 'standard', 'business', 'pro']);

const COUNTRIES = Object.freeze({
  BJ: Object.freeze({
    code: 'BJ',
    name: 'Bénin',
    flag: 'assets/flags/benin.png',
    currency: 'XOF',
    dialCode: '229',
    feePercent: 2.2,
    methods: Object.freeze(['MTN MoMo', 'Moov Money', 'Celtiis Cash'])
  }),
  BF: Object.freeze({
    code: 'BF',
    name: 'Burkina Faso',
    flag: 'assets/flags/burkina-faso.png',
    currency: 'XOF',
    dialCode: '226',
    feePercent: 3,
    methods: Object.freeze(['Orange Money', 'Moov Money'])
  }),
  CM: Object.freeze({
    code: 'CM',
    name: 'Cameroun',
    flag: 'assets/flags/cameroun.png',
    currency: 'XAF',
    dialCode: '237',
    feePercent: 1.75,
    methods: Object.freeze(['MTN MoMo', 'Orange Money'])
  }),
  CI: Object.freeze({
    code: 'CI',
    name: "Côte d'Ivoire",
    flag: 'assets/flags/cote-ivoire.png',
    currency: 'XOF',
    dialCode: '225',
    feePercent: 1.8,
    methods: Object.freeze(['Orange Money', 'MTN MoMo', 'Wave', 'Moov Money'])
  }),
  ML: Object.freeze({
    code: 'ML',
    name: 'Mali',
    flag: 'assets/flags/mali.png',
    currency: 'XOF',
    dialCode: '223',
    feePercent: 1.75,
    methods: Object.freeze(['Orange Money', 'Moov Money'])
  }),
  CD: Object.freeze({
    code: 'CD',
    name: 'RD Congo',
    flag: 'assets/flags/rdc.png',
    currency: 'CDF',
    dialCode: '243',
    feePercent: 2.5,
    methods: Object.freeze(['Vodacom', 'Airtel Money', 'Orange Money'])
  }),
  SN: Object.freeze({
    code: 'SN',
    name: 'Sénégal',
    flag: 'assets/flags/senegal.png',
    currency: 'XOF',
    dialCode: '221',
    feePercent: 2.25,
    methods: Object.freeze(['Orange Money', 'Wave', 'YAS'])
  }),
  TG: Object.freeze({
    code: 'TG',
    name: 'Togo',
    flag: 'assets/flags/togo.png',
    currency: 'XOF',
    dialCode: '228',
    feePercent: 2.25,
    methods: Object.freeze(['Moov Money', 'MTN MoMo'])
  })
});

/* Vérifie qu'un planId est bien l'un des 4 forfaits autorisés */
function isValidPlanId(planId) {
  return typeof planId === 'string' && PAID_PLAN_IDS.includes(planId);
}

function getPlan(planId) {
  if (!isValidPlanId(planId)) return null;
  return PLANS[planId] || null;
}

function getCountry(code) {
  if (typeof code !== 'string') return null;
  return COUNTRIES[code.toUpperCase()] || null;
}

function isPaidPlan(planId) {
  return isValidPlanId(planId);
}

function priceFor(planId, countryCode) {
  const country = getCountry(countryCode);
  const plan = getPlan(planId);
  if (!country || !plan) return null;
  /* Prix en USD uniquement, identique pour tous les pays.
     SaaSPay gère la conversion en monnaie locale au moment du paiement. */
  return plan.priceUsd;
}

function methodAllowed(countryCode, method) {
  const country = getCountry(countryCode);
  if (!country || typeof method !== 'string') return false;
  return country.methods.includes(method);
}

function remainingDays(expiresAtMs, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const diff = Number(expiresAtMs) - now;
  if (!Number.isFinite(diff) || diff <= 0) return 0;
  return Math.min(BILLING.cycleDays, Math.ceil(diff / 86400000));
}

function upgradeQuote({ currentPlanId, targetPlanId, countryCode, paidAmount, expiresAtMs, nowMs } = {}) {
  const country = getCountry(countryCode);
  const current = currentPlanId ? getPlan(currentPlanId) : null;
  const target = getPlan(targetPlanId);
  if (!country || !target) return { ok: false, reason: 'invalid' };

  const targetPrice = priceFor(targetPlanId, countryCode);
  if (targetPrice === null) return { ok: false, reason: 'no_price' };

  /* Aucun plan courant : nouvel abonnement */
  if (!current) {
    return {
      ok: true,
      type: 'new',
      currency: country.currency,
      credit: 0,
      amount: targetPrice,
      days: BILLING.cycleDays
    };
  }

  /* Downgrade interdit en cours de période */
  if (target.rank < current.rank) return { ok: false, reason: 'downgrade_at_renewal' };

  /* Même plan : renouvellement */
  if (target.rank === current.rank) {
    return {
      ok: true,
      type: 'renew',
      currency: country.currency,
      credit: 0,
      amount: targetPrice,
      days: BILLING.cycleDays
    };
  }

  /* Upgrade : proratisation du temps restant */
  const days = remainingDays(expiresAtMs, nowMs);
  const paid = Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : priceFor(currentPlanId, countryCode) || 0;
  const credit = Math.floor((days / BILLING.cycleDays) * paid);
  const amount = Math.max(targetPrice - credit, Math.ceil(targetPrice * 0.1));
  const finalAmount = Number.isFinite(amount) && amount > 0 ? amount : targetPrice;

  return {
    ok: true,
    type: 'upgrade',
    currency: country.currency,
    credit: Math.max(0, credit),
    amount: finalAmount,
    days: BILLING.cycleDays
  };
}

function feeAndNet(amount, countryCode) {
  const country = getCountry(countryCode);
  if (!country || !Number.isFinite(amount) || amount < 0) return null;
  const fee = Math.round(amount * country.feePercent) / 100;
  return {
    gross: amount,
    fee,
    net: Math.round((amount - fee) * 100) / 100,
    feePercent: country.feePercent,
    currency: country.currency
  };
}

function publicCatalog() {
  return {
    billing: BILLING,
    plans: Object.values(PLANS).filter((p) => isPaidPlan(p.id)).map((p) => ({
      id: p.id,
      name: p.name,
      priceUsd: p.priceUsd,
      limits: p.limits
    })),
    countries: Object.values(COUNTRIES).map((c) => ({
      code: c.code,
      name: c.name,
      flag: c.flag,
      currency: c.currency,
      dialCode: c.dialCode,
      methods: c.methods,
      /* Pas de prix en monnaie locale ici : prix en USD uniquement */
      prices: {
        starter: priceFor('starter', c.code),
        standard: priceFor('standard', c.code),
        business: priceFor('business', c.code),
        pro: priceFor('pro', c.code)
      }
    }))
  };
}

module.exports = {
  BILLING,
  TRIAL,
  PLANS,
  COUNTRIES,
  PAID_PLAN_IDS,
  getPlan,
  getCountry,
  isPaidPlan,
  isValidPlanId,
  priceFor,
  methodAllowed,
  remainingDays,
  upgradeQuote,
  feeAndNet,
  publicCatalog
};
