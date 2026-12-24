/* eslint-env serviceworker */
/**
 * Le travailleur de service : garder la page utilisable quand le reseau tombe.
 *
 * LE CAS REEL. Le client est ASSIS DANS LE SALON, ou devant la vitrine, la ou
 * la 4G passe mal. Sa page de suivi est ouverte depuis dix minutes. Il la
 * rafraichit par reflexe — et sans ce fichier, il tombe sur l'ecran d'erreur du
 * navigateur, croit que le salon a un probleme, et va demander au comptoir.
 *
 * LE DANGER, qui est l'exact oppose. Un cache mal tenu sert une vieille page
 * pour toujours : le client verrait « 3 personnes devant vous » alors que c'est
 * son tour. C'est PIRE que pas de cache du tout. Trois regles l'evitent :
 *
 *   1. le nom du cache porte la VERSION DEPLOYEE, lue dans l'adresse de ce
 *      fichier (« /sw.js?v=<commit> »). Une mise en ligne change le nom, donc
 *      le cache entier est reconstruit et les anciens sont effaces ;
 *   2. une PAGE passe toujours par le RESEAU D'ABORD. Le cache n'est servi que
 *      si le reseau ne repond pas, et la page dit alors qu'elle est hors ligne ;
 *   3. l'API n'est JAMAIS mise en cache. Une position dans la file ne se
 *      conserve pas — c'est exactement la donnee qui devient fausse.
 *
 * Les fichiers statiques, eux, portent deja « ?v=<commit> » dans leur adresse :
 * un fichier change a une nouvelle adresse, donc le servir depuis le cache ne
 * peut pas donner une version perimee.
 */

const VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
const CACHE = 'salon-v2-' + VERSION;

/** Ce qui ne doit jamais entrer dans un cache. */
function jamaisEnCache(url) {
  return url.pathname.startsWith('/api/')
    || url.pathname.startsWith('/gestion')
    || url.pathname === '/healthz'
    // Le QR depend d'un reglage : il se recalcule, il ne se garde pas.
    || url.pathname === '/qr.svg'
    || url.pathname === '/qr.png';
}

function clePage(url) {
  if (url.pathname === '/') return 'vitrine-hors-ligne';
  if (/^\/ticket\/[^/]+$/.test(url.pathname)) return 'ticket-hors-ligne';
  // Les deux cartes qui se gardent sur l'ecran d'accueil.
  if (url.pathname === '/contact') return 'contact-hors-ligne';
  if (/^\/fidelite\/[^/]+$/.test(url.pathname)) return 'fidelite-hors-ligne';
  return null;
}

const EST_STATIQUE = /\.(css|js|woff2|woff|svg|png|jpg|jpeg|webp|avif|ico|webmanifest)$/;

/**
 * La page servie quand il n'y a ni reseau ni page en cache.
 *
 * Elle est ecrite ici, en dur : aller la chercher sur le reseau serait
 * exactement ce qui ne marche pas. Elle reprend les couleurs du salon pour ne
 * pas avoir l'air d'une erreur du navigateur.
 */
/*
 * LA PAGE HORS LIGNE EST CELLE DE LA MARQUE. Elle etait ecrite ici, au nom et
 * aux couleurs d'un seul salon : elle est maintenant demandee au serveur a
 * l'installation (/hors-ligne, dans la langue et la palette du salon) et gardee
 * en cache. Ce texte neutre ne sert que si meme cela a echoue.
 */
const PAGE_HORS_LIGNE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sin conexión · Hors ligne</title></head>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;text-align:center;padding:24px">
<div style="max-width:30ch">
<h1 style="font-size:22px;margin:0 0 12px">Sin conexión · Hors ligne</h1>
<p style="line-height:1.55;margin:0 0 20px;opacity:.75">Vuelve a cargar la página cuando tengas señal.<br>Rechargez la page quand le réseau revient.</p>
<a href="" style="display:inline-block;padding:12px 24px;border:1px solid;color:inherit;text-decoration:none">↻</a>
</div></body></html>`;

/**
 * UN RESEAU QUI NE REPOND NI NE REFUSE.
 *
 * `fetch` n'a aucun delai d'expiration. Une requete peut donc rester suspendue
 * indefiniment : ni reponse, ni erreur, donc pas de repli — la page tourne, et
 * le client regarde un sablier en croyant que le salon est en panne.
 *
 * Ce n'est pas un cas d'ecole. Le 24 septembre, un reseau mobile avalait les
 * paquets UDP de HTTP/3 sans rien renvoyer : le site s'ouvrait en wifi et
 * tournait sans fin en 5G. La cause a ete corrigee cote serveur, mais elle ne
 * sera pas la derniere du genre — un portail wifi d'hotel, un metro, un reseau
 * saturé produisent exactement le meme silence.
 *
 * Dix secondes : au-dela, mieux vaut la derniere page connue avec son bandeau
 * « sans connexion » qu'une attente qui ne finit pas. La page est de toute
 * facon rechargee des que le reseau revient.
 */
const DELAI_RESEAU_MS = 10000;

function avecDelai(requete, ms = DELAI_RESEAU_MS) {
  const controleur = new AbortController();
  const minuteur = setTimeout(() => controleur.abort(), ms);
  return fetch(requete, { signal: controleur.signal })
    .finally(() => clearTimeout(minuteur));
}

/* ------------------------------------------------------------------ */

self.addEventListener('install', (evenement) => {
  // Prendre la main tout de suite : sans cela, une correction urgente
  // attendrait que tous les onglets du salon soient fermes.
  evenement.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      const page = await fetch('/hors-ligne', { cache: 'no-store' });
      if (page.ok) await cache.put('page-hors-ligne', page);
    } catch {
      // Pas de reseau a l'installation : la page neutre fera l'affaire.
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (evenement) => {
  evenement.waitUntil((async () => {
    const noms = await caches.keys();
    await Promise.all(noms.filter((n) => n.startsWith('salon-') && n !== CACHE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (evenement) => {
  const requete = evenement.request;
  if (requete.method !== 'GET') return;

  const url = new URL(requete.url);
  if (url.origin !== self.location.origin) return;
  if (jamaisEnCache(url)) return;

  // Le flux temps reel est une connexion qui reste ouverte : l'intercepter la
  // casserait.
  if (requete.headers.get('accept') === 'text/event-stream') return;

  // --- une PAGE : le reseau d'abord, toujours ---
  if (requete.mode === 'navigate') {
    evenement.respondWith((async () => {
      try {
        const reponse = await avecDelai(requete);
        // La vitrine et le dernier ticket ont chacun une place. Le ticket
        // ne peut etre relu que depuis son adresse exacte.
        const cle = clePage(url);
        if (cle && reponse.status === 200 && !reponse.redirected) {
          const copie = reponse.clone();
          evenement.waitUntil(caches.open(CACHE)
            .then((cache) => cache.put(cle, copie))
            .catch(() => {}));
        }
        return reponse;
      } catch {
        const cache = await caches.open(CACHE);
        const cle = clePage(url);
        const gardee = cle && await cache.match(cle);
        if (gardee && new URL(gardee.url).pathname === url.pathname) {
          const entetes = new Headers(gardee.headers);
          entetes.delete('Content-Encoding');
          entetes.delete('Content-Length');
          const html = (await gardee.text()).replace('<html ', '<html data-hors-ligne="true" ');
          return new Response(html, { status: 200, headers: entetes });
        }
        const marque = await cache.match('page-hors-ligne');
        if (marque) return new Response(await marque.blob(), { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        return new Response(PAGE_HORS_LIGNE, {
          status: 503,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
    })());
    return;
  }

  // --- un FICHIER STATIQUE : le cache d'abord, sans risque ---
  //
  // Son adresse porte « ?v=<commit> » : un fichier modifie a une adresse
  // differente, donc ce qui sort du cache est forcement la bonne version.
  if (EST_STATIQUE.test(url.pathname)) {
    evenement.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const garde = await cache.match(requete);
      if (garde) return garde;
      const reponse = await fetch(requete);
      if (reponse.ok) cache.put(requete, reponse.clone());
      return reponse;
    })());
  }
});

/* ------------------------------------------------------------------ */
/*  Les notifications du personnel                                     */
/* ------------------------------------------------------------------ */

/**
 * Un message pousse arrive.
 *
 * LE NAVIGATEUR EXIGE QU'ON MONTRE QUELQUE CHOSE. Recevoir un message pousse et
 * n'afficher aucune notification est une faute que Chrome et Firefox
 * sanctionnent : quelques recidives et l'abonnement est revoque, sans un mot.
 * Meme un contenu illisible doit donc aboutir a une notification — d'ou le
 * repli plutot qu'un `return`.
 *
 * `renotify` avec un `tag` : deux tours pris coup sur coup REMPLACENT la meme
 * notification au lieu d'en empiler deux, mais l'appareil vibre quand meme la
 * seconde fois. Sans `renotify`, le remplacement est silencieux et le coiffeur
 * rate le second.
 */
self.addEventListener('push', (evenement) => {
  let contenu = {};
  try {
    contenu = evenement.data ? evenement.data.json() : {};
  } catch {
    contenu = {};
  }

  /*
   * LE SEUL TEXTE DE CE FICHIER, ET IL EST BILINGUE A LA MAIN.
   *
   * Le travailleur de service est un script CLASSIQUE — il est enregistre sans
   * « { type: 'module' } » — il ne peut donc pas importer langue.js. Il n'a pas
   * non plus de `document` ou lire la langue de la page.
   *
   * Tout le reste du texte vient du serveur, deja traduit, dans la charge du
   * message. Cette phrase-ci n'apparait que si cette charge arrive sans corps,
   * c'est-a-dire jamais en fonctionnement normal — mais une notification vide
   * serait plus inquietante qu'utile, et « quelque chose a bouge » vaut mieux que
   * rien. La langue voyage donc avec la charge.
   */
  const SECOURS = { es: 'Hay novedades en la fila.', fr: 'Du nouveau dans la file.' };
  const titre = contenu.titre || '';
  const options = {
    body: contenu.corps || SECOURS[contenu.langue] || SECOURS.es,
    icon: '/icones/192.png',
    badge: '/icones/192.png',
    tag: contenu.tag || 'haron',
    renotify: contenu.renotifier !== false,
    // Le coiffeur a les mains prises : la notification attend qu'on la lise,
    // elle ne disparait pas d'elle-meme au bout de cinq secondes.
    requireInteraction: false,
    data: { url: typeof contenu.url === 'string' ? contenu.url : '/gestion' },
  };

  evenement.waitUntil(self.registration.showNotification(titre, options));
});

/**
 * On appuie sur la notification.
 *
 * On REPREND l'onglet du salon s'il est deja ouvert, au lieu d'en ouvrir un
 * douzieme. Un coiffeur qui recoit vingt notifications dans la journee se
 * retrouverait sinon avec vingt onglets, et ce sont eux qui finissent par faire
 * ramer la tablette du comptoir.
 */
self.addEventListener('notificationclick', (evenement) => {
  evenement.notification.close();
  const cible = (evenement.notification.data && evenement.notification.data.url) || '/gestion';

  evenement.waitUntil((async () => {
    const fenetres = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const fenetre of fenetres) {
      if (new URL(fenetre.url).pathname.startsWith('/gestion') && 'focus' in fenetre) {
        await fenetre.focus();
        // Une fenetre deja ouverte sur la gestion n'a pas besoin d'etre
        // rechargee : elle suit la file en temps reel.
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(cible);
  })());
});

/**
 * Le navigateur renouvelle l'abonnement de lui-meme.
 *
 * Il arrive rarement, et toujours au mauvais moment. On ne peut pas appeler
 * l'API depuis ici sans session, mais on peut prevenir les onglets ouverts, qui
 * referont l'abonnement. Si aucun n'est ouvert, le prochain chargement de la
 * page de gestion s'en chargera : elle verifie son abonnement a chaque fois.
 */
self.addEventListener('pushsubscriptionchange', (evenement) => {
  evenement.waitUntil((async () => {
    const fenetres = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const fenetre of fenetres) fenetre.postMessage({ type: 'haron:reabonner' });
  })());
});
