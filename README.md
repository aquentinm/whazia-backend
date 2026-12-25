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
- `/admin` : administration (paiements en attente, activation manuelle). Protégée par `ADMIN_TOKEN`.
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
| GET | `/api/v1/billing` | Abonnement, consommation, formules, paiement en attente |
| POST | `/api/v1/billing/checkout` | Payer une formule (`plan`, `months`, `phone`, `operator`) |
| GET | `/api/v1/billing/payments[/:id]` | Historique / statut d'un paiement |
| GET / POST | `/api/v1/webhook/whatsapp` | Webhook Meta |
| POST | `/api/v1/payments/callback/chariow` | Pulse Chariow (signature vérifiée, vente relue auprès de l'API) |
| POST | `/api/v1/payments/callback/pawapay` | Callback pawaPay (statut relu auprès de l'API) |
| GET / POST | `/api/v1/admin/...` | Admin (`Authorization: Bearer ADMIN_TOKEN`) : `merchants`, `payments`, `payments/:id/confirm`, `payments/:id/reject`, `merchants/:id/activate` |

## Abonnements

| Formule | Prix / mois | Conversations incluses |
|---|---|---|
| Starter | 11 900 FCFA | 100 |
| Business | 34 900 FCFA | 300 |

Prix, quotas et liens GoesPay : `src/services/billing-plans.js`. Les formules retirées de la vente (`LEGACY_PLANS`) gardent leur quota jusqu'à la fin de la période payée.

- **Conversation facturable** : un client à qui l'agent répond, comptée une fois par tranche de 24 h.
- **Essai** : `TRIAL_DAYS` jours (3) et `TRIAL_CONVERSATIONS` conversations (50), sans moyen de paiement. Ensuite l'agent se met en pause ; les messages restent visibles et le marchand peut répondre lui-même.
- **Rappels** : 24 h avant la fin de l'essai et 24 h avant l'échéance de l'abonnement, un email est envoyé au marchand (via Resend : `RESEND_API_KEY`, `MAIL_FROM`) et un bandeau rouge s'affiche dans son espace. Un seul rappel par échéance (table `billing_reminders`).
- **Dépassement** : l'agent ne s'arrête pas. Chaque conversation au-delà du quota coûte `OVERAGE_PRICE` (50 FCFA) et s'ajoute au renouvellement suivant. Alertes à 80 % et 100 % dans l'espace marchand.
- **Cycles** de 30 jours. Échéance dépassée : sursis de `GRACE_DAYS` jours (3), puis pause de l'agent.
- **Paiement** (`src/services/payments/`) : interface commune, deux prestataires.
  - `goespay` (par défaut) : un bouton « Payer » par formule ouvre son lien GoesPay (montant fixe, 1 mois ; le dépassement éventuel reste dû à part). GoesPay ne publie ni API ni webhook. Le marchand envoie donc la capture de son reçu. Une voie par e-mail est prête mais coupée (`GOESPAY_DEPOSITS_ARE_SALES`, `src/services/payment-notices.js`) : elle rapproche les e-mails « Deposit successfully completed », authentifiés par DKIM, des paiements en attente ; rien ne prouve encore que ces dépôts correspondent à des ventes par lien. Le filtre de transfert doit viser cet objet exact, car GoesPay envoie ses codes de connexion depuis la même adresse. Sans cette voie : après avoir payé, le marchand envoie la capture de son reçu. Le modèle la lit, puis des règles fixes comparent montant, devise, date, bénéficiaire et référence (jamais utilisée). Tout concorde : abonnement activé, limité à `PROBATION_QUOTA_PERCENT` % du quota pendant `PROBATION_DAYS` jours, avec alerte par e-mail ; l'admin valide ou annule dans `/admin`, et sans action le plafond se lève seul à la fin du délai. Sinon : l'admin décide dans `/admin` ; un bénéficiaire inconnu est accepté pour les reçus suivants dès qu'un premier paiement est confirmé. Réglages : `RECEIPT_AUTO_ACTIVATE`, `RECEIPT_PAYEES`, `RECEIPT_DAILY_LIMIT`.
  - `chariow` (recommandé dès que le compte est prêt) : un bouton « Payer » par formule crée une page de paiement Chariow propre au marchand (`custom_metadata` = paiement Whazia). À la vente, Chariow envoie un Pulse signé (`x-chariow-signature`, HMAC-SHA256) à `/api/v1/payments/callback/chariow` ; Whazia relit la vente via `GET /v1/sales/:id` et **active l'abonnement automatiquement**. Whazia retrouve seul les produits : publiés, de type « Licence », au prix exact de la formule, avec « Starter » ou « Business » dans le nom. Sinon, la formule passe par son lien GoesPay. Les ventes sont aussi relues toutes les 2 minutes, au cas où un Pulse se perdrait. Variables : `CHARIOW_API_KEY` (droits `products.read`, `sales.read`, `checkout.write`), `CHARIOW_PULSE_SECRET`, `APP_URL` ; facultatif : `CHARIOW_PRODUCT_STARTER|BUSINESS`.
  - `manual` : le marchand envoie l'argent par MTN MoMo / Airtel Money au numéro `MANUAL_PAYMENT_*` avec une référence `WZ-XXXXXX` ; l'admin confirme dans `/admin`.
  - `openpay` : même parcours avec OpenPay (openpay.cg), MTN et Airtel Congo : `OPENPAY_API_KEY`, callback `/api/v1/payments/callback/openpay`. Statut, montant et identifiant relus via `GET /transaction/status/:reference`, relance chaque minute si le callback se perd.
  - `pawapay` : demande de paiement envoyée directement sur le téléphone du client (MTN `MTN_MOMO_COG`, Airtel `AIRTEL_COG`). Le callback n'est jamais cru sur parole : le statut est relu via `GET /v2/deposits/:id`. Passer en production : `PAWAPAY_BASE_URL=https://api.pawapay.io` et le jeton de production.

## Hors MVP (prochaines étapes)

- Suivi des conversations dans l'espace marchand.
- Notification du marchand lors d'une escalade (email/WhatsApp).
- Embedded Signup Meta (connexion du numéro en un clic au lieu du token manuel).
- Messages modèles (templates) pour recontacter un client après 24 h.
- Recherche dans le catalogue pour les boutiques de plus de 300 produits, file de traitement (Redis) pour plusieurs instances.
