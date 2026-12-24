import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';

const origine = 'https://salon.example';
const sw = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8');

test('hors ligne, le dernier ticket reste lie a sa propre adresse', async () => {
  const gestionnaires = new Map();
  const pages = new Map();
  let enLigne = true;

  runInNewContext(sw, {
    URL, Headers, Response, AbortController, setTimeout, clearTimeout,
    self: {
      location: new URL('/sw.js', origine),
      addEventListener: (nom, fn) => gestionnaires.set(nom, fn),
    },
    caches: {
      open: async () => ({
        put: async (cle, reponse) => pages.set(cle, reponse),
        match: async (cle) => {
          const reponse = pages.get(cle);
          return reponse && Object.defineProperty(reponse.clone(), 'url', { value: reponse.url });
        },
      }),
    },
    fetch: async ({ url }) => {
      if (!enLigne) throw new TypeError('Hors ligne');
      const reponse = new Response('<html lang="fr"><p>' + new URL(url).pathname + '</p></html>');
      const cloner = reponse.clone.bind(reponse);
      reponse.clone = () => Object.defineProperty(cloner(), 'url', { value: url });
      return reponse;
    },
  });

  async function naviguer(chemin) {
    const travaux = [];
    let reponse;
    gestionnaires.get('fetch')({
      request: { url: origine + chemin, method: 'GET', mode: 'navigate', headers: new Headers() },
      respondWith: (p) => { reponse = p; },
      waitUntil: (p) => travaux.push(p),
    });
    const resultat = await reponse;
    await Promise.all(travaux);
    return resultat;
  }

  await naviguer('/');
  await naviguer('/ticket/A');
  await naviguer('/join');
  await naviguer('/contact');
  await naviguer('/fidelite/A');
  enLigne = false;

  assert.match(await (await naviguer('/')).text(), /data-hors-ligne="true"/);
  const ticket = await naviguer('/ticket/A');
  assert.equal(ticket.status, 200);
  assert.match(await ticket.text(), /data-hors-ligne="true".*<p>\/ticket\/A<\/p>/);
  assert.equal((await naviguer('/ticket/B')).status, 503);
  assert.equal((await naviguer('/contact')).status, 200);
  assert.equal((await naviguer('/fidelite/A')).status, 200);
  assert.equal((await naviguer('/fidelite/B')).status, 503, 'jamais la carte d un autre');
  assert.equal((await naviguer('/join')).status, 503);
});
