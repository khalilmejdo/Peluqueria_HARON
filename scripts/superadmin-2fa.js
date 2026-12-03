import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { assertConfig } from '../server/core/config.js';
import { encrypt, hashToken } from '../server/core/crypto.js';
import { base32, pasTotp } from '../server/core/totp.js';
import { closePool, one, transaction } from '../server/db/index.js';

async function main() {
  assertConfig();
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('Un terminal interactif prive est requis.');
  const identifiant = process.argv[2]?.trim().toLowerCase();
  if (!identifiant) throw new Error('Usage : node scripts/superadmin-2fa.js IDENTIFIANT');
  const compte = await one("SELECT id FROM utilisateurs WHERE identifiant_lower = $1 AND role = 'SUPERADMIN' AND actif", [identifiant]);
  if (!compte) throw new Error('Compte superadmin actif introuvable.');

  const secret = randomBytes(20);
  console.log('Dans ton application d’authentification, ajoute une clé de configuration basée sur l’heure.');
  console.log('Clé de configuration : ' + base32(secret));
  const clavier = createInterface({ input: stdin, output: stdout });
  let code;
  try {
    code = (await clavier.question('Premier code à six chiffres : ')).trim();
  } finally {
    clavier.close();
  }
  const pas = pasTotp(secret, code);
  if (pas === null) throw new Error('Code invalide. Les réglages du compte sont inchangés.');
  const secours = Array.from({ length: 8 }, () => randomBytes(12).toString('hex'));
  await transaction(async (tx) => {
    const n = await tx.execute(
      "UPDATE utilisateurs SET totp_secret = $2, totp_dernier_pas = $3, totp_secours = $4 WHERE id = $1 AND role = 'SUPERADMIN' AND actif",
      [compte.id, encrypt(secret.toString('base64')), pas, secours.map(hashToken)],
    );
    if (!n) throw new Error('Le compte n’est plus disponible.');
    await tx.execute("UPDATE sessions SET revoked_at = now(), revoked_reason = 'Configuration 2FA' WHERE utilisateur_id = $1 AND revoked_at IS NULL", [compte.id]);
  });
  console.log('Codes de récupération à conserver hors ligne, utilisables une fois chacun :\n' + secours.join('\n'));
  console.log('Les sessions existantes ont été révoquées. Attends un nouveau code avant de te connecter.');
}

try {
  await main();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await closePool();
}
