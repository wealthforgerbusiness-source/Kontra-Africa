import { api } from './firebase.js';
import { $, h, clear, toast, moneyPlain } from './ui.js';

const ERRORS = {
  seat_limit: 'Limite de vendeurs atteinte pour votre offre. Passez à une offre supérieure.',
  bad_code: 'Code invalide ou expiré.',
  own_code: 'C’est votre propre code.',
  already_member: 'Vous êtes déjà dans une boutique.',
  has_team: 'Vous avez vos propres vendeurs : retirez-les d’abord.'
};

async function call(path, body) {
  try {
    return await api('/api/team' + path, body ? { method: 'POST', body } : {});
  } catch (err) {
    toast(ERRORS[err.code] || 'Action impossible. Vérifiez votre connexion.', 'error', 6000);
    return null;
  }
}

const button = (text, onclick, cls) => h('button', { type: 'button', class: 'btn btn-sm ' + (cls || ''), text, onclick });

let renderId = 0;

export async function render(ctx) {
  const id = ++renderId;
  const view = $('#view-account');
  const sub = ctx.subscription();
  if (!view || !sub) return;
  let panel = $('#team-panel');
  if (!panel) {
    panel = h('div', { class: 'panel', id: 'team-panel', style: 'padding:1rem' });
    view.append(panel);
  }
  clear(panel);
  panel.append(h('h2', { text: 'Vendeurs' }));
  const reload = async () => {
    await ctx.refreshAccount();
  };

  if (sub.role === 'seller') {
    panel.append(
      h('p', { text: 'Vous vendez pour : ' + sub.shopName }),
      button('Quitter la boutique', async () => {
        if (!(await ctx.confirm({ title: 'Quitter la boutique ?', text: 'Vous n’aurez plus accès à ses données.', ok: 'Quitter' }))) return;
        if (await call('/leave', {})) window.location.reload();
      }, 'btn-ghost')
    );
    return;
  }

  const team = await call('');
  if (!team) return;
  const today = ctx.store.dayId();
  let sales = [];
  if (team.members.length) {
    try {
      sales = (await ctx.store.loadDayReport(today)).sales.filter((s) => s.status !== 'cancelled');
    } catch (_err) {
      sales = [];
    }
  }

  if (id !== renderId) return;
  panel.append(h('p', { class: 'muted', text: team.members.length + ' / ' + team.max + ' vendeur(s) selon votre offre' }));
  team.members.forEach((m) => {
    const mine = sales.filter((s) => s.sellerName === m.name);
    const total = mine.reduce((sum, s) => sum + s.total, 0);
    panel.append(
      h('div', { class: 'item' },
        h('div', { class: 'item-main' },
          h('div', { class: 'item-title', text: m.name }),
          h('div', { class: 'item-sub', text: m.active
            ? mine.length + ' vente(s) aujourd’hui · ' + moneyPlain(total, ctx.store.getProfile().currency)
            : 'Bloqué : dépasse la limite de votre offre' })),
        button('Retirer', async () => {
          if (!(await ctx.confirm({ title: 'Retirer ce vendeur ?', text: m.name, ok: 'Retirer' }))) return;
          if (await call('/remove', { uid: m.uid })) await reload();
        }, 'btn-ghost'))
    );
  });

  const code = h('p', { style: 'font-size:1.6rem;font-weight:700;letter-spacing:.2em' });
  panel.append(
    button('Inviter un vendeur', async () => {
      const res = await call('/invite', {});
      if (res) code.textContent = res.code;
    }),
    code,
    h('p', { class: 'muted', text: 'Le code est valable 48 h, pour une seule personne. Elle crée son compte, ouvre « Compte et offre » et le saisit.' })
  );

  if (!team.members.length) {
    const input = h('input', { type: 'text', maxlength: '12', placeholder: 'Code reçu', autocapitalize: 'characters', 'aria-label': 'Code d’invitation' });
    panel.append(
      h('h3', { text: 'Rejoindre une boutique', style: 'margin-top:1rem' }),
      h('label', { class: 'field' }, input),
      button('Rejoindre', async () => {
        if (await call('/join', { code: input.value })) window.location.reload();
      })
    );
  }
}
