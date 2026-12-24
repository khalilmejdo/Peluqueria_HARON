#!/usr/bin/env node
/**
 * RETIRER LES DONNEES DE DEMONSTRATION d'un salon qui passe en service.
 *
 *   node scripts/nettoyer-demo.js [options]              MONTRE, ne touche a rien
 *   node scripts/nettoyer-demo.js [options] --appliquer  le fait
 *
 * Toujours : un telephone ou un WhatsApp fictif (0600000000) et l'adresse de
 * demonstration sont vides — la vitrine cache alors le bloc.
 *
 * Options :
 *   --telephone=…  --whatsapp=…  --adresse="…"  --coordonnees=lat,lon   les vraies
 *   --langue=es|fr    la langue du salon
 *   --durees          remet les durees conseillees sur les prestations d'origine
 *                     restees a 15 min (une duree choisie a la main ne bouge pas)
 *   --photos          MASQUE les photos de la galerie et retire la couverture ;
 *                     elles restent dans l'onglet Galerie, a supprimer ou reafficher
 *   --clients         EFFACE tours, rendez-vous (A VENIR COMPRIS), avis et cartes
 *                     de fidelite. Irreversible : ./scripts/sauvegarde.sh d'abord.
 *
 * Reglages, durees, photos et clients passent dans UNE transaction : tout, ou rien.
 */
import { pathToFileURL } from 'node:url';
import { assertConfig } from '../server/core/config.js';
import { transaction, execute, closePool } from '../server/db/index.js';
import { enregistrer, invaliderCache, lireTous } from '../server/core/reglages.js';
import { relibellerDefauts } from '../server/domain/relibeller.js';
import { CATALOGUES } from '../server/domain/catalogues.js';
import { autoriserEffacement } from '../server/domain/purge.js';
import { STATUTS_ACTIFS } from '../server/domain/journee.js';
import { TEXTES } from '../server/core/textes.js';
import { normalize } from '../server/core/text.js';
import { jourLocal } from '../server/core/temps.js';

const ADRESSES_DEMO = ["stade d'honneur d'oujda"];
const DUREE_NON_REGLEE = 15;
/** Les enfants avant les parents. */
const TABLES_CLIENTS = ['ticket_evenements', 'ticket_tarifas', 'envois_whatsapp', 'rendez_vous_tarifas', 'rendez_vous', 'tickets', 'journees', 'avis', 'fidelite'];

/** « 0600000000 », « +34 600 000 000 » : six zeros de suite ou plus en fin de numero. */
export const telephoneFictif = (v) => /0{6,}$/.test(String(v || '').replace(/[^0-9]/g, ''));
export const adresseDemo = (v) => ADRESSES_DEMO.includes(String(v || '').replace(/[’`]/g, "'").trim().toLowerCase());

/** Les reglages a changer. Pur. */
export function reglagesACorriger(actuels, options) {
  const valeurs = {};
  const poser = (cle, valeur) => { if (valeur !== undefined && valeur !== actuels[cle]) valeurs[cle] = valeur; };
  poser('salon.telephone', options.telephone ?? (telephoneFictif(actuels['salon.telephone']) ? '' : undefined));
  poser('salon.whatsapp', options.whatsapp ?? (telephoneFictif(actuels['salon.whatsapp']) ? '' : undefined));
  poser('salon.adresse', options.adresse ?? (adresseDemo(actuels['salon.adresse']) ? '' : undefined));
  // Une nouvelle adresse avec l'ancien point sur la carte enverrait les clients ailleurs.
  poser('salon.coordenadas', options.coordonnees ?? (Object.hasOwn(valeurs, 'salon.adresse') ? '' : undefined));
  poser('salon.idioma', options.langue);
  return valeurs;
}

/** nom normalise (toutes langues) -> duree conseillee, pour l'activite du salon. */
export function dureesConseillees(activite) {
  const durees = new Map();
  for (const ligne of CATALOGUES[activite] || []) {
    for (const nom of Object.values(TEXTES[ligne[0]] || {})) durees.set(normalize(nom), ligne[4]);
  }
  return durees;
}

export async function nettoyer(options = {}, dire = console.log) {
  const actuels = await lireTous({ frais: true });
  const valeurs = reglagesACorriger(actuels, options);
  await transaction(async (tx) => {
    for (const [cle, v] of Object.entries(valeurs)) dire('  ' + cle + ' : « ' + actuels[cle] + ' » -> « ' + v + ' »');
    if (options.appliquer && Object.keys(valeurs).length) await enregistrer(valeurs, { tx });

    if (options.durees) {
      const conseil = dureesConseillees(actuels['marque.activite']);
      for (const l of await tx.all('SELECT id, nombre, nombre_lower, duracion_min FROM tarifas WHERE duracion_min = $1 ORDER BY ordre', [DUREE_NON_REGLEE])) {
        const duree = conseil.get(normalize(l.nombre));
        if (!duree || duree === l.duracion_min) continue;
        dire('  duree « ' + l.nombre + ' » : ' + l.duracion_min + ' -> ' + duree + ' min');
        if (options.appliquer) await tx.execute('UPDATE tarifas SET duracion_min = $2 WHERE id = $1', [l.id, duree]);
      }
    }
    if (options.photos) {
      const { n } = await tx.one("SELECT COUNT(*)::int AS n FROM photos WHERE usage = 'GALERIE' AND (visible OR couverture)");
      dire('  photos a masquer : ' + n);
      if (options.appliquer) await tx.execute("UPDATE photos SET visible = FALSE, couverture = FALSE WHERE usage = 'GALERIE'");
    }

    if (options.clients) {
      if (options.appliquer) await tx.execute('LOCK TABLE tickets, rendez_vous IN SHARE ROW EXCLUSIVE MODE');
      const { n: actifs } = await tx.one('SELECT COUNT(*)::int AS n FROM tickets WHERE statut = ANY($1)', [STATUTS_ACTIFS]);
      if (actifs && options.appliquer) throw new Error(actifs + ' client(s) encore dans la file : rien n a ete efface.');
      for (const r of await tx.all("SELECT jour, prenom FROM rendez_vous WHERE jour >= $1 AND statut = 'CONFIRME' ORDER BY debut", [jourLocal()])) {
        dire('  RENDEZ-VOUS A VENIR qui serait efface : ' + r.jour + ' ' + r.prenom);
      }
      if (options.appliquer) await autoriserEffacement(tx);
      for (const table of TABLES_CLIENTS) {
        const { n } = await tx.one('SELECT COUNT(*)::int AS n FROM ' + table);
        if (n) dire('  ' + table + ' : ' + n + ' ligne(s) a effacer');
        if (options.appliquer) await tx.execute('DELETE FROM ' + table);
      }
    }
  });
  // APRES le commit, comme l'ecran des reglages : le relibelle tolere des noms
  // deja pris, ce qui condamnerait une transaction ouverte. Rejouable sans effet.
  if (options.appliquer && valeurs['salon.idioma']) await relibellerDefauts(valeurs['salon.idioma'], { execute });
  invaliderCache();
}

export function lireOptions(args) {
  const valeurs = ['telephone', 'whatsapp', 'adresse', 'coordonnees', 'langue'];
  const drapeaux = ['durees', 'photos', 'clients', 'appliquer'];
  const options = {};
  for (const arg of args) {
    const [, nom, , valeur] = /^--([a-z]+)(=([\s\S]*))?$/.exec(arg) || [];
    if (valeurs.includes(nom) && valeur !== undefined) options[nom] = valeur;
    else if (drapeaux.includes(nom) && valeur === undefined) options[nom] = true;
    else throw new Error('Option inconnue : ' + arg);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = lireOptions(process.argv.slice(2));
    assertConfig();
    console.log(options.appliquer ? '\n  NETTOYAGE' : '\n  APERCU — rien n est modifie');
    await nettoyer(options);
    console.log(options.appliquer ? '\n  Fait. La vitrine suit en quelques secondes.\n' : '\n  Pour le faire : la meme commande avec --appliquer\n');
  } catch (err) {
    console.error('\n  ' + err.message + (err.fields ? ' ' + JSON.stringify(err.fields) : '') + '\n');
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
