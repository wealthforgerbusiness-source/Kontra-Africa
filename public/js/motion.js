/* ==========================================================================
   Kontra Africa — Motion design v2 (liquide / verre)
   - Ondulation liquide au toucher sur tous les boutons interactifs
   - Reflet de verre qui suit le curseur (ordinateur)
   - Entrée fluide des éléments au défilement (reveal)
   - Transitions douces entre les vues de l'application
   - Respecte "Réduire les mouvements" (accessibilité)
   - Aucun emoji, aucun point lumineux clignotant, aucun bouton qui clignote
   ========================================================================== */

(function () {
  'use strict';

  const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (REDUCED) {
    // On désactive tout le mouvement, mais on garde l'interface fonctionnelle.
    document.documentElement.classList.add('no-motion');
    return;
  }

  /* ------------------------------------------------------------------ */
  /* 1. Ondulation liquide au toucher (ripple)                          */
  /* ------------------------------------------------------------------ */

  const RIPPLE_SELECTOR = [
    '.btn', '.quick button', .chip, '.tab-plus button', '.plan-pill',
    '.seg button', '.auth-tabs button', '.item', '.card', '.plan',
    '.side-nav button', '.tab', '.mini', '.btn-ghost', '.btn-gold',
    '.btn-dark', '.side-plus'
  ].join(', ');

  // Créer une seule feuille de style dynamique pour les bulles de ripple.
  const style = document.createElement('style');
  style.textContent = `
    .kt-ripple {
      position: absolute;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.45);
      transform: translate(-50%, -50%) scale(0);
      animation: ktRipple 0.6s cubic-bezier(0.22, 1, 0.36, 1) forwards;
      pointer-events: none;
      z-index: 1;
    }
    @keyframes ktRipple {
      to { transform: translate(-50%, -50%) scale(2.4); opacity: 0; }
    }
    .kt-target-relative { position: relative; overflow: hidden; }
  `;
  document.head.appendChild(style);

  function makeRelative(target) {
    if (target.classList.contains('kt-target-relative')) return;
    const pos = window.getComputedStyle(target).position;
    if (pos === 'static') target.style.position = 'relative';
    target.classList.add('kt-target-relative');
    target.style.overflow = 'hidden';
  }

  document.addEventListener(
    'pointerdown',
    function (event) {
      const target = event.target && event.target.closest
        ? event.target.closest(RIPPLE_SELECTOR)
        : null;
      if (!target || target.disabled || target.getAttribute('aria-disabled') === 'true') return;

      makeRelative(target);

      const rect = target.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      const size = Math.max(rect.width, rect.height) * 1.6;
      const bubble = document.createElement('span');
      bubble.className = 'kt-ripple';
      bubble.style.width = size + 'px';
      bubble.style.height = size + 'px';
      bubble.style.left = (event.clientX - rect.left) + 'px';
      bubble.style.top = (event.clientY - rect.top) + 'px';

      // Couleur adaptée : blanc sur boutons colorés, vert sur fond clair
      const isDark = target.classList.contains('btn-gold') ||
                     target.classList.contains('btn-dark') ||
                     target.classList.contains('tab-plus') ||
                     target.getAttribute('data-choose') ||
                     target.closest('.plan-featured');
      bubble.style.background = isDark ? 'rgba(255, 255, 255, 0.55)' : 'rgba(11, 107, 79, 0.35)';

      target.appendChild(bubble);
      setTimeout(() => {
        if (bubble.parentNode) bubble.parentNode.removeChild(bubble);
      }, 600);
    },
    { passive: true }
  );

  /* ------------------------------------------------------------------ */
  /* 2. Reflet de verre qui suit le curseur (ordinateur uniquement)     */
  /* ------------------------------------------------------------------ */

  const GLOW_SELECTOR = [
    '.card', '.plan', '.stat', '.item', '.quick button', '.pos-product',
    '.panel', '.calc', '.confirm-card'
  ].join(', ');

  let glowFrame = 0;
  let glowLast = null;

  document.addEventListener(
    'pointermove',
    function (event) {
      if (event.pointerType === 'touch') return; // pas de reflet sur tactile
      glowLast = event;
      if (glowFrame) return;
      glowFrame = window.requestAnimationFrame(function () {
        glowFrame = 0;
        const e = glowLast;
        if (!e || !e.target || !e.target.closest) return;
        const el = e.target.closest(GLOW_SELECTOR);
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        // Reflet liquide elliptique, doux
        el.style.setProperty('--mx', x + 'px');
        el.style.setProperty('--my', y + 'px');
        el.classList.add('kt-glow-active');
        // Retirer la classe après un court délai pour éviter de laisser l'effet figé
        clearTimeout(el._glowTimer);
        el._glowTimer = setTimeout(() => el.classList.remove('kt-glow-active'), 120);
      });
    },
    { passive: true }
  );

  /* ------------------------------------------------------------------ */
  /* 3. Entrée fluide des éléments au défilement (reveal on scroll)     */
  /* ------------------------------------------------------------------ */

  const REVEAL_SELECTOR = '.reveal, .reveal-left, .reveal-right, .reveal-zoom, .card, .plan, .stat, .item';

  function revealOnScroll() {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('in');
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -80px 0px' }
    );

    document.querySelectorAll(REVEAL_SELECTOR).forEach((el) => {
      observer.observe(el);
    });
  }

  // Démarrer le reveal après un petit délai pour laisser le DOM se stabiliser.
  setTimeout(revealOnScroll, 100);

  /* ------------------------------------------------------------------ */
  /* 4. Transitions douces entre les vues (fade-up)                     */
  /* ------------------------------------------------------------------ */

  const views = document.querySelectorAll('.view');
  views.forEach((view) => {
    view.classList.add('page-enter');
  });

  // Exposition pour d'autres scripts qui souhaitent déclencher une transition de vue.
  window.KontraMotion = {
    revealOnScroll,
    makeRelative,
  };
})();
