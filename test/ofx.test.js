import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeBuffer, parseOfx, toCents, ofxDate } from '../src/ofx.js';

const load = (f) => parseOfx(decodeBuffer(readFileSync(new URL(`./fixtures/${f}`, import.meta.url))));

test('montants', () => {
  assert.equal(toCents('-84.27'), -8427);
  assert.equal(toCents('2150'), 215000);
  assert.equal(toCents('-45,99'), -4599);
  assert.equal(toCents('1 234,5'), 123450);
  assert.equal(toCents('.5'), 50);
  assert.equal(toCents('0.1'), 10);
  assert.throws(() => toCents('abc'));
});

test('dates', () => {
  assert.equal(ofxDate('20261103120000[-5:EST]'), '2026-11-03');
  assert.throws(() => ofxDate(''));
});

test('OFX 1.x SGML en Windows-1252 (style Desjardins)', () => {
  const [st] = load('desjardins.ofx');
  assert.equal(st.accountId, '815-30001-1234567');
  assert.equal(st.kind, 'banque');
  assert.deepEqual(st.balance, { cents: 178073, date: '2026-11-30' });
  assert.equal(st.transactions.length, 4);
  assert.equal(st.transactions[0].payee_name, 'IGA EXTRA #8123 SAINT-JÉRÔME');
  assert.equal(st.transactions[0].notes, 'Achat direct');
  assert.equal(st.transactions[1].payee_name, 'PAIE EMPLOYEUR & CIE');
  assert.equal(st.transactions[2].payee_name, 'HYDRO-QUÉBEC');
  // FITID répété : rendu unique
  assert.notEqual(st.transactions[2].imported_id, st.transactions[3].imported_id);
});

test('OFX 2.x XML carte de crédit (style BNC)', () => {
  const [st] = load('bnc-carte.qfx');
  assert.equal(st.kind, 'carte');
  assert.equal(st.accountId, '5258XXXXXXXX9876');
  assert.equal(st.transactions[0].amount, -4599);
  assert.equal(st.transactions[1].payee_name, 'MÉTRO PLUS ROSEMONT');
  assert.equal(st.balance.cents, -35807);
});

test('fichier invalide', () => {
  assert.throws(() => parseOfx('bonjour'), /OFX/);
  assert.throws(() => parseOfx('<OFX><INVSTMTRS></INVSTMTRS></OFX>'), /placements/);
});
