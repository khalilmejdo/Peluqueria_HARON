import { createHmac } from 'node:crypto';
import { timingSafeEqual } from './crypto.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(secret) {
  const bits = Array.from(secret, (octet) => octet.toString(2).padStart(8, '0')).join('');
  return (bits.match(/.{1,5}/g) || []).map((groupe) => ALPHABET[parseInt(groupe.padEnd(5, '0'), 2)]).join('');
}

export function codeTotp(secret, compteur) {
  const octets = Buffer.alloc(8);
  octets.writeBigUInt64BE(BigInt(compteur));
  const hmac = createHmac('sha1', secret).update(octets).digest();
  const valeur = hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff;
  return String(valeur % 1000000).padStart(6, '0');
}

export function pasTotp(secret, code, dernier = -1, maintenant = Date.now()) {
  if (secret.length !== 20 || !/^\d{6}$/.test(code)) return null;
  const courant = Math.floor(maintenant / 30000);
  for (const pas of [courant, courant - 1, courant + 1]) {
    if (pas >= 0 && pas > dernier && timingSafeEqual(codeTotp(secret, pas), code)) return pas;
  }
  return null;
}
