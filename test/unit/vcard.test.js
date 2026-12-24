import test from 'node:test';
import assert from 'node:assert/strict';
import { vcard } from '../../server/core/vcard.js';

test('la fiche de contact echappe, plie et ne repete pas un numero', () => {
  const v = vcard({
    nom: 'Salon; Élise, fils', telephone: '34612345678', whatsapp: '34612345678',
    adresse: 'C. Mayor, 3\nBajo ' + 'é'.repeat(60), coordonnees: '37.7,-1.1', site: 'https://salon.example',
  });
  assert.ok(v.startsWith('BEGIN:VCARD\r\nVERSION:3.0\r\n') && v.endsWith('END:VCARD\r\n'));
  assert.ok(v.includes('FN:Salon\\; Élise\\, fils\r\n'));
  assert.equal(v.split('TEL;').length - 1, 1);
  assert.ok(v.includes('GEO:37.7;-1.1'));
  assert.ok(v.split('\r\n').every((l) => Buffer.byteLength(l) <= 75));
  assert.ok(v.replaceAll('\r\n ', '').includes('C. Mayor\\, 3\\nBajo ' + 'é'.repeat(60)));
});

test('rien de saisi, rien d ecrit', () => {
  const v = vcard({ nom: 'Salon' });
  assert.doesNotMatch(v, /TEL|ADR|GEO|URL|undefined|null/);
});
