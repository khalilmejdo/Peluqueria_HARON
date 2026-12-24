/**
 * LES DEUX CARTES QUI SE GARDENT SUR LE TELEPHONE.
 *
 *   /contact             la carte de visite : appeler, ecrire, venir, reserver
 *   /contact.vcf         la meme, pour le repertoire du telephone
 *   /fidelite/<jeton>    la carte de fidelite d'UN client, toujours a jour
 *
 * Aucune des deux ne declare de manifeste : « ajouter a l'ecran d'accueil »
 * garde alors CETTE page, et non la vitrine.
 */
import { Router } from '../http/router.js';
import { config } from '../core/config.js';
import { escapeHtml, telephoneInternational, formatTelephone } from '../core/text.js';
import { lireTous, adressePublique, plagesDuJour } from '../core/reglages.js';
import { traduire } from '../core/langue.js';
import { jourLocal, jourSemaine } from '../core/temps.js';
import { encoder, versSvg } from '../core/qrcode.js';
import { vcard } from '../core/vcard.js';
import { suiviBloque, noterEchecSuivi, consommerJeton, PROFILES } from '../core/ratelimit.js';
import { programme, carteParJeton } from '../domain/fidelite.js';
import { page, marque, entete, pageErreur } from './mise-en-page.js';
import { filet, icone } from './ornements.js';
import { carteFidelite } from './fidelite.js';
import { horairesDuJour } from './vitrine.js';

export const siteContactRoutes = new Router();

const e = escapeHtml;

/** Les coordonnees du salon, une fois pour la page et pour le fichier. */
function coordonneesDe(r) {
  const indicatif = String(config.indicatifDefaut);
  return {
    telephone: telephoneInternational(r['salon.telephone'], indicatif),
    whatsapp: telephoneInternational(r['salon.whatsapp'], indicatif),
    adresse: r['salon.adresse'] || '',
    coordonnees: r['salon.coordenadas'] || '',
  };
}

function bouton({ href, nomIcone, texte, principal = false, externe = false }) {
  return '<a class="bouton ' + (principal ? 'bouton--principal' : 'bouton--contour') + '" href="' + e(href) + '"'
    + (externe ? ' target="_blank" rel="noopener noreferrer"' : '') + '>' + icone(nomIcone) + e(texte) + '</a>';
}

/** Prendre rendez-vous, prendre son tour : ce que le salon propose, et rien d'autre. */
function boutonsReserver(r, tr) {
  return (r['rdv.actifs'] ? bouton({ href: '/rendez-vous', nomIcone: 'calendrier', texte: tr('vt.nav.reserver'), principal: true }) : '')
    + (r['accueil.file'] ? bouton({ href: '/join', nomIcone: 'file', texte: tr('visite.tour'), principal: !r['rdv.actifs'] }) : '');
}

function blocPartager({ tr, lien, titre, texte }) {
  return '<section class="lien">'
    + '<p class="lien__titre">' + e(titre) + '</p>'
    + '<p class="lien__texte">' + e(texte) + '</p>'
    + '<p class="lien__adresse" data-lien>' + e(lien) + '</p>'
    + '<div class="lien__actions">'
    + '<button class="bouton bouton--contour" type="button" data-copier data-valeur="' + e(lien) + '">' + icone('copier') + e(tr('ticket.copier')) + '</button>'
    + '<button class="bouton bouton--contour" type="button" data-partager hidden>' + icone('partager') + e(tr('ticket.envoyer')) + '</button>'
    + '</div>'
    + '<p class="lien__retour" role="status" hidden data-copie>' + e(tr('ticket.copie')) + '</p>'
    + '</section>';
}

siteContactRoutes.get('/contact', async (ctx) => {
  const r = await lireTous();
  const tr = traduire(r['salon.idioma']);
  const c = coordonneesDe(r);
  const lien = adressePublique(r, ctx.base) + '/contact';
  const cible = c.coordonnees || c.adresse;
  const horaires = r['horaires.actifs']
    ? horairesDuJour({ tr, plages: plagesDuJour(r, jourSemaine(jourLocal())), actifs: true })
    : null;

  const actions = [
    c.telephone ? bouton({ href: 'tel:+' + c.telephone, nomIcone: 'telephone', texte: tr('contact.appelerAction') }) : '',
    c.whatsapp ? bouton({ href: 'https://wa.me/' + c.whatsapp, nomIcone: 'bulle', texte: 'WhatsApp', externe: true }) : '',
    cible ? bouton({ href: 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(cible), nomIcone: 'itineraire', texte: tr('lieu.itineraire'), externe: true }) : '',
    r['salon.instagram'] ? bouton({ href: r['salon.instagram'], nomIcone: 'instagram', texte: tr('mx.fiche.instagram'), externe: true }) : '',
  ].join('');

  const corps = entete({ retour: { href: '/', texte: tr('commun.accueil') } })
    + '<main class="page page--etroite" id="principal">'
    + '<section class="carte carte--centree visite">'
    + marque({ taille: 'grand', lien: false })
    + '<h1 class="visuellement-cache">' + e(r['salon.nom']) + '</h1>'
    + '<p class="surtitre">' + e(tr('mx.une.metier')) + '</p>'
    + filet()
    + (r['salon.accroche'] ? '<p class="visite__accroche">' + e(r['salon.accroche']) + '</p>' : '')
    + '<div class="visite__infos">'
    + (c.telephone ? '<p>' + e(formatTelephone(c.telephone, String(config.indicatifDefaut))) + '</p>' : '')
    + (c.adresse ? '<p>' + e(c.adresse) + '</p>' : '')
    + (horaires ? '<p>' + e(tr('visite.aujourdhui', { horaires })) + '</p>' : '')
    + '</div>'
    + '<div class="visite__actions">'
    + boutonsReserver(r, tr)
    + bouton({ href: '/contact.vcf', nomIcone: 'personne', texte: tr('visite.enregistrer') })
    + actions
    + '</div>'
    + '<div class="visite__qr">' + versSvg(encoder(lien, { niveau: 'M' }), { titre: tr('visite.qr') }) + '</div>'
    + '<p class="texte-doux">' + e(tr('visite.qr')) + '</p>'
    + '</section>'
    + blocPartager({ tr, lien, titre: tr('visite.partager'), texte: tr('visite.ecranAccueil') })
    + '</main>';

  ctx.html(200, page({
    titre: tr('visite.titre', { nom: r['salon.nom'] }),
    description: tr('visite.description', { nom: r['salon.nom'] }),
    corps,
    base: ctx.base,
    chemin: '/contact',
    langue: tr.langue,
    manifeste: false,
    scripts: ['/js/rdv-suivi.js'],
  }));
}, { public: true });

siteContactRoutes.get('/contact.vcf', async (ctx) => {
  const r = await lireTous();
  const tr = traduire(r['salon.idioma']);
  const contenu = vcard({
    nom: r['salon.nom'], metier: tr('mx.une.metier'), ...coordonneesDe(r), site: adressePublique(r, ctx.base),
  });
  ctx.file(Buffer.from(contenu, 'utf8'), {
    filename: 'contact.vcf', mimeType: 'text/vcard; charset=utf-8', download: true, cache: 'no-cache',
  });
}, { public: true });

siteContactRoutes.get('/fidelite/:jeton', async (ctx) => {
  const r = await lireTous();
  const tr = traduire(r['salon.idioma']);
  const jeton = String(ctx.params.jeton || '');

  const refuser = (statut, titre, message) => ctx.html(statut, pageErreur({ base: ctx.base, statut, titre, message }));
  const tropDeDemandes = (limite) => {
    ctx.res.setHeader('Retry-After', String(limite.retryAfterSeconds));
    refuser(429, tr('erreur.tropDeDemandes'), tr('erreur.tropDeDemandesTexte'));
  };

  // Meme protection que le lien d'un ticket : echecs par adresse, volume par jeton.
  const bloque = suiviBloque(ctx.ipDebit);
  if (!bloque.allowed) return tropDeDemandes(bloque);
  const prog = await programme(r);
  if (!prog) return refuser(404, tr('fidelite.titre'), tr('fidelite.eteint'));
  const carte = await carteParJeton(jeton, prog.objectif);
  if (!carte) {
    noterEchecSuivi(ctx.ipDebit);
    return refuser(404, tr('erreur.lienInvalide'), tr('fidelite.lienInconnu'));
  }
  const limite = consommerJeton('fidelite:' + jeton, PROFILES.suivi);
  if (!limite.allowed) return tropDeDemandes(limite);

  const lien = adressePublique(r, ctx.base) + '/fidelite/' + jeton;
  const corps = entete({ retour: { href: '/', texte: tr('commun.accueil') } })
    + '<main class="page page--etroite" id="principal">'
    + '<h1 class="visuellement-cache">' + e(tr('fidelite.titre')) + '</h1>'
    + '<div class="visite__marque">' + marque({ taille: 'grand', lien: false }) + '</div>'
    + carteFidelite({ tr, carte: { ...carte, cadeau: prog.cadeau } })
    + '<div class="visite__actions">' + boutonsReserver(r, tr)
    + bouton({ href: '/contact', nomIcone: 'telephone', texte: tr('contact.titre') }) + '</div>'
    + blocPartager({ tr, lien, titre: tr('fidelite.garder'), texte: tr('visite.ecranAccueil') })
    + '</main>';

  ctx.html(200, page({
    titre: tr('fidelite.titre') + ' — ' + r['salon.nom'],
    description: tr('mx.fidelite.titre'),
    corps,
    base: ctx.base,
    chemin: '/fidelite/' + jeton,
    langue: tr.langue,
    // L'adresse EST la carte : elle n'entre dans aucun index.
    robots: 'noindex, nofollow, noarchive',
    manifeste: false,
    scripts: ['/js/rdv-suivi.js'],
  }));
}, { public: true });
