/**
 * Effacer l'historique : le declencheur qui protege les journees closes
 * annulait EN SILENCE toute suppression de ticket, et le bouton echouait.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { IGNORE, demarrer } from './banc.js';

test('effacer l historique', { skip: IGNORE }, async (t) => {
  const banc = await demarrer();
  t.after(() => banc.arreter());
  const gerant = await banc.connecter('GERANT');
  const { purgerHistorique } = await banc.importer('server/domain/purge.js');
  const compter = async () => (await banc.db.one('SELECT (SELECT COUNT(*) FROM tickets)::int AS t, (SELECT COUNT(*) FROM journees)::int AS j'));

  await banc.prendreTour('Ana', 'Ruiz', '612700011');
  const ticket = banc.auFauteuil((await gerant.post('/api/file/suivant', {})).body.file);
  await assert.rejects(purgerHistorique(), { code: 'CONFLIT' });
  assert.equal((await gerant.post('/api/file/' + ticket.id + '/servi')).status, 200);
  await banc.db.execute('UPDATE journees SET ouverte = FALSE');

  await t.test('hors purge, une journee close reste intouchable', async () => {
    await assert.rejects(banc.db.execute('DELETE FROM tickets'), { code: 'HR001' });
    await assert.rejects(banc.db.execute("UPDATE tickets SET prenom = 'X'"), { code: 'HR001' });
    assert.equal((await compter()).t, 1);
  });

  await t.test('la purge efface les tours, journee close comprise', async () => {
    const bilan = await purgerHistorique();
    assert.equal(bilan.tickets, 1);
    assert.deepEqual(await compter(), { t: 0, j: 0 });
  });
});
