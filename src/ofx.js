// Lecture des fichiers OFX/QFX (versions 1.x SGML et 2.x XML), sans dépendance.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Décode les octets du fichier selon l'encodage annoncé dans l'en-tête. */
export function decodeBuffer(buf) {
  const head = buf.subarray(0, 600).toString('latin1');
  const charset = /CHARSET:\s*(\S+)/i.exec(head)?.[1] ?? '';
  const xmlEnc = /encoding="([^"]+)"/i.exec(head)?.[1] ?? '';
  const declared = (xmlEnc || charset).toLowerCase();
  let encoding = 'utf-8';
  if (/^(1252|windows-1252|cp1252)$/.test(declared)) encoding = 'windows-1252';
  else if (/^(iso-8859-1|latin-?1|8859-1)$/.test(declared)) encoding = 'latin1';
  else if (/utf-?8/.test(declared)) encoding = 'utf-8';
  else if (declared === 'none' || declared === '') {
    // Pas d'indication : on tente l'UTF-8 strict, sinon Windows-1252.
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      encoding = 'windows-1252';
    }
  }
  return new TextDecoder(encoding).decode(buf);
}

/** Valeur d'une balise feuille (fonctionne avec ou sans balise fermante). */
function leaf(block, tag) {
  const m = new RegExp(`<${tag}>([^<\\r\\n]*)`, 'i').exec(block);
  return m ? decodeEntities(m[1].trim()) : '';
}

/** Contenu d'un agrégat <TAG>…</TAG>, ou toutes ses occurrences. */
function aggregates(text, tag) {
  return [...text.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'gi'))].map((m) => m[1]);
}

/** 20261201120000.000[-5:EST] → 2026-12-01 */
export function ofxDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(s || '');
  if (!m) throw new Error(`Date OFX invalide : « ${s} »`);
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** « -1 234,56 » ou « -1234.56 » → -123456 (cents, entier, sans erreur d'arrondi). */
export function toCents(s) {
  let v = String(s ?? '').replace(/[\s $]/g, '');
  if (/,\d{1,2}$/.test(v)) v = v.replace(/\./g, '').replace(',', '.');
  else v = v.replace(/,/g, '');
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(v);
  if (!m || (m[2] === '' && !m[3])) throw new Error(`Montant OFX invalide : « ${s} »`);
  const cents = Number(m[2] || '0') * 100 + Number(((m[3] || '') + '00').slice(0, 2));
  return m[1] === '-' ? -cents : cents;
}

function stableId(parts) {
  // FNV-1a 32 bits : identifiant de repli quand la banque ne fournit pas de FITID.
  let h = 0x811c9dc5;
  for (const ch of parts.join('|')) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * Analyse un fichier OFX et retourne un relevé par compte :
 * { accountId, kind, currency, balance: {cents, date} | null, transactions: [...] }
 */
export function parseOfx(text) {
  const start = text.search(/<OFX>/i);
  if (start < 0) throw new Error("Ce fichier ne contient pas de balise <OFX> : ce n'est pas un fichier OFX/QFX.");
  const body = text.slice(start);

  const statements = [
    ...aggregates(body, 'STMTRS').map((s) => ({ s, kind: 'banque', from: 'BANKACCTFROM' })),
    ...aggregates(body, 'CCSTMTRS').map((s) => ({ s, kind: 'carte', from: 'CCACCTFROM' })),
  ];
  if (statements.length === 0) {
    if (/<INVSTMTRS>/i.test(body)) {
      throw new Error('Relevé de placements (INVSTMTRS) : non pris en charge, mets ce solde à jour à la main dans Actual.');
    }
    throw new Error('Aucun relevé bancaire ou de carte trouvé dans le fichier.');
  }

  return statements.map(({ s, kind, from }) => {
    const acct = aggregates(s, from)[0] ?? '';
    const accountId = leaf(acct, 'ACCTID');
    const bankId = leaf(acct, 'BANKID');
    const branchId = leaf(acct, 'BRANCHID');
    const ledger = aggregates(s, 'LEDGERBAL')[0];
    const balance = ledger
      ? { cents: toCents(leaf(ledger, 'BALAMT')), date: ofxDate(leaf(ledger, 'DTASOF')) }
      : null;

    const seen = new Map();
    const transactions = aggregates(s, 'STMTTRN').map((t) => {
      const date = ofxDate(leaf(t, 'DTPOSTED'));
      const amount = toCents(leaf(t, 'TRNAMT'));
      const name = leaf(t, 'NAME') || leaf(aggregates(t, 'PAYEE')[0] ?? '', 'NAME');
      const memo = leaf(t, 'MEMO');
      let fitid = leaf(t, 'FITID') || `h${stableId([date, amount, name, memo])}`;
      // Certaines banques réutilisent un FITID dans un même fichier : on le rend unique.
      const n = seen.get(fitid) ?? 0;
      seen.set(fitid, n + 1);
      if (n > 0) fitid = `${fitid}#${n}`;
      return {
        date,
        amount,
        payee_name: (name || memo || leaf(t, 'TRNTYPE') || 'Sans description').replace(/\s+/g, ' '),
        notes: memo && memo !== name ? memo.replace(/\s+/g, ' ') : undefined,
        imported_id: `${accountId}:${fitid}`,
        cleared: true,
      };
    });

    return {
      accountId,
      bankId,
      branchId,
      kind,
      currency: leaf(s, 'CURDEF') || 'CAD',
      balance,
      transactions,
    };
  });
}
