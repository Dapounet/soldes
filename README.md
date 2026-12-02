# Soldes

Un tableau de bord minimaliste qui affiche les soldes de nos comptes bancaires (Desjardins, BNC, etc.), regroupés par personne. Les données viennent de [SimpleFIN Bridge](https://beta-bridge.simplefin.org) en **lecture seule** : l'app ne peut pas déplacer d'argent.

- Un seul fichier Python, aucune dépendance externe.
- Rafraîchit les soldes toutes les 6 heures (réglable), garde le dernier résultat en cache.
- Protégé par mot de passe, accessible seulement depuis l'ordinateur hôte par défaut.

## Installation

Prérequis : Docker avec Docker Compose, et un abonnement SimpleFIN Bridge avec les banques déjà connectées.

1. **Copier les fichiers de configuration**

   ```sh
   cp .env.example .env
   cp config.example.toml config.toml
   ```

   Dans `.env`, choisis un vrai mot de passe pour `SOLDES_PASSWORD`. Dans `config.toml`, ajuste les noms et les règles qui associent chaque compte à une personne.

2. **Créer un jeton SimpleFIN**

   Sur SimpleFIN Bridge, va dans *Apps* → *New connection* et copie le jeton de configuration (« setup token »).

3. **Échanger le jeton contre l'URL d'accès** (une seule fois ; le jeton ne sert qu'une fois)

   ```sh
   docker compose build
   docker compose run --rm soldes claim
   ```

   Colle le jeton quand on te le demande. Il n'apparaît pas dans l'historique du terminal. L'URL d'accès est enregistrée dans le volume Docker `soldes-data`, lisible uniquement par l'utilisateur du conteneur.

4. **Vérifier et repérer les identifiants des comptes**

   ```sh
   docker compose run --rm soldes show
   ```

5. **Lancer le tableau de bord**

   ```sh
   docker compose up -d
   ```

   Puis ouvre <http://localhost:8080>.

## Configuration

| Variable | Défaut | Rôle |
|---|---|---|
| `SOLDES_USER` / `SOLDES_PASSWORD` | vide | Identifiants du tableau de bord. Sans mot de passe, la page est ouverte. |
| `SOLDES_REFRESH_HOURS` | `6` | Fréquence de rafraîchissement. SimpleFIN limite le nombre de requêtes par jour : ne descends pas sous 2 h. |
| `TZ` | `America/Toronto` | Fuseau horaire affiché. |
| `SIMPLEFIN_ACCESS_URL` | vide | Variante à l'étape 3 : fournir l'URL directement. Le fichier du volume est préférable. |

`config.toml` est relu à chaque affichage ; pas besoin de redémarrer après une modification.

Le bouton **Rafraîchir** force une mise à jour, au plus une fois aux 15 minutes.

## Accès depuis le téléphone

Par défaut, le port n'écoute que sur `127.0.0.1`. Pour y accéder ailleurs, le plus sûr est [Tailscale](https://tailscale.com) (gratuit pour un usage personnel) : installe-le sur l'ordinateur hôte et sur le téléphone, puis remplace `127.0.0.1:8080:8080` par `8080:8080` dans `compose.yaml` et ouvre `http://<nom-de-l-ordi>:8080`. **N'expose pas l'app directement sur Internet.**

## Sécurité

- **Lecture seule.** SimpleFIN ne permet aucun virement ni paiement.
- **Identifiants bancaires.** Ils sont saisis chez SimpleFIN/MX, jamais dans cette app.
- **URL d'accès.** Elle équivaut à un mot de passe pour *lire* les soldes et transactions. Elle reste dans le volume Docker (permissions 600). Si tu crains une fuite, révoque l'app dans SimpleFIN Bridge et refais l'étape 3.
- **Données minimales.** L'app demande seulement les soldes (`balances-only=1`), pas l'historique des transactions.
- **Conteneur durci.** Il tourne sans root, en système de fichiers en lecture seule, sans capacités Linux, et la page a des en-têtes de sécurité stricts.

## Dépannage

- **« Dernier rafraîchissement échoué »** : vérifie l'abonnement SimpleFIN et la connexion Internet. Les anciens soldes restent affichés.
- **Messages en rouge venant de SimpleFIN** (ex. reconnexion requise) : connecte-toi à SimpleFIN Bridge et reconnecte la banque concernée. C'est fréquent avec Desjardins à cause de la double authentification.
- **Un compte apparaît sous le nom de la banque au lieu d'une personne** : ajoute une règle `[[accounts]]` dans `config.toml`.
