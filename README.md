# Import OFX automatique pour Actual Budget

Dépose un fichier OFX ou QFX de ta banque dans un dossier partagé du TrueNAS. En moins d'une minute, ses transactions sont dans Actual Budget :

- sans doublons (tu peux réimporter un fichier qui chevauche le précédent) ;
- catégorisées par tes règles Actual ;
- avec une vérification du solde : le journal indique si le solde d'Actual concorde avec celui de la banque.

Rien ne sort de chez toi : le service parle seulement à ton serveur Actual.

## Utilisation au quotidien

1. Dans AccèsD ou dans les services en ligne de la BNC, exporte les transactions récentes au format **OFX** (parfois appelé « Money » ou « Quicken / QFX »).
2. Enregistre le fichier dans le dossier partagé `import` du TrueNAS (par exemple `\\truenas\finances\import` sur Windows, ou `smb://truenas/finances/import` sur Mac).
3. C'est tout. Le fichier passe dans `importes/AAAA-MM/`, et le résultat est écrit dans `journal.txt`.

Si un fichier ne passe pas, il va dans `erreurs/`, avec un fichier `.erreur.txt` qui explique pourquoi. Corrige le problème, puis remets le fichier dans `import`.

> Conseil : exporte toujours une période un peu plus longue que nécessaire, par exemple les 45 derniers jours. Les doublons sont ignorés, donc tu ne rates rien.

## Installation sur TrueNAS SCALE (une seule fois)

### 1. Rendre l'image Docker accessible au TrueNAS

À chaque modification du code, GitHub construit automatiquement l'image `ghcr.io/dapounet/actual-import-ofx`. Comme le dépôt est privé, l'image l'est aussi. Le plus simple est de rendre **l'image seulement** publique. Elle ne contient que ce code, aucune donnée ni aucun mot de passe.

GitHub → ton profil → **Packages** → `actual-import-ofx` → **Package settings** → **Change visibility** → **Public**.

### 2. Créer le dossier partagé

1. **Datasets** : crée un dataset `finances`, puis dedans un dataset `import`.
2. **Permissions** de `import` : donne à l'utilisateur **apps** (UID 568) et à ton propre utilisateur les droits de *modification*.
3. **Shares → SMB** : partage `finances` (ou seulement `import`) pour pouvoir y déposer les fichiers depuis l'ordi.
4. Crée aussi un petit dataset pour le cache, par exemple `apps/actual-import-ofx`, avec les droits de modification pour **apps** (568).

### 3. Récupérer les infos d'Actual

- **Adresse du serveur** : l'adresse **interne** d'Actual, en `https://`, avec l'IP du TrueNAS sur ton réseau et le port d'Actual (affiché dans Apps → Actual Budget). Par exemple `https://192.168.1.10:31012`. Le service reste ainsi dans ton réseau, sans passer par ton URL publique. Cette adresse sert seulement à configurer le service : dans le navigateur, continue d'utiliser ton adresse habituelle (Actual refuse de fonctionner en `http://` et affiche alors le message « SharedArrayBuffer »).
- **Certificat** : comme ton certificat est fait pour ton URL publique (ou qu'il est auto-signé), il ne correspond pas à l'adresse IP interne. Mets donc `ACTUAL_ALLOW_SELF_SIGNED: "1"` dans la configuration : le service accepte alors ce certificat. Le trafic reste chiffré et ne quitte pas ton réseau local.
- **Mot de passe du serveur** : celui que tu tapes pour ouvrir Actual.
- **Sync ID** : dans Actual → **Paramètres** → **Afficher les paramètres avancés** → **Sync ID**.
- **Mot de passe de chiffrement** : seulement si tu as activé le chiffrement de bout en bout.

### 4. Installer le service

**Apps → Discover Apps → ⋮ → Install via YAML**. Colle le contenu de [`compose.yaml`](compose.yaml), puis remplace :

- `ACTUAL_SERVER_URL`, `ACTUAL_PASSWORD` et `ACTUAL_SYNC_ID` par tes valeurs ;
- garde `ACTUAL_ALLOW_SELF_SIGNED: "1"` (nécessaire avec une adresse IP interne) ;
- les deux chemins `/mnt/tank/...` par ceux de tes datasets (le nom du pool est souvent autre chose que `tank`).

### 5. Associer tes comptes

1. Dans Actual, crée les comptes s'ils n'existent pas encore, par exemple « Desjardins – Opérations », « Visa Desjardins », « Mastercard BNC ».
2. Dépose un premier fichier OFX de chaque compte dans `import`.
3. Le service ne connaît pas encore ces comptes. Il met donc les fichiers dans `erreurs/` et ajoute leurs numéros dans `import/comptes.json` :

   ```json
   {
     "comptes": {
       "815-30001-1234567": "",
       "5258XXXXXXXX9876": ""
     }
   }
   ```

4. Ouvre `comptes.json` et écris le nom exact du compte Actual à côté de chaque numéro :

   ```json
   {
     "comptes": {
       "815-30001-1234567": "Desjardins – Opérations",
       "5258XXXXXXXX9876": "Mastercard BNC"
     }
   }
   ```

   La fin du numéro suffit aussi, par exemple `"1234567"` ou `"9876"` (au moins 4 caractères).

5. Remets les fichiers de `erreurs/` dans `import`. Cette fois, ils passent.

## Comptes non pris en charge

Les relevés de **placements** (REER, CELI, courtage) et souvent les **prêts hypothécaires** ne sont pas offerts en OFX transactionnel. Dans Actual, crée-les comme comptes **hors budget** et mets leur solde à jour à la main de temps en temps : un ajustement par mois suffit.

## Réglages

| Variable | Défaut | Rôle |
|---|---|---|
| `ACTUAL_SERVER_URL` | (requis) | Adresse du serveur Actual |
| `ACTUAL_PASSWORD` | (requis) | Mot de passe du serveur Actual |
| `ACTUAL_SYNC_ID` | (requis) | Identifiant du budget (Paramètres → avancés) |
| `ACTUAL_BUDGET_PASSWORD` | vide | Mot de passe de chiffrement de bout en bout, si activé |
| `ACTUAL_ALLOW_SELF_SIGNED` | vide | `1` : accepte un certificat HTTPS auto-signé (ex. celui de TrueNAS) |
| `POLL_SECONDS` | `60` | Fréquence de vérification du dossier |
| `SETTLE_SECONDS` | `10` | Délai avant de lire un fichier qui vient d'être copié |
| `DRY_RUN` | vide | `1` : lit tout et écrit le résultat dans le journal, sans rien enregistrer |
| `DEBUG` | vide | `1` : affiche les messages détaillés d'Actual dans les journaux du conteneur |

## Dépannage

- **`Authentication failed: invalid-password`** : vérifie `ACTUAL_PASSWORD`.
- **`network-failure`** : le service ne joint pas Actual. Vérifie l'adresse (`https://IP-interne:port`) et que `ACTUAL_ALLOW_SELF_SIGNED: "1"` est présent.
- **« Écart » de solde dans le journal** : c'est normal au début, tant que l'historique n'est pas complet. Ajoute une transaction d'ajustement dans Actual, ou rapproche le compte (bouton cadenas). Si l'écart persiste ensuite, une transaction manque.
- **Une transaction apparaît deux fois** : ça arrive si tu l'avais saisie à la main avec un montant ou une date différents. Supprime l'une des deux ; Actual ne la réimportera pas.
- **Mettre à jour Actual** : garde la version de `@actual-app/api` (dans `package.json`) alignée sur celle de ton serveur Actual. Après une mise à jour du serveur, change ce numéro et pousse : l'image se reconstruit toute seule.

## Développement

```sh
npm install
npm test                                  # tests de lecture OFX
IMPORT_DIR=./tmp DATA_DIR=./tmp/data ACTUAL_SERVER_URL=… ACTUAL_PASSWORD=… ACTUAL_SYNC_ID=… \
  SETTLE_SECONDS=0 node src/index.js --once --dry-run
```

L'historique de la première version (tableau de bord des soldes via SimpleFIN) est conservé dans la branche `soldes-simplefin`.
