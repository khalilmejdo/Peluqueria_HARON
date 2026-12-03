import { t } from './langue.js';

const zone = document.querySelector('[data-installation]');
if (zone && !matchMedia('(display-mode: standalone)').matches && !navigator.standalone) {
  const bouton = zone.querySelector('button');
  const aide = zone.querySelector('p');
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const navigateurAvecMenu = apple || /Chrome|Chromium|Edg|Safari/.test(navigator.userAgent);
  let invitation;

  bouton.textContent = t('pwa.installer');
  aide.textContent = t(apple ? 'pwa.apple' : 'pwa.menu');
  if (navigateurAvecMenu && isSecureContext) zone.hidden = false;

  addEventListener('beforeinstallprompt', (evenement) => {
    evenement.preventDefault();
    invitation = evenement;
    zone.hidden = false;
  });
  addEventListener('appinstalled', () => {
    invitation = null;
    zone.hidden = true;
  });
  bouton.addEventListener('click', async () => {
    if (!invitation) {
      aide.hidden = !aide.hidden;
      bouton.setAttribute('aria-expanded', String(!aide.hidden));
      return;
    }
    const invite = invitation;
    invitation = null;
    bouton.disabled = true;
    try {
      await invite.prompt();
    } catch {
      // Le navigateur peut invalider une invitation quand son état change.
    } finally {
      bouton.disabled = false;
      zone.hidden = !navigateurAvecMenu;
    }
  });
}

if ('serviceWorker' in navigator) {
  const v = new URL(import.meta.url).searchParams.get('v') || 'dev';
  const inscrire = () => navigator.serviceWorker.register('/sw.js?v=' + encodeURIComponent(v)).catch(() => {});
  if (document.readyState === 'complete') inscrire();
  else addEventListener('load', inscrire, { once: true });
}
