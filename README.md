# ZEN Backend

API Express + Prisma + PostgreSQL de l’application ZEN.

## Configuration

```bash
cp backend/.env.example backend/.env
```

Configurer au minimum `DATABASE_URL` et `JWT_SECRET`. `DATABASE_URL` doit être une URL PostgreSQL (`postgresql://` ou `postgres://`). Utiliser la connexion interne pour un déploiement Render et la connexion externe depuis un poste local. En local, définir `DATABASE_URL` dans un seul fichier : `prisma/.env` (recommandé) ou `.env`. En production, la fournir comme variable d’environnement. Ne jamais committer les fichiers `.env`.

Pour une base locale neuve où seule la migration initiale est appliquée, marquer la migration de consentement datée avant la création de la galerie, puis déployer les migrations restantes :

```bash
npm exec -- prisma migrate resolve --applied 20261204142000_client_review_consent_timestamp
npm run prisma:migrate
```

La migration `20261204150000_finalize_client_review_consent` applique le changement de consentement après la création de `ClientReview`. Ne supprimez pas les fichiers `migration.sql` des migrations.

La galerie publique d’avis clients (`GET /api/client-reviews`) stocke ses images dans `CLIENT_REVIEWS_STORAGE_DIR` et les sert sous `/media/client-reviews`. En local, le stockage par défaut est `./data/client-reviews`; en production, ce chemin doit être monté sur un disque persistant. `PUBLIC_MEDIA_BASE_URL` doit être l’URL absolue publique du préfixe média, par exemple `https://api.example.com/media/client-reviews`. Les URL sont générées depuis cette configuration; gardez-la stable afin que les liens déjà partagés restent accessibles.

Les nouveaux avis sont des brouillons par défaut. La publication exige que le superviseur confirme explicitement l’autorisation (`consentConfirmed=true`); le backend enregistre alors `consentConfirmedAt` avec l’heure serveur. Avant publication, masquer les numéros, identifiants, photos de profil et autres données personnelles, sauf consentement explicite. Le texte alternatif décrit la capture sans retranscrire ni attribuer de propos.

L’upload superviseur utilise `multipart/form-data` avec `image`, `source` (`facebook` ou `whatsapp`) et `altText`; `sortOrder`, `isPublished` et `consentConfirmed` sont facultatifs. Le formulaire de gestion requiert une confirmation explicite pour publier. Les images JPEG, PNG et WebP sont limitées à 5 Mo et vérifiées par leur signature binaire.

Les promotions comportent un titre, une remise et une période inclusive évaluée en UTC. Le backend génère leur slug depuis le titre. L’image est celle de l’article associé, pas de la promotion. Après une modification du schéma, appliquer les migrations SQL dans `prisma/migrations` ou `npm run prisma:push`, puis régénérer Prisma Client.

Depuis la racine du dépôt :

```bash
pnpm --dir backend prisma:generate
pnpm --dir backend prisma:push
pnpm --dir backend prisma:seed
pnpm --dir backend dev
```

L’API écoute par défaut sur `http://localhost:4000`.

## Docker

Build the production image from the repository root:

```bash
docker build -t zen-backend .
```

The container expects a reachable PostgreSQL database; provide `DATABASE_URL`,
`JWT_SECRET`, `FRONTEND_URL`, and `PUBLIC_MEDIA_BASE_URL` at runtime rather than copying a `.env` file
into the image. Apply pending database migrations before starting a new version:

```bash
cp .env.example .env
# Set DATABASE_URL, JWT_SECRET, FRONTEND_URL, and PUBLIC_MEDIA_BASE_URL in .env.
docker compose run --build --rm backend npm run prisma:migrate
docker compose up -d --build
```

Docker Compose passes the host `.env` values into the container; it does not
copy the file into the image. On a server platform that deploys the image
directly, set `DATABASE_URL`, `JWT_SECRET`, `PUBLIC_MEDIA_BASE_URL`, and
`CLIENT_REVIEWS_STORAGE_DIR` (and `FRONTEND_URL` as needed) in the platform's
environment-variable settings instead. `DATABASE_URL` must point to a reachable
PostgreSQL database. Mount a persistent disk at `CLIENT_REVIEWS_STORAGE_DIR` and
make it writable by the non-root `node` process. For Render, attach a persistent
disk to the backend service (for example at `/var/data`) and set
`CLIENT_REVIEWS_STORAGE_DIR=/var/data/client-reviews`; do not rely on the
service's ephemeral filesystem.

If `prisma migrate deploy` reports `P1001`, verify the database is running and
that the host in `DATABASE_URL` is externally reachable from the Docker server.
For a Render database, use its external connection URL unless the container is
running inside the same Render private network.

The API health check is available at `http://localhost:4000/api/health`.
For a remote server, build and push the image to a container registry, then pull
and run that tagged image on the server with the same environment variables and
network access to PostgreSQL.

## OAuth Google et Facebook

Configurer `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL` et/ou `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET`, `FACEBOOK_CALLBACK_URL` dans l'environnement du backend. Les identifiants sont facultatifs par fournisseur, mais les trois variables doivent être définies ensemble pour l'activer. Enregistrer exactement `https://<hôte-backend>/api/auth/google/callback` dans Google Cloud et `https://<hôte-backend>/api/auth/facebook/callback` dans Meta for Developers; les URLs de callback doivent correspondre aux variables configurées. Régler `FRONTEND_URL` sur l'origine du frontend (sans chemin); CORS n'autorise que cette origine. En production, utiliser HTTPS pour les callbacks et le frontend. Ne jamais exposer les secrets OAuth au navigateur.

Les routes de démarrage sont `GET /api/auth/google?flow=login|register` et `GET /api/auth/facebook?flow=login|register`; les callbacks sont `GET /api/auth/google/callback` et `GET /api/auth/facebook/callback`. Google est vérifié avec OpenID Connect et PKCE. Facebook utilise `debug_token` et vérifie l'App ID, l'identité et l'expiration avant la lecture du profil. Les diagnostics OAuth serveur n'émettent que des catégories fixes (`configuration_missing`, `state_invalid`, `code_exchange_rejected`, `claims_invalid`) et le nom du fournisseur, jamais les secrets, codes, jetons, cookies ou e-mails. La migration `20261213130000_add_social_auth` ajoute les identités fournisseur uniques et l'état OAuth à usage unique; lancer `npm run prisma:migrate` au déploiement. Le cookie de session existant reste HttpOnly; en production il utilise Secure et SameSite=None pour permettre l'appel credentialed depuis le frontend. Les nouveaux comptes sociaux ont un hash de mot de passe nul jusqu'à la définition d'un mot de passe.

## Routes principales

- Paramètres boutique : `GET /api/storefront/settings` est public et non mis en cache (`Cache-Control: no-store`); `GET /api/storefront/settings/admin` et `PATCH /api/storefront/settings` requièrent un rôle `supervisor`. La migration `20261213143000_add_storefront_settings` crée un singleton global et l'initialise avec le nom, slogan, texte À propos, téléphone, adresse, WhatsApp et recherche de carte actuellement utilisés. Le profil Facebook existant est conservé; Instagram reste `null` car le frontend ne contient qu'un lien générique. Les champs facultatifs sont nullable; le PATCH les préserve s'ils sont omis et les efface s'ils valent `null`. Les textes sont du texte brut, limités en longueur; les réseaux sociaux exigent HTTPS et WhatsApp un lien `wa.me` avec numéro. Les modifications sont immédiatement visibles après relecture.
- Authentification : `/api/auth/*`. `POST /api/auth/register` crée uniquement un compte client. `POST /api/auth/supervisors` crée un superviseur et requiert une session superviseur existante.
- OAuth client : les routes de démarrage Google/Facebook acceptent uniquement `flow=login` ou `flow=register`. Après succès, le backend redirige vers `/auth/callback` sur `FRONTEND_URL`; un e-mail identique ne lie jamais automatiquement deux comptes.
- Profil client : `GET /api/auth/me` renvoie `{ "user": { "id", "username", "email", "role", "createdAt", "updatedAt" } }` pour le client authentifié uniquement. `POST /api/auth/change-password` accepte exactement `{ "newPassword" }`; le nouveau mot de passe doit comporter 8 à 100 caractères. Le succès répond `204 No Content`; les champs supplémentaires sont refusés.
- Création d’un superviseur : envoyer à `POST /api/auth/supervisors` un JSON `{ "username": "nouveau-superviseur", "email": "superviseur@example.com", "password": "un-mot-de-passe-long" }`. Le rôle est attribué côté serveur; ne pas envoyer de champ `role`.
- Catalogue : `/api/articles/*`
- Promotions publiques : `GET /api/promotions` et `GET /api/promotions/:slug`; gestion superviseur : `GET /api/promotions/admin`, `POST /api/promotions`, `PATCH /api/promotions/:id` et `DELETE /api/promotions/:id`.
- Commandes et messages : `/api/orders/*`
- Notifications de commandes : `GET /api/notifications/orders` et `POST /api/notifications/orders/read` (clients et superviseurs, cookie de session requis)
- Conversations, brouillons, validation, envoi et escalade : `/api/conversations/*`
- FAQ CRUD et recherche : `/api/conversations/knowledge/articles`
- Pilotage : `GET /api/conversations/analytics/overview`
- Tableau de bord superviseur : `GET /api/dashboard/overview?period=30d` (périodes `7d`, `30d`, `90d`)
- Galerie publique d’avis : `GET /api/client-reviews`; gestion superviseur : `GET /api/client-reviews/admin`, `POST /api/client-reviews`, `PATCH /api/client-reviews/:id`, `DELETE /api/client-reviews/:id`

Le tableau de bord utilise les dates calendaires UTC, comme les règles de validité des promotions. La période inclut aujourd’hui et les jours précédents demandés; les requêtes couvrent `[début à 00:00 UTC, lendemain de la fin à 00:00 UTC)`. Les agrégats sont lus dans une transaction cohérente et les montants utilisent les valeurs historiques enregistrées sur les commandes et leurs lignes.

Les routes de gestion exigent un cookie JWT. Les clients ne peuvent lire que leurs propres conversations et commandes. Les agents voient les conversations assignées ou non assignées. Les Supervisors voient les escalades et les indicateurs de pilotage.

Les routes de profil et de changement de mot de passe nécessitent un cookie JWT valide et un rôle `client`; elles identifient le compte depuis le sujet du token et n’acceptent aucun identifiant de compte en entrée. Le profil n’expose que l’identifiant, le nom, l’email, le rôle et les dates du compte (ISO-8601), jamais le hash du mot de passe. Le changement n’exige pas le mot de passe actuel; la confirmation est contrôlée par le frontend et seul `newPassword` est envoyé à l’API. Le backend réutilise bcrypt avec le coût d’inscription. Les sessions sont des JWT stateless : le backend ne dispose pas de révocation ni de rotation à la suite d’un changement de mot de passe. Les autres sessions déjà ouvertes restent donc valides jusqu’à leur expiration configurée (le cookie expire au plus tard après 24 heures). Aucun limiteur de tentatives d’authentification n’est actuellement configuré dans le backend.

### Commandes et notifications

`POST /api/orders` (client connecté) et `POST /api/orders/guest` enregistrent la commande, ses lignes, son message système et les notifications superviseur dans une même transaction. Chaque superviseur reçoit son propre état de lecture. Une commande invitée produit ces notifications sans associer de compte client.

`GET /api/notifications/orders?limit=10&offset=0` renvoie `{ "unreadCount": number, "notifications": [...], "nextOffset": number | null }`. `limit` vaut 10 par défaut et doit être compris entre 1 et 50 ; `offset` vaut 0 par défaut et doit être un entier positif ou nul. Les notifications sont triées par date décroissante puis identifiant décroissant. Chaque entrée expose `id`, `type` (`new-order` ou `order-status-changed`), `orderReference`, `previousStatus`, `status`, `createdAt` ISO-8601 et `isRead`. `clientNom` n’est inclus que pour le rôle superviseur. `nextOffset` est `null` en fin de liste.

Le compteur superviseur inclut seulement ses nouvelles commandes non lues ; le compteur client inclut seulement les changements de statut non lus qui lui sont destinés. `POST /api/notifications/orders/read` marque comme lues les notifications déjà reçues par l’utilisateur connecté et répond `{ "unreadCount": number }` avec le compteur restant. L’ouverture du panneau ou de la page ne marque pas les notifications comme lues. Les deux routes refusent les agents et les sessions absentes.

Un superviseur peut persister un statut avec `PATCH /api/orders/:reference/status` et `{ "status": "en-attente" | "validee" | "expediee" | "livree" }`. La réponse est `{ "order": ... }`. La transition et, pour une commande liée à un compte client, sa notification de statut sont atomiques. Une transition inchangée n’ajoute aucune notification ; les commandes invitées n’en produisent pas.

Pour afficher les données persistées côté frontend, appeler `GET /api/orders` avec le cookie de session : le backend renvoie `{ "orders": [...] }` et filtre automatiquement les commandes aux seules commandes du client authentifié. Les statuts sont sérialisés avec des tirets, comme dans le contrat frontend. Les vues « Mes commandes » et superviseur doivent lire cette réponse ; le superviseur doit appeler `PATCH /api/orders/:reference/status` au lieu de modifier uniquement `localStorage`. Tant que ces vues utilisent encore `getOrders`/`updateOrderStatus` depuis `localStorage`, les commandes visibles et statuts affichés dans ces vues ne sont pas synchronisés avec les notifications backend.

Pour ouvrir une session psql avec la même URL que l’API : `psql "$DATABASE_URL"` (PowerShell : `psql $env:DATABASE_URL`).

Les anciennes migrations MySQL sont conservées sous `prisma/legacy-mysql-migrations`; seules les migrations PostgreSQL de `prisma/migrations` sont actives.

## Démonstration

Le seed crée les comptes et les données de base décrits dans [../examples/demo-data.json](../examples/demo-data.json). Les workflows métier sont décrits dans [../examples/workflows.json](../examples/workflows.json).

## Limites

Le provider IA est optionnel. Avec `AI_PROVIDER=fallback`, les réponses utilisent la recherche locale dans les FAQ. Une base PostgreSQL joignable est nécessaire pour les conversations, commandes, FAQ et indicateurs.

Les vues de commandes frontend utilisent encore `localStorage` (`zen:orders`), distinct des commandes persistées en PostgreSQL par l’API. Les indicateurs du tableau de bord et les notifications reflètent les commandes backend ; les vues « Mes commandes » et superviseur ne seront pas cohérentes tant qu’elles ne seront pas raccordées aux routes `/api/orders`.
