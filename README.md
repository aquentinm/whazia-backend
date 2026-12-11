# Whazia Backend

API d'un SaaS qui branche un **agent IA (Claude)** sur le numéro **WhatsApp Business** d'un e-commerçant ou d'une PME pour gérer son service client automatiquement, avec reprise par un humain quand c'est nécessaire.

## Fonctionnement

```
Client WhatsApp ──► Meta Cloud API ──► POST /api/v1/webhook/whatsapp (signature vérifiée)
                                              │
                         numéro → marchand (multi-tenant)
                                              │
              conversation en mode « ai » ?  ─┤─ non → message stocké, un humain répondra
                                              │
              mot-clé d'escalade ? ── oui ──► transfert humain + message d'attente
                                              │
                 Claude (prompt = consignes + FAQ + catalogue du marchand)
                       │                                   │
                 réponse texte                     outil escalate_to_human
                       ▼                                   ▼
               envoyée au client                 mode « human » : l'IA se tait
```

- **Multi-tenant** : chaque ressource porte `merchant_id` ; toutes les requêtes sont filtrées par le marchand du JWT.
- **Escalade** : mot-clé configurable, décision de l'IA (réclamation, info manquante, paiement…), erreur ou refus de l'IA, ou reprise manuelle par un conseiller. `POST /conversations/:id/handback` rend la main à l'IA.
- **Sécurité** : signature `X-Hub-Signature-256` vérifiée, tokens Meta chiffrés (AES-256-GCM), mots de passe bcrypt, webhooks dédupliqués.
- **Fenêtre 24 h WhatsApp** : un conseiller ne peut écrire librement que dans les 24 h suivant le dernier message du client (sinon 409).

## Pages web

- `/` : espace marchand (inscription, connexion du numéro WhatsApp, consignes de l'agent, FAQ, catalogue).
- `/privacy` : politique de confidentialité publique, à donner à Meta (URL de confidentialité, et `/privacy#suppression` pour la suppression des données). Renseigner `CONTACT_EMAIL`.

## Stack

Node.js 20+, Express 5, PostgreSQL, SDK Anthropic (`claude-opus-5-5` par défaut, effort `low`, cache du prompt, repli automatique si refus), WhatsApp Cloud API. Déploiement : Railway (voir `RAILWAY_DEPLOY.md`).

## Démarrer en local

```bash
npm install
cp .env.example .env        # remplir les valeurs
createdb whazia_db
npm run dev                 # applique les migrations puis lance l'API sur :3000
```

Tests (PostgreSQL requis, base dédiée) :

```bash
createdb whazia_test
TEST_DATABASE_URL=postgresql://postgres@localhost:5432/whazia_test npm test
```

Connexion d'un numéro WhatsApp : voir `WHATSAPP_SETUP.md`.

## API

Toutes les routes sauf `auth` et `webhook` exigent `Authorization: Bearer <jwt>`.

| Méthode | Route | Rôle |
|---|---|---|
| POST | `/api/v1/auth/register` | Créer un compte marchand (crée aussi son agent) |
| POST | `/api/v1/auth/login` | Connexion → JWT |
| GET | `/api/v1/auth/me` | Profil |
| GET / PATCH | `/api/v1/agent` | Nom, ton, langue, consignes, mots-clés d'escalade, message de transfert, activation |
| GET / POST / PATCH / DELETE | `/api/v1/knowledge[/:id]` | Base de connaissances (FAQ, livraison, retours, horaires…) |
| GET / POST / PATCH / DELETE | `/api/v1/products[/:id]` | Catalogue (nom, prix, devise, stock) |
| GET / POST / DELETE | `/api/v1/whatsapp-numbers[/:id]` | Connecter un numéro Cloud API |
| GET | `/api/v1/conversations?status=&limit=&before=` | Liste (dernier message inclus) |
| GET | `/api/v1/conversations/stats` | Statistiques du tableau de bord |
| GET | `/api/v1/conversations/:id` | Détail + historique |
| POST | `/api/v1/conversations/:id/messages` | Réponse d'un conseiller (prend la main) |
| POST | `/api/v1/conversations/:id/escalate` · `/handback` · `/resolve` | Changer de mode |
| GET / POST | `/api/v1/webhook/whatsapp` | Webhook Meta |

## Hors MVP (prochaines étapes)

- Suivi des conversations dans l'espace marchand.
- Facturation : moyen de paiement à choisir (voir `STRIPE_SETUP.md`).
- Notification du marchand lors d'une escalade (email/WhatsApp).
- Embedded Signup Meta (connexion du numéro en un clic au lieu du token manuel).
- Messages modèles (templates) pour recontacter un client après 24 h.
- Recherche dans le catalogue pour les boutiques de plus de 300 produits, file de traitement (Redis) pour plusieurs instances.
