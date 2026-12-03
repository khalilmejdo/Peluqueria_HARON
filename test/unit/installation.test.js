import assert from 'node:assert/strict';
import test from 'node:test';

async function interfaceInstallation(t, { userAgent, standalone = false }) {
  const gestionnaires = new Map();
  const bouton = {
    addEventListener: (nom, fn) => gestionnaires.set(nom, fn),
    setAttribute() {},
  };
  const aide = { hidden: true };
  const zone = { hidden: true, querySelector: (nom) => nom === 'button' ? bouton : aide };
  const remplacements = {
    document: { documentElement: { lang: 'fr' }, querySelector: () => zone },
    matchMedia: () => ({ matches: standalone }),
    navigator: { userAgent, maxTouchPoints: 0 },
    isSecureContext: true,
    addEventListener: (nom, fn) => gestionnaires.set(nom, fn),
  };
  for (const [cle, valeur] of Object.entries(remplacements)) {
    const avant = Object.getOwnPropertyDescriptor(globalThis, cle);
    Object.defineProperty(globalThis, cle, { configurable: true, value: valeur });
    t.after(() => avant ? Object.defineProperty(globalThis, cle, avant) : delete globalThis[cle]);
  }
  await import('../../public/js/installation.js?' + encodeURIComponent(t.name));
  return { zone, bouton, aide, gestionnaires };
}

test('installation native, puis retrait de l’offre quand l’installation aboutit', async (t) => {
  const { zone, bouton, gestionnaires } = await interfaceInstallation(t, { userAgent: 'Chrome/150' });
  assert.equal(zone.hidden, false);
  assert.match(bouton.textContent, /Installer/);
  let prompts = 0;
  gestionnaires.get('beforeinstallprompt')({
    preventDefault() {},
    prompt: async () => { prompts++; },
  });
  assert.equal(prompts, 0);
  await gestionnaires.get('click')();
  assert.equal(prompts, 1);
  gestionnaires.get('appinstalled')();
  assert.equal(zone.hidden, true);
});

test('instructions manuelles sur iPhone', async (t) => {
  const { zone, aide, gestionnaires } = await interfaceInstallation(t, { userAgent: 'iPhone Safari' });
  assert.equal(zone.hidden, false);
  await gestionnaires.get('click')();
  assert.equal(aide.hidden, false);
  assert.match(aide.textContent, /Partager.*écran d’accueil/);
});

test('aucune invitation dans l’application déjà ouverte en mode autonome', async (t) => {
  const { zone } = await interfaceInstallation(t, { userAgent: 'Chrome/150', standalone: true });
  assert.equal(zone.hidden, true);
});
