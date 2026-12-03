import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { demarrer, IGNORE, MOT_DE_PASSE } from './banc.js';

test('le superadmin prévisualise, publie, restaure et utilise un code une seule fois', { skip: IGNORE }, async (t) => {
  const b = await demarrer();
  t.after(() => b.arreter());
  const admin = await b.connecter('SUPERADMIN');
  const gerant = await b.connecter('GERANT');
  const avant = (await admin.get('/api/marque')).body.valeurs['marque.palette'];
  assert.equal((await gerant.get('/api/marque/apercu')).status, 403);
  const css = await admin.get('/api/marque/apercu.css?marque.palette=EMERAUDE');
  assert.equal(css.status, 200);
  assert.match(css.body, /--fond: #0a1612/);
  const preview = await admin.get('/api/marque/apercu?marque.accueil=IMAGES&salon.nom=%3Cscript%3E');
  assert.equal(preview.status, 200);
  assert.match(preview.body, /une--images/);
  assert.doesNotMatch(preview.body, /<script>/);
  assert.match(preview.headers.get('content-security-policy'), /frame-ancestors 'self'/);

  const publier = await admin.put('/api/reglages', { valeurs: { 'marque.palette': 'EMERAUDE' } });
  assert.equal(publier.status, 200);
  const marque = (await admin.get('/api/marque')).body;
  assert.equal(marque.valeurs['marque.palette'], 'EMERAUDE');
  assert.equal(marque.historique[0].par, 'superadmin');
  const retour = await admin.post('/api/marque/restaurer-style', { id: marque.historique[0].id });
  assert.equal(retour.status, 200);
  assert.equal((await admin.get('/api/marque')).body.valeurs['marque.palette'], avant);
  assert.equal((await admin.post('/api/marque/restaurer-style', { id: marque.historique[0].id })).status, 400);

  const { encrypt, hashToken } = await b.importer('server/core/crypto.js');
  const { codeTotp } = await b.importer('server/core/totp.js');
  assert.equal(codeTotp(Buffer.from('12345678901234567890'), 1), '287082');
  const secret = randomBytes(20);
  const secours = randomBytes(12).toString('hex');
  await b.db.execute('UPDATE utilisateurs SET totp_secret = $1, totp_secours = $2 WHERE identifiant_lower = $3',
    [encrypt(secret.toString('base64')), [hashToken(secours)], 'superadmin']);
  const connecter = (code) => b.client().post('/api/auth/login', {
    identifiant: 'superadmin', motDePasse: MOT_DE_PASSE, code,
  });
  const challenge = await connecter();
  assert.equal(challenge.status, 422);
  assert.equal(challenge.body.error.code, 'CODE_2FA_REQUIS');
  assert.equal(challenge.headers.get('set-cookie'), null);
  const code = codeTotp(secret, Math.floor(Date.now() / 30000));
  const concurrents = await Promise.all([connecter(code), connecter(code)]);
  assert.deepEqual(concurrents.map((r) => r.status).sort(), [200, 422]);
  assert.equal((await connecter(secours)).status, 200);
  assert.equal((await connecter(secours)).status, 422);
});
