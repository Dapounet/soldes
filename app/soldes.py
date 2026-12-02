"""Soldes : un tableau de bord minimaliste des soldes bancaires via SimpleFIN.

Aucune dépendance externe : bibliothèque standard de Python seulement.

Commandes :
    python soldes.py claim <jeton-de-configuration>   # échange le jeton contre l'URL d'accès
    python soldes.py serve                             # lance le tableau de bord
"""

from __future__ import annotations

import base64
import html
import json
import logging
import os
import secrets
import sys
import threading
import time
import tomllib
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from fnmatch import fnmatch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from zoneinfo import ZoneInfo

log = logging.getLogger("soldes")

DATA_DIR = Path(os.environ.get("SOLDES_DATA_DIR", "/data"))
ACCESS_URL_FILE = Path(
    os.environ.get("SOLDES_ACCESS_URL_FILE", str(DATA_DIR / "simplefin_access_url"))
)
CONFIG_FILE = Path(os.environ.get("SOLDES_CONFIG", "/config/config.toml"))
CACHE_FILE = DATA_DIR / "cache.json"
REFRESH_HOURS = float(os.environ.get("SOLDES_REFRESH_HOURS", "6"))
TZ = ZoneInfo(os.environ.get("TZ", "America/Toronto"))
USER_AGENT = "soldes/1.0"


# --------------------------------------------------------------------------- SimpleFIN


def claim(setup_token: str) -> str:
    """Échange un jeton de configuration SimpleFIN contre une URL d'accès (une seule fois)."""
    claim_url = base64.b64decode(setup_token.strip()).decode()
    if not claim_url.startswith("https://"):
        raise ValueError("Jeton invalide : l'URL de réclamation doit être en https.")
    req = urllib.request.Request(
        claim_url, method="POST", data=b"", headers={"User-Agent": USER_AGENT}
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        access_url = resp.read().decode().strip()
    if not access_url.startswith("https://"):
        raise ValueError("Réponse inattendue de SimpleFIN.")
    return access_url


def read_access_url() -> str:
    url = os.environ.get("SIMPLEFIN_ACCESS_URL") or (
        ACCESS_URL_FILE.read_text().strip() if ACCESS_URL_FILE.exists() else ""
    )
    if not url:
        raise RuntimeError(
            "Aucune URL d'accès SimpleFIN. Lance d'abord : soldes claim <jeton>"
        )
    return url


def fetch_accounts(access_url: str) -> tuple[list[dict], list]:
    """Récupère les comptes et leurs soldes (sans les transactions)."""
    parts = urllib.parse.urlsplit(access_url)
    if parts.scheme != "https" or not parts.username:
        raise ValueError("L'URL d'accès SimpleFIN doit être https://user:pass@hôte/...")
    user = urllib.parse.unquote(parts.username)
    pwd = urllib.parse.unquote(parts.password or "")
    host = parts.hostname + (f":{parts.port}" if parts.port else "")
    base = urllib.parse.urlunsplit(("https", host, parts.path.rstrip("/"), "", ""))
    url = f"{base}/accounts?balances-only=1"
    auth = base64.b64encode(f"{user}:{pwd}".encode()).decode()
    req = urllib.request.Request(
        url, headers={"Authorization": f"Basic {auth}", "User-Agent": USER_AGENT}
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        payload = json.load(resp)
    for err in payload.get("errors", []):
        log.warning("SimpleFIN : %s", err)
    return payload.get("accounts", []), payload.get("errors", [])


# --------------------------------------------------------------------------- Configuration


def load_config() -> dict:
    if CONFIG_FILE.exists():
        with CONFIG_FILE.open("rb") as f:
            return tomllib.load(f)
    return {}


def owner_of(account: dict, rules: list[dict]) -> str:
    """Trouve la personne propriétaire d'un compte selon les règles du config."""
    org = account.get("org", {}) or {}
    fields = {
        "id": account.get("id", ""),
        "name": account.get("name", ""),
        "org": org.get("name", "") or org.get("domain", ""),
    }
    for rule in rules:
        if all(
            fnmatch(fields.get(k, "").lower(), str(v).lower())
            for k, v in rule.items()
            if k in fields
        ):
            return rule["person"]
    return fields["org"] or "Autres"


def to_decimal(value) -> Decimal:
    try:
        return Decimal(str(value))
    except (InvalidOperation, TypeError):
        return Decimal(0)


def build_view(accounts: list[dict], config: dict) -> list[dict]:
    rules = config.get("accounts", [])
    hidden = {str(h) for h in config.get("hide", [])}
    renames = config.get("rename", {})
    people: dict[str, list[dict]] = {}
    for acc in accounts:
        if acc.get("id") in hidden:
            continue
        person = owner_of(acc, rules)
        people.setdefault(person, []).append(
            {
                "id": acc.get("id", ""),
                "name": renames.get(acc.get("id", ""), acc.get("name", "")),
                "org": (acc.get("org") or {}).get("name", ""),
                "currency": acc.get("currency", "CAD"),
                "balance": to_decimal(acc.get("balance")),
                "date": acc.get("balance-date"),
            }
        )
    order = config.get("people_order", [])
    view = []
    for person in sorted(people, key=lambda p: (order.index(p) if p in order else 99, p)):
        accs = sorted(people[person], key=lambda a: (a["org"], a["name"]))
        totals: dict[str, Decimal] = {}
        for a in accs:
            totals[a["currency"]] = totals.get(a["currency"], Decimal(0)) + a["balance"]
        view.append({"person": person, "accounts": accs, "totals": totals})
    return view


# --------------------------------------------------------------------------- Cache et rafraîchissement


class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.accounts: list[dict] = []
        self.errors: list[str] = []
        self.fetched_at: float | None = None
        self.last_error: str | None = None
        self._load_cache()

    def _load_cache(self):
        if CACHE_FILE.exists():
            try:
                data = json.loads(CACHE_FILE.read_text())
                self.accounts = data["accounts"]
                self.errors = data.get("errors", [])
                self.fetched_at = data["fetched_at"]
            except (ValueError, KeyError):
                pass

    def refresh(self):
        try:
            accounts, errors = fetch_accounts(read_access_url())
        except Exception as exc:  # noqa: BLE001 - on garde l'ancien cache
            log.error("Échec du rafraîchissement : %s", exc)
            with self.lock:
                self.last_error = str(exc)
            return
        with self.lock:
            self.accounts, self.errors = accounts, errors
            self.fetched_at, self.last_error = time.time(), None
        tmp = CACHE_FILE.with_suffix(".tmp")
        tmp.write_text(
            json.dumps(
                {"accounts": accounts, "errors": errors, "fetched_at": self.fetched_at}
            )
        )
        os.chmod(tmp, 0o600)
        tmp.replace(CACHE_FILE)
        log.info("Soldes rafraîchis : %d comptes", len(accounts))

    def loop(self):
        while True:
            age = time.time() - (self.fetched_at or 0)
            wait = REFRESH_HOURS * 3600 - age
            if wait <= 0:
                self.refresh()
                wait = REFRESH_HOURS * 3600
            time.sleep(min(wait, 600))


# --------------------------------------------------------------------------- Affichage


def money(amount: Decimal, currency: str) -> str:
    q = amount.quantize(Decimal("0.01"))
    sign = "−" if q < 0 else ""
    whole, cents = f"{abs(q):.2f}".split(".")
    whole = f"{int(whole):,}".replace(",", " ")
    return f"{sign}{whole},{cents} {'$' if currency in ('CAD', 'USD') else currency}" + (
        " US" if currency == "USD" else ""
    )


def when(ts: float | None) -> str:
    if not ts:
        return "jamais"
    return datetime.fromtimestamp(ts, TZ).strftime("%Y-%m-%d %H:%M")


def render(state: State, config: dict) -> str:
    with state.lock:
        view = build_view(state.accounts, config)
        fetched, errors, last_error = state.fetched_at, list(state.errors), state.last_error
    e = html.escape
    sections = []
    for group in view:
        rows = "".join(
            f"<tr><td>{e(a['name'])}<small>{e(a['org'])}</small></td>"
            f"<td class='{'neg' if a['balance'] < 0 else ''}'>{money(a['balance'], a['currency'])}</td></tr>"
            for a in group["accounts"]
        )
        totals = " · ".join(money(v, c) for c, v in group["totals"].items())
        sections.append(
            f"<section><h2>{e(group['person'])}<span>{totals}</span></h2>"
            f"<table>{rows}</table></section>"
        )
    notes = "".join(f"<p class='warn'>{e(str(m))}</p>" for m in errors)
    if last_error:
        notes += f"<p class='warn'>Dernier rafraîchissement échoué : {e(last_error)}</p>"
    if not view:
        sections.append("<p>Aucun compte pour l'instant.</p>")
    return PAGE.format(
        body="".join(sections), notes=notes, fetched=e(when(fetched))
    )


PAGE = """<!doctype html>
<html lang="fr-CA"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Soldes</title>
<style>
:root{{color-scheme:light dark;--fg:#1d1d1f;--mute:#6e6e73;--line:#e5e5ea;--bg:#fff;--neg:#c0392b}}
@media (prefers-color-scheme:dark){{:root{{--fg:#f2f2f7;--mute:#98989d;--line:#2c2c2e;--bg:#111;--neg:#ff6b5e}}}}
body{{font:16px/1.4 system-ui,sans-serif;color:var(--fg);background:var(--bg);max-width:640px;margin:2rem auto;padding:0 1rem}}
h1{{font-size:1.4rem;margin:0 0 1.5rem}}
h2{{display:flex;justify-content:space-between;font-size:1.1rem;border-bottom:2px solid var(--line);padding-bottom:.3rem}}
h2 span{{font-variant-numeric:tabular-nums}}
table{{width:100%;border-collapse:collapse;margin-bottom:1.5rem}}
td{{padding:.45rem 0;border-bottom:1px solid var(--line)}}
td:last-child{{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}}
small{{display:block;color:var(--mute);font-size:.8rem}}
.neg{{color:var(--neg)}} .warn{{color:var(--neg);font-size:.9rem}}
footer{{color:var(--mute);font-size:.85rem;display:flex;justify-content:space-between;align-items:center}}
button{{font:inherit;padding:.3rem .8rem;border-radius:6px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}}
</style></head><body>
<h1>Soldes</h1>
{body}
{notes}
<footer><span>Mis à jour : {fetched}</span>
<form method="post" action="refresh"><button>Rafraîchir</button></form></footer>
</body></html>"""


# --------------------------------------------------------------------------- Serveur HTTP


def make_handler(state: State):
    user = os.environ.get("SOLDES_USER", "")
    password = os.environ.get("SOLDES_PASSWORD", "")
    min_manual_gap = 15 * 60  # SimpleFIN limite le nombre de requêtes par jour

    class Handler(BaseHTTPRequestHandler):
        server_version = "soldes"
        sys_version = ""

        def log_message(self, fmt, *args):
            log.debug(fmt, *args)

        def _authorized(self) -> bool:
            if not password:
                return True
            header = self.headers.get("Authorization", "")
            if not header.startswith("Basic "):
                return False
            try:
                u, _, p = base64.b64decode(header[6:]).decode().partition(":")
            except ValueError:
                return False
            return secrets.compare_digest(u, user) & secrets.compare_digest(p, password)

        def _deny(self):
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="soldes", charset="UTF-8"')
            self.end_headers()

        def _security_headers(self):
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
            )

        def do_GET(self):
            if self.path == "/healthz":
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
                return
            if not self._authorized():
                return self._deny()
            if self.path not in ("/", "/index.html"):
                self.send_response(404)
                self.end_headers()
                return
            body = render(state, load_config()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self._security_headers()
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if not self._authorized():
                return self._deny()
            if self.path == "/refresh":
                if time.time() - (state.fetched_at or 0) > min_manual_gap:
                    state.refresh()
                self.send_response(303)
                self.send_header("Location", "./")
                self.end_headers()
                return
            self.send_response(404)
            self.end_headers()

    return Handler


def serve():
    state = State()
    threading.Thread(target=state.loop, daemon=True).start()
    host = os.environ.get("SOLDES_HOST", "0.0.0.0")
    port = int(os.environ.get("SOLDES_PORT", "8080"))
    if not os.environ.get("SOLDES_PASSWORD"):
        log.warning("SOLDES_PASSWORD n'est pas défini : le tableau de bord est sans mot de passe.")
    log.info("Tableau de bord sur http://%s:%d", host, port)
    ThreadingHTTPServer((host, port), make_handler(state)).serve_forever()


def main(argv: list[str]) -> int:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(message)s",
    )
    cmd = argv[1] if len(argv) > 1 else "serve"
    if cmd == "claim":
        token = argv[2] if len(argv) > 2 else input("Jeton de configuration SimpleFIN : ")
        url = claim(token)
        ACCESS_URL_FILE.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(ACCESS_URL_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(url + "\n")
        print(f"URL d'accès enregistrée dans {ACCESS_URL_FILE} (lisible par toi seulement).")
        return 0
    if cmd == "serve":
        serve()
        return 0
    if cmd == "show":  # test rapide en ligne de commande
        accounts, _ = fetch_accounts(read_access_url())
        for group in build_view(accounts, load_config()):
            print(group["person"])
            for a in group["accounts"]:
                print(f"  {a['name']:<40} {money(a['balance'], a['currency']):>16}  [{a['id']}]")
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
