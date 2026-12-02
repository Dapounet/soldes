// Importe automatiquement dans Actual Budget les fichiers OFX/QFX déposés dans un dossier.

import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as api from '@actual-app/api';
import { decodeBuffer, parseOfx } from './ofx.js';

const env = process.env;
const IMPORT_DIR = env.IMPORT_DIR || '/import';
const DATA_DIR = env.DATA_DIR || '/data';
const ACCOUNTS_FILE = env.ACCOUNTS_FILE || path.join(IMPORT_DIR, 'comptes.json');
const POLL_SECONDS = Number(env.POLL_SECONDS || 60);
const SETTLE_SECONDS = Number(env.SETTLE_SECONDS || 10);
const DONE_DIR = path.join(IMPORT_DIR, 'importes');
const ERROR_DIR = path.join(IMPORT_DIR, 'erreurs');
const JOURNAL = path.join(IMPORT_DIR, 'journal.txt');
const ONCE = process.argv.includes('--once');
const DRY_RUN = process.argv.includes('--dry-run') || env.DRY_RUN === '1';

// L'API d'Actual est très bavarde : on n'affiche ses messages qu'avec DEBUG=1.
if (env.DEBUG !== '1') {
  for (const k of ['log', 'info', 'debug', 'warn']) console[k] = () => {};
}

// Certificat auto-signé (ex. certificat par défaut de TrueNAS) : on peut choisir de l'accepter.
// Le trafic reste sur le réseau local, entre le service et Actual.
if (env.ACTUAL_ALLOW_SELF_SIGNED === '1') {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  process.removeAllListeners('warning');
}

const now = () => new Date().toLocaleString('fr-CA', { timeZone: env.TZ || 'America/Toronto' });

async function log(msg) {
  const line = `[${now()}] ${msg}`;
  process.stdout.write(line + '\n');
  try {
    await fs.appendFile(JOURNAL, line + '\n');
  } catch {
    /* le journal est un bonus : on ne bloque pas l'import */
  }
}

function money(cents) {
  return (cents / 100).toLocaleString('fr-CA', { style: 'currency', currency: 'CAD' });
}

const norm = (s) => String(s).toLowerCase().replace(/[^0-9a-z]/g, '');

// --------------------------------------------------------------------------- comptes.json

async function readAccountsMap() {
  try {
    const data = JSON.parse(await fs.readFile(ACCOUNTS_FILE, 'utf8'));
    return data.comptes ?? {};
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`comptes.json est illisible (${e.message}). Vérifie la syntaxe JSON.`);
  }
}

/** Ajoute les numéros de compte inconnus à comptes.json, pour que Nat n'ait qu'à compléter. */
async function rememberUnknown(ids) {
  let data = { comptes: {} };
  try {
    data = JSON.parse(await fs.readFile(ACCOUNTS_FILE, 'utf8'));
    data.comptes ??= {};
  } catch (e) {
    if (e.code !== 'ENOENT') return;
  }
  let changed = false;
  for (const id of ids) {
    if (!(id in data.comptes)) {
      data.comptes[id] = '';
      changed = true;
    }
  }
  if (changed) await fs.writeFile(ACCOUNTS_FILE, JSON.stringify(data, null, 2) + '\n');
}

/** Trouve le compte Actual correspondant au numéro de compte OFX. */
function resolveAccount(ofxAccountId, map, actualAccounts) {
  const n = norm(ofxAccountId);
  const key = Object.keys(map).find((k) => map[k] && (norm(k) === n || (norm(k).length >= 4 && n.endsWith(norm(k)))));
  if (!key) return { error: 'inconnu' };
  const target = String(map[key]).trim();
  const acc =
    actualAccounts.find((a) => a.id === target) ??
    actualAccounts.find((a) => a.name.trim().toLowerCase() === target.toLowerCase());
  if (!acc) return { error: `le compte « ${target} » n'existe pas dans Actual` };
  if (acc.closed) return { error: `le compte « ${acc.name} » est fermé dans Actual` };
  return { account: acc };
}

// --------------------------------------------------------------------------- Fichiers

// En mode essai, les fichiers restent en place : on se souvient de ceux déjà lus.
const seenInDryRun = new Set();

async function pendingFiles() {
  const entries = await fs.readdir(IMPORT_DIR, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    if (!e.isFile() || !/\.(ofx|qfx)$/i.test(e.name)) continue;
    const full = path.join(IMPORT_DIR, e.name);
    const st = await fs.stat(full);
    // On attend que le fichier ait fini d'être copié.
    if (DRY_RUN && seenInDryRun.has(`${full}:${st.mtimeMs}`)) continue;
    if (DRY_RUN) seenInDryRun.add(`${full}:${st.mtimeMs}`);
    if (Date.now() - st.mtimeMs >= SETTLE_SECONDS * 1000) files.push(full);
  }
  return files.sort();
}

async function moveTo(dir, file, note) {
  if (DRY_RUN) return;
  const month = new Date().toISOString().slice(0, 7);
  const destDir = dir === DONE_DIR ? path.join(dir, month) : dir;
  await fs.mkdir(destDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = path.basename(file).replace(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}_/, '');
  const dest = path.join(destDir, `${stamp}_${base}`);
  await fs.rename(file, dest);
  if (note) await fs.writeFile(dest + '.erreur.txt', note + '\n');
}

// --------------------------------------------------------------------------- Import

async function connect() {
  for (const k of ['ACTUAL_SERVER_URL', 'ACTUAL_PASSWORD', 'ACTUAL_SYNC_ID']) {
    if (!env[k]) throw new Error(`La variable ${k} n'est pas définie.`);
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  await api.init({
    dataDir: DATA_DIR,
    serverURL: env.ACTUAL_SERVER_URL.replace(/\/+$/, ''),
    password: env.ACTUAL_PASSWORD,
    verbose: env.DEBUG === '1',
  });
  await api.downloadBudget(env.ACTUAL_SYNC_ID, env.ACTUAL_BUDGET_PASSWORD ? { password: env.ACTUAL_BUDGET_PASSWORD } : undefined);
}

async function importFile(file, map, actualAccounts) {
  const name = path.basename(file);
  const statements = parseOfx(decodeBuffer(await fs.readFile(file)));
  const problems = [];
  const unknown = [];
  const summary = [];

  for (const st of statements) {
    const { account, error } = resolveAccount(st.accountId, map, actualAccounts);
    if (!account) {
      if (error === 'inconnu') unknown.push(st.accountId);
      problems.push(
        error === 'inconnu'
          ? `Compte ${st.accountId} : numéro inconnu. Je l'ai ajouté à comptes.json ; écris à côté le nom du compte Actual correspondant, puis remets le fichier dans le dossier d'import. Comptes Actual existants : ${actualAccounts.filter((a) => !a.closed).map((a) => `« ${a.name} »`).join(', ')}.`
          : `Compte ${st.accountId} : ${error}.`,
      );
      continue;
    }
    if (st.transactions.length === 0) {
      summary.push(`${account.name} : aucune transaction dans le fichier`);
      continue;
    }
    const res = await api.importTransactions(account.id, st.transactions, { dryRun: DRY_RUN });
    if (res.errors?.length) {
      problems.push(`${account.name} : ${res.errors.map((e) => e.message).join('; ')}`);
      continue;
    }
    let line = `${account.name} : ${res.added.length} ajoutée(s), ${res.updated.length} déjà présente(s) mise(s) à jour, ${st.transactions.length - res.added.length - res.updated.length} doublon(s) ignoré(s)`;

    if (st.balance && !DRY_RUN) {
      const actual = await api.getAccountBalance(account.id);
      if (actual !== st.balance.cents) {
        line += `\n    ⚠ Solde de la banque au ${st.balance.date} : ${money(st.balance.cents)} ; solde dans Actual : ${money(actual)}. Écart : ${money(st.balance.cents - actual)} (normal si l'historique n'est pas complet ou s'il y a des transactions plus récentes dans Actual).`;
      } else {
        line += ` — solde concordant (${money(actual)})`;
      }
    }
    summary.push(line);
  }

  if (unknown.length && !DRY_RUN) await rememberUnknown(unknown);
  return { name, summary, problems };
}

async function runOnce() {
  const files = await pendingFiles();
  if (files.length === 0) return;

  const map = await readAccountsMap();
  await connect();
  try {
    const actualAccounts = await api.getAccounts();
    for (const file of files) {
      try {
        const { name, summary, problems } = await importFile(file, map, actualAccounts);
        const report = [...summary, ...problems.map((p) => `✗ ${p}`)].map((l) => `  ${l}`).join('\n');
        await log(`${DRY_RUN ? '[essai] ' : ''}${name}\n${report}`);
        if (problems.length) await moveTo(ERROR_DIR, file, problems.join('\n'));
        else await moveTo(DONE_DIR, file);
      } catch (e) {
        await log(`${path.basename(file)} : ÉCHEC — ${e.message}`);
        await moveTo(ERROR_DIR, file, e.message);
      }
    }
    await api.sync();
  } finally {
    await api.shutdown();
  }
}

let lastError = '';

async function main() {
  await fs.mkdir(IMPORT_DIR, { recursive: true });
  await log(`Démarrage : surveillance de ${IMPORT_DIR} toutes les ${POLL_SECONDS} s${DRY_RUN ? ' (mode essai, rien ne sera enregistré)' : ''}.`);
  do {
    try {
      await runOnce();
      lastError = '';
    } catch (e) {
      // On n'écrit pas la même erreur toutes les minutes.
      let hint = '';
      if (/network-failure/.test(e.message)) {
        hint = env.ACTUAL_SERVER_URL?.startsWith('https') && env.ACTUAL_ALLOW_SELF_SIGNED !== '1'
          ? " — Actual est-il joignable à cette adresse ? Si son certificat est auto-signé, ajoute ACTUAL_ALLOW_SELF_SIGNED=1."
          : ' — Actual est-il joignable à cette adresse ? Vérifie l\'IP, le port et http/https.';
      }
      if (e.message !== lastError) await log(`Erreur : ${e.message}${hint} (nouvel essai toutes les ${POLL_SECONDS} s)`);
      lastError = e.message;
      try {
        await api.shutdown();
      } catch {
        /* déjà fermé */
      }
    }
    if (!ONCE) await sleep(POLL_SECONDS * 1000);
  } while (!ONCE);
}

main();
