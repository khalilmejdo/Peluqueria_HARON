/**
 * La carte de visite, la carte de fidelite permanente, et le nettoyage des
 * donnees de demonstration.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { IGNORE, demarrer } from './banc.js';

test('cartes mobiles et nettoyage de la demonstration', { skip: IGNORE }, async (t) => {
  const banc = await demarrer();
  t.after(() => banc.arreter());
  const gerant = await banc.connecter('GERANT');
  const page = async (chemin) => { const r = await banc.client().get(chemin); return { ...r, texte: String(r.body) }; };
  const regler = async (valeurs) => {
    const r = await gerant.put('/api/reglages', { valeurs });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };

  await t.test('la carte de visite ne montre que ce qui est renseigne', async () => {
    const vide = await page('/contact');
    assert.equal(vide.status, 200);
    assert.doesNotMatch(vide.texte, /tel:|wa\.me|maps\/dir|rel="manifest"/);
    await regler({
      'salon.telephone': '612 345 678', 'salon.whatsapp': '+212 612345678',
      'salon.adresse': 'C. <b>Mayor</b>, 3', 'salon.coordenadas': '37.7,-1.1',
    });
    const pleine = await page('/contact');
    assert.match(pleine.texte, /href="tel:\+34612345678"/);
    assert.match(pleine.texte, /href="https:\/\/wa\.me\/212612345678"/);
    assert.match(pleine.texte, /destination=37\.7%2C-1\.1/);
    assert.ok(pleine.texte.includes('C. &lt;b&gt;Mayor&lt;/b&gt;, 3'));
    assert.match(pleine.texte, /visite__qr"><svg/);
    const vcf = await page('/contact.vcf');
    assert.match(vcf.headers.get('content-type'), /text\/vcard/);
    assert.match(vcf.texte, /TEL;TYPE=WORK,VOICE:\+34612345678/);
  });

  let lien;
  await t.test('la carte de fidelite a un lien permanent, apres la premiere seance', async () => {
    await regler({ 'fidelite.active': true, 'fidelite.seances': 3 });
    const visite = async (telephone) => {
      const tour = await banc.prendreTour('Salma', 'Alaoui', telephone);
      const avant = await page('/ticket/' + tour.jeton);
      const ticket = banc.auFauteuil((await gerant.post('/api/file/suivant', {})).body.file);
      assert.equal((await gerant.post('/api/file/' + ticket.id + '/servi')).status, 200);
      return { avant: avant.texte, apres: (await page('/ticket/' + tour.jeton)).texte };
    };
    const lienDe = (html) => /href="(\/fidelite\/[^"]+)"/.exec(html)?.[1];
    const un = await visite('612700001');
    assert.equal(lienDe(un.avant), undefined, 'pas de carte avant la premiere seance');
    lien = lienDe(un.apres);
    assert.ok(lien);
    const deux = await visite('612700001');
    assert.equal(lienDe(deux.apres), lien, 'le meme client garde le meme lien');
    assert.notEqual(lienDe((await visite('612700002')).apres), lien);

    const carte = await page(lien);
    assert.equal(carte.status, 200);
    assert.equal(carte.texte.split('tampon--acquis').length - 1, 2, 'la carte est a jour');
    assert.match(carte.texte, /noindex/);
    assert.doesNotMatch(carte.texte, /Salma|Alaoui|612700001|rel="manifest"/, 'ni nom, ni numero');
    assert.equal((await page('/fidelite/' + 'a'.repeat(43))).status, 404);
    const [{ jeton_hash: garde }] = await banc.db.all('SELECT jeton_hash FROM fidelite WHERE seances = 2');
    assert.ok(!lien.includes(garde), 'la base ne garde que le condensat');
    await regler({ 'fidelite.active': false });
    assert.equal((await page(lien)).status, 404);
  });

  const { nettoyer, telephoneFictif, lireOptions } = await banc.importer('scripts/nettoyer-demo.js');
  const lire = async () => (await banc.importer('server/core/reglages.js')).lireTous({ frais: true });

  await t.test('un vrai numero n est jamais pris pour un faux', () => {
    assert.ok(telephoneFictif('0600000000') && telephoneFictif('+34 600 000 000'));
    assert.ok(!telephoneFictif('+34 612 03 45 11') && !telephoneFictif('') && !telephoneFictif('612 000 001'));
    assert.throws(() => lireOptions(['--cliens']), /inconnue/);
    assert.deepEqual(lireOptions(['--adresse=C. X, 3 = bajo', '--photos']), { adresse: 'C. X, 3 = bajo', photos: true });
  });

  await t.test('l apercu ne change rien ; l application corrige tout', async () => {
    await regler({
      'salon.telephone': '0600000000', 'salon.whatsapp': '+34 612 345 678',
      'salon.adresse': 'Stade d\'Honneur d\'Oujda', 'salon.coordenadas': '34.6,-1.9',
    });
    await banc.db.execute('UPDATE tarifas SET duracion_min = 15');
    await banc.db.execute("UPDATE tarifas SET nombre = 'Corte VIP', nombre_lower = 'corte vip' WHERE ordre = 0");
    const options = { langue: 'fr', durees: true, photos: true, clients: true };
    const compter = async () => (await banc.db.one('SELECT (SELECT COUNT(*) FROM tickets)::int AS t, (SELECT COUNT(*) FROM fidelite)::int AS f, (SELECT COUNT(*) FROM tarifas WHERE duracion_min <> 15)::int AS d'));
    const avant = await compter();
    assert.ok(avant.t > 0 && avant.f > 0);
    const dit = [];
    await nettoyer(options, (l) => dit.push(l));
    assert.ok(dit.some((l) => l.includes('salon.telephone')) && dit.some((l) => l.includes('tickets')));
    assert.deepEqual(await compter(), avant);
    assert.equal((await lire())['salon.telephone'], '0600000000');

    await nettoyer({ ...options, appliquer: true }, () => {});
    const r = await lire();
    assert.deepEqual(['telephone', 'adresse', 'coordenadas', 'idioma'].map((c) => r['salon.' + c]), ['', '', '', 'fr']);
    assert.equal(r['salon.whatsapp'], '+34 612 345 678', 'un vrai numero reste');
    const apres = await compter();
    assert.deepEqual([apres.t, apres.f], [0, 0]);
    const durees = Object.fromEntries((await banc.db.all('SELECT nombre, duracion_min FROM tarifas')).map((l) => [l.nombre, l.duracion_min]));
    assert.equal(durees['Corte VIP'], 15, 'une ligne du gerant ne bouge pas');
    assert.equal(durees['Kératine'], 30);
    // Le salon marche encore apres.
    await banc.reinitialiserDebit();
    assert.ok((await banc.prendreTour('Ana', 'Ruiz', '612700009')).numero);
  });

  await t.test('un client dans la file : rien n est efface', async () => {
    await assert.rejects(nettoyer({ telephone: '612 999 999', clients: true, appliquer: true }, () => {}), /encore dans la file/);
    assert.equal((await lire())['salon.telephone'], '', 'tout ou rien');
  });
});
