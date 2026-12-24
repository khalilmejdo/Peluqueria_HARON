/**
 * La fiche de contact (vCard 3.0, RFC 2426) : un appui sur le telephone et le
 * salon entre dans le repertoire. La 3.0, et pas la 4.0 : c'est celle que
 * l'iPhone ET Android savent importer.
 */

/** Virgule, point-virgule, barre inverse et retour a la ligne ont un sens : on les neutralise. */
const echapper = (s) => String(s ?? '').replace(/([,;\\])/g, '\\$1').replace(/\r\n|\r|\n/g, '\\n');

/** Une ligne fait 75 OCTETS au plus ; la suite commence par une espace. Jamais au milieu d'un caractere. */
function plier(ligne) {
  const morceaux = [];
  let courant = '';
  let taille = 0;
  for (const c of ligne) {
    const n = Buffer.byteLength(c);
    if (taille + n > 74) {
      morceaux.push(courant);
      courant = '';
      taille = 0;
    }
    courant += c;
    taille += n;
  }
  morceaux.push(courant);
  return morceaux.join('\r\n ');
}

/**
 * @param {{ nom:string, metier?:string, telephone?:string|null, whatsapp?:string|null,
 *           adresse?:string, coordonnees?:string, site?:string }} o
 *   telephone / whatsapp : forme internationale, chiffres seuls
 */
export function vcard({ nom, metier = '', telephone = null, whatsapp = null, adresse = '', coordonnees = '', site = '' }) {
  const lignes = ['BEGIN:VCARD', 'VERSION:3.0', 'N:' + echapper(nom) + ';;;;', 'FN:' + echapper(nom), 'ORG:' + echapper(nom)];
  if (metier) lignes.push('TITLE:' + echapper(metier));
  if (telephone) lignes.push('TEL;TYPE=WORK,VOICE:+' + telephone);
  if (whatsapp && whatsapp !== telephone) lignes.push('TEL;TYPE=CELL:+' + whatsapp);
  if (adresse) lignes.push('ADR;TYPE=WORK:;;' + echapper(adresse) + ';;;;');
  if (coordonnees) lignes.push('GEO:' + coordonnees.replace(',', ';'));
  if (site) lignes.push('URL:' + site);
  lignes.push('END:VCARD', '');
  return lignes.map(plier).join('\r\n');
}
