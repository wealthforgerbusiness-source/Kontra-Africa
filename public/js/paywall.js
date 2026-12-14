/* ==========================================================================
   Kontra Africa — Paywall / Forfaits (v2)
   - 4 forfaits : Starter $3, Standard $5, Business $10, Pro $20
   - Prix en USD, SaaSPay convertit en monnaie locale
   - Affichage équitable, peu de défilement
   - Confirmation "Êtes-vous sûr ?" avant paiement
   - Sécurisé : URLs SaaSPay validées, montants vérifiés, pas d'injection HTML
   ========================================================================== */

import { api, payments, refreshAfterPayment, errorMessage, ApiError } from './firebase.js';
import { $, $$, h, clear, toast, setLoading, lockScroll, moneyPlain as money, formatDate } from './ui.js';

const PLAN_RANK = Object.freeze({ starter: 1, standard: 2, business: 3, pro: 4 });
const PLAN_NAMES = Object.freeze({ starter: 'Starter', standard: 'Standard', business: 'Business', pro: 'Pro' });
const PAID_PLAN_IDS = Object.freeze(['starter', 'standard', 'business', 'pro']);
const K_COUNTRY = 'kontra_country';
const CONTACT = 'optisitedigital@gmail.com';

const FALLBACK = Object.freeze({
  BJ: { flag: 'assets/flags/benin.png', currency: 'XOF', methods: ['MTN MoMo', 'Moov Money', 'Celtiis Cash'] },
  BF: { flag: 'assets/flags/burkina-faso.png', currency: 'XOF', methods: ['Orange Money', 'Moov Money'] },
  CM: { flag: 'assets/flags/cameroun.png', currency: 'XAF', methods: ['MTN MoMo', 'Orange Money'] },
  CI: { flag: 'assets/flags/cote-ivoire.png', currency: 'XOF', methods: ['Orange Money', 'MTN MoMo', 'Wave', 'Moov Money'] },
  ML: { flag: 'assets/flags/mali.png', currency: 'XOF', methods: ['Orange Money', 'Moov Money'] },
  CD: { flag: 'assets/flags/rdc.png', currency: 'CDF', methods: ['Vodacom', 'Airtel Money', 'Orange Money'] },
  SN: { flag: 'assets/flags/senegal.png', currency: 'XOF', methods: ['Orange Money', 'Wave', 'YAS'] },
  TG: { flag: 'assets/flags/togo.png', currency: 'XOF', methods: ['Moov Money', 'MTN MoMo'] }
});

const TIMEZONES = {
  'Africa/Kinshasa': 'CD',
  'Africa/Lubumbashi': 'CD',
  'Africa/Abidjan': 'CI',
  'Africa/Dakar': 'SN',
  'Africa/Lome': 'TG',
  'Africa/Porto-Novo': 'BJ',
  'Africa/Ouagadougou': 'BF',
  'Africa/Bamako': 'ML',
  'Africa/Douala': 'CM'
};

const TYPE_LABELS = Object.freeze({ new: 'Nouvel abonnement', renew: 'Renouvellement', upgrade: 'Passage à une offre supérieure' });

let ctx = null;
let data = FALLBACK;
let catalogLoaded = false;
let isOpen = false;
let busy = false;
let wired = false;
let country = 'CI';
let selected = '';
let quote = null;

function lsGet(key) {
  try { return localStorage.getItem(key); } catch (_e) { return null; }
}

function lsSet(key, value) {
  try { localStorage.setItem(key, value); } catch (_e) { return; }
}

function safeFlag(path) {
  return typeof path === 'string' && /^assets\/flags\/[a-z0-9-]+\.png$/.test(path) ? path : null;
}

function safeCheckoutUrl(value) {
  try {
    const url = new URL(String(value));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:') return null;
    if (host !== 'saspay.me' && !host.endsWith('.saspay.me')) return null;
    return url.toString();
  } catch (_e) {
    return null;
  }
}

function activeSub() {
  const sub = ctx && ctx.subscription();
  if (!sub) return null;
  return sub.status === 'active' && Number(sub.expiresAtMs) > Date.now() ? sub : null;
}

function guessCountry() {
  const sub = ctx && ctx.subscription();
  if (sub && FALLBACK[sub.country]) return sub.country;
  const saved = lsGet(K_COUNTRY);
  if (saved && FALLBACK[saved]) return saved;
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone && TIMEZONES[zone]) return TIMEZONES[zone];
  } catch (_e) { return 'CI'; }
  return 'CI';
}

async function loadCatalog() {
  if (catalogLoaded) return;
  catalogLoaded = true;
  try {
    const json = await api('/api/catalog', { auth: false });
    if (!json || !Array.isArray(json.countries)) return;
    const next = {};
    json.countries.forEach((c) => {
      if (!c || !FALLBACK[c.code] || !Array.isArray(c.methods) || !c.prices) return;
      const prices = {};
      PAID_PLAN_IDS.forEach((id) => {
        const value = Number(c.prices[id]);
        if (Number.isFinite(value) && value > 0) prices[id] = value;
      });
      if (PAID_PLAN_IDS.some((id) => !(id in prices))) return;
      next[c.code] = {
        flag: safeFlag(c.flag) || FALLBACK[c.code].flag,
        currency: String(c.currency || FALLBACK[c.code].currency),
        methods: c.methods.map((m) => String(m)).slice(0, 6),
        prices
      };
    });
    if (Object.keys(next).length) data = Object.assign({}, FALLBACK, next);
  } catch (_e) {
    catalogLoaded = false;
  }
}

function setError(message) {
  const node = $('#pay-error');
  if (!node) return;
  node.textContent = message || '';
  node.classList.toggle('hide', !message);
}

function setWaiting(on, text) {
  $('#pay-wait').classList.toggle('hide', !on);
  if (text) $('#pay-wait-text').textContent = text;
  busy = Boolean(on);
  $$('[data-choose]').forEach((b) => {
    if (on) b.setAttribute('data-wait', '1');
    else b.removeAttribute('data-wait');
  });
}

function renderHeader() {
  const sub = ctx && ctx.subscription();
  const eyebrow = $('#paywall-eyebrow');
  const title = $('#paywall-title');
  const text = $('#paywall-sub');
  const now = Date.now();
  const lapsed = !sub || sub.status === 'expired' || Number(sub.expiresAtMs) <= now;

  if (sub && sub.status === 'active' && !lapsed) {
    eyebrow.textContent = 'Votre offre : ' + (sub.planName || '');
    title.textContent = 'Renouveler ou changer d’offre';
    text.textContent = 'Valable jusqu’au ' + formatDate(sub.expiresAtMs) + '. Passer à une offre supérieure : le temps déjà payé est déduit.';
  } else if (lapsed) {
    eyebrow.textContent = 'Accès suspendu';
    title.textContent = 'Choisissez une offre pour continuer';
    text.textContent = 'Payez par Mobile Money dans votre monnaie. Vos données sont conservées tant que votre compte n’est pas supprimé.';
  } else {
    eyebrow.textContent = 'Essai gratuit';
    title.textContent = 'Passez à une offre payante';
    text.textContent = 'Payez par Mobile Money dans votre monnaie. Aucun renouvellement automatique.';
  }
}

function renderCountry() {
  const entry = data[country] || FALLBACK[country];
  if (!entry) return;
  const select = $('#pw-country');
  if (select && select.value !== country) select.value = country;

  const flag = $('#pw-flag');
  const path = safeFlag(entry.flag) || FALLBACK[country].flag;
  if (flag && flag.getAttribute('src') !== path) {
    flag.setAttribute('src', path);
    const label = select && select.selectedOptions[0] ? select.selectedOptions[0].textContent : '';
    flag.setAttribute('alt', label ? 'Drapeau : ' + label : 'Drapeau du pays choisi');
  }
  const methods = $('#pw-methods');
  if (methods) methods.textContent = entry.methods.join(', ');

  PAID_PLAN_IDS.forEach((id) => {
    const node = $('[data-pw-price="' + id + '"]');
    const price = Number(entry.prices && entry.prices[id]);
    if (node && Number.isFinite(price)) {
      node.textContent = '$' + price.toFixed(2);
      node.classList.remove('swap');
      void node.offsetWidth;
      node.classList.add('swap');
    }
  });
}

function renderCards() {
  const sub = activeSub();
  const currentRank = sub ? PLAN_RANK[sub.planId] || 0 : 0;

  PAID_PLAN_IDS.forEach((id) => {
    const card = $('[data-plan-card="' + id + '"]');
    const button = $('[data-choose="' + id + '"]');
    if (!card || !button) return;

    const old = $('.pw-tag', card);
    if (old) old.remove();

    button.disabled = false;
    button.textContent = 'Choisir ' + PLAN_NAMES[id];

    if (sub && id === sub.planId) {
      button.textContent = 'Renouveler ' + PLAN_NAMES[id];
      const tag = h('span', { class: 'badge badge-dark pw-tag', text: 'Offre actuelle', style: 'align-self:flex-start' });
      card.insertBefore(tag, card.firstElementChild);
    } else if (sub && PLAN_RANK[id] < currentRank) {
      button.disabled = true;
      button.textContent = 'Après votre offre actuelle';
    }
    card.classList.toggle('is-selected', id === selected);
    card.classList.toggle('current', sub && id === sub.planId);
  });
}

function clearSummary() {
  selected = '';
  quote = null;
  const box = $('#pay-summary');
  if (box) {
    clear(box);
    box.classList.add('hide');
  }
  renderCards();
}

function line(label, value, cls) {
  return h('div', { class: 'line' + (cls ? ' ' + cls : '') }, h('span', { text: label }), h('b', { text: value }));
}

function renderSummary() {
  const box = $('#pay-summary');
  if (!box) return;
  clear(box);
  if (!quote || !selected) {
    box.classList.add('hide');
    return;
  }

  const sub = activeSub();
  const duration =
    quote.type === 'renew' && sub
      ? '30 jours ajoutés à la fin de votre période actuelle'
      : '30 jours à partir d’aujourd’hui';

  box.append(
    line('Offre', PLAN_NAMES[selected]),
    line('Type', TYPE_LABELS[quote.type] || 'Abonnement'),
    line('Durée', duration)
  );
  if (quote.credit > 0) box.append(line('Temps restant déduit', '− ' + money(quote.credit, quote.currency)));
  box.append(line('Total à payer', '$' + Number(quote.amount).toFixed(2) + ' USD', 'total'));

  const pay = h('button', {
    type: 'button',
    class: 'btn btn-gold btn-lg btn-block',
    text: 'Payer $' + Number(quote.amount).toFixed(2) + ' USD',
    onclick: () => confirmPayment(pay)
  });
  const back = h('button', { type: 'button', class: 'btn btn-ghost btn-block', text: 'Changer d’offre', onclick: clearSummary });
  box.append(h('div', { class: 'stack', style: '--gap:.6rem;margin-top:.75rem' }, pay, back));
  box.classList.remove('hide');
  if (box.scrollIntoView) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function pick(planId, button) {
  if (busy || !PLAN_RANK[planId]) return;
  setError('');
  selected = planId;
  quote = null;
  renderCards();

  const box = $('#pay-summary');
  clear(box);
  box.append(h('p', { class: 'muted', text: 'Calcul du montant…' }));
  box.classList.remove('hide');
  setLoading(button, true);

  try {
    const result = await payments.quote(planId, country);
    if (selected !== planId) return;
    quote = result;
    renderSummary();
  } catch (err) {
    clearSummary();
    setError(errorMessage(err));
  } finally {
    setLoading(button, false);
  }
}

/* Modal de confirmation Oui / Non avant paiement */
function showConfirm(planId, amount, currency, onYes, onNo) {
  const existing = $('#confirm-overlay');
  if (existing) existing.remove();

  const overlay = h('div', {
    id: 'confirm-overlay',
    class: 'confirm-overlay open',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'confirm-title'
  }, [
    h('div', { class: 'confirm-card' }, [
      h('h2', { id: 'confirm-title', text: 'Confirmer le paiement' }),
      h('p', { text: 'Êtes-vous sûr de vouloir payer ce forfait ?' }),
      h('p', { class: 'muted', text: 'Montant : $' + Number(amount).toFixed(2) + ' ' + currency + '. Vous serez redirigé vers le paiement sécurisé SaaSPay.' }),
      h('div', { class: 'confirm-actions' }, [
        h('button', {
          type: 'button',
          class: 'btn btn-gold btn-lg',
          text: 'Oui, payer',
          onclick: () => { hideConfirm(); if (onYes) onYes(); }
        }),
        h('button', {
          type: 'button',
          class: 'btn btn-ghost btn-lg',
          text: 'Non, annuler',
          onclick: () => { hideConfirm(); if (onNo) onNo(); }
        })
      ])
    ])
  ]);
  document.body.appendChild(overlay);
}

function hideConfirm() {
  const overlay = $('#confirm-overlay');
  if (overlay) overlay.remove();
}

async function confirmPayment(button) {
  if (busy || !selected || !quote) return;
  setError('');

  showConfirm(selected, quote.amount, quote.currency, async () => {
    setLoading(button, true);
    try {
      const result = await payments.checkout(selected, country);
      const url = safeCheckoutUrl(result.checkoutUrl);
      if (!url) throw new ApiError('payment_provider_error', 0);

      if (Number(result.amount) !== Number(quote.amount) || result.currency !== quote.currency) {
        quote = { type: result.type, currency: result.currency, credit: result.credit, amount: result.amount };
        renderSummary();
        toast('Le montant a été mis à jour. Vérifiez puis confirmez à nouveau.', 'warn', 6000);
        setLoading(button, false);
        return;
      }

      busy = true;
      $('#pay-summary').classList.add('hide');
      $('#pay-wait').classList.remove('hide');
      $('#pay-wait-text').textContent = 'Redirection vers la page de paiement sécurisée…';
      window.location.assign(url);
    } catch (err) {
      busy = false;
      $('#pay-wait').classList.add('hide');
      setLoading(button, false);
      setError(errorMessage(err));
    }
  }, () => {
    // Annulé par l'utilisateur
  });
}

let carouselUpdate = () => {};

function setupCarousel() {
  const track = $('#pw-plans');
  const dots = $('#pw-dots');
  const prev = $('#pw-prev');
  const next = $('#pw-next');
  if (!track || !dots) return;
  const cards = Array.from(track.children);

  const buttons = cards.map((card, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-label', 'Offre ' + (i + 1));
    b.addEventListener('click', () => scrollToCard(i, true));
    dots.append(b);
    return b;
  });

  function leftFor(card) {
    return card.offsetLeft - (track.clientWidth - card.offsetWidth) / 2;
  }

  function scrollToCard(i, smooth) {
    const card = cards[Math.max(0, Math.min(cards.length - 1, i))];
    track.scrollTo({ left: leftFor(card), behavior: smooth ? 'smooth' : 'auto' });
  }

  function current() {
    const mid = track.scrollLeft + track.clientWidth / 2;
    let best = 0;
    let gap = Infinity;
    cards.forEach((card, i) => {
      const d = Math.abs(card.offsetLeft + card.offsetWidth / 2 - mid);
      if (d < gap) {
        gap = d;
        best = i;
      }
    });
    return best;
  }

  function update() {
    const scrollable = track.scrollWidth > track.clientWidth + 4;
    if (dots) dots.hidden = !scrollable;
    if (prev) prev.hidden = !scrollable;
    if (next) next.hidden = !scrollable;
    if (!scrollable) return;
    const i = current();
    buttons.forEach((b, k) => b.classList.toggle('on', k === i));
    if (prev) prev.disabled = track.scrollLeft <= 4;
    if (next) next.disabled = track.scrollLeft + track.clientWidth >= track.scrollWidth - 4;
  }

  let ticking = false;
  track.addEventListener(
    'scroll',
    () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        update();
      });
    },
    { passive: true }
  );
  if (prev) prev.addEventListener('click', () => scrollToCard(current() - 1, true));
  if (next) next.addEventListener('click', () => scrollToCard(current() + 1, true));
  window.addEventListener('resize', update);

  carouselUpdate = (planId) => {
    const idx = cards.findIndex((c) => c.getAttribute('data-plan-card') === planId);
    scrollToCard(idx < 0 ? 0 : idx, false);
    update();
  };
}

function show() {
  const overlay = $('#paywall');
  if (isOpen) return;
  isOpen = true;
  overlay.classList.remove('hide');
  overlay.classList.add('open');
  lockScroll(true);
  overlay.scrollTop = 0;
  const sub = activeSub();
  requestAnimationFrame(() => carouselUpdate(sub ? sub.planId : 'standard'));
}

function hide() {
  if (!isOpen) return;
  isOpen = false;
  $('#paywall').classList.add('hide');
  $('#paywall').classList.remove('open');
  lockScroll(false);
  setError('');
  clearSummary();
  $('#pay-wait').classList.add('hide');
  busy = false;
  hideConfirm();
}

function wire() {
  if (wired) return;
  wired = true;
  setupCarousel();

  const closeBtn = $('#paywall-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      if (!busy) hide();
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen && !busy) hide();
  });

  const countrySelect = $('#pw-country');
  if (countrySelect) {
    countrySelect.addEventListener('change', (event) => {
      if (busy) {
        event.target.value = country;
        return;
      }
      const code = event.target.value;
      if (!FALLBACK[code]) return;
      country = code;
      lsSet(K_COUNTRY, code);
      setError('');
      renderCountry();
      clearSummary();
    });
  }

  $('#paywall').addEventListener('click', (event) => {
    const button = event.target.closest('[data-choose]');
    if (button && !button.disabled) pick(button.dataset.choose, button);
  });
}

export function init(context) {
  ctx = context;
  wire();
}

export async function open(options) {
  const o = options || {};
  await loadCatalog();
  country = guessCountry();
  setError('');
  clearSummary();
  renderHeader();
  renderCountry();
  renderCards();
  show();
  if (o.plan && PLAN_RANK[o.plan]) {
    const button = $('[data-choose="' + o.plan + '"]');
    if (button && !button.disabled) pick(o.plan, button);
  }
}

export async function handleReturn(paymentId) {
  await loadCatalog();
  country = guessCountry();
  clearSummary();
  renderHeader();
  renderCountry();
  renderCards();
  show();
  setError('');
  setWaiting(true, 'Confirmation du paiement en cours…');

  let result = 'PENDING';
  try {
    result = await refreshAfterPayment(paymentId, 12);
  } catch (err) {
    setWaiting(false);
    setError(errorMessage(err));
    return;
  }
  setWaiting(false);

  if (result === 'SUCCESS') {
    try {
      await ctx.refreshAccount();
    } catch (_e) {
      toast('Paiement confirmé. Actualisez la page si votre offre ne s’affiche pas.', 'warn', 6000);
    }
    hide();
    toast('Paiement confirmé. Votre abonnement est activé.', 'ok', 5000);
    return;
  }

  if (result === 'FAILED' || result === 'CANCELLED') {
    setError('Le paiement n’a pas abouti. Vous pouvez réessayer. Si de l’argent a été débité, écrivez à ' + CONTACT + ' avec l’heure du paiement.');
    return;
  }

  if (result === 'REVIEW' || result === 'DISMISSED') {
    setError('Votre paiement a bien été reçu, mais il demande une vérification. Écrivez à ' + CONTACT + ' avec l’email de votre compte, la date et le montant.');
    return;
  }

  setError('Le paiement n’est pas encore confirmé. Votre accès s’activera automatiquement dès la confirmation. Vous pouvez fermer cette page.');
}
