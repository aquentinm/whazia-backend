# Whazia Backend API

Backend Node.js/Express pour la plateforme Whazia — agents IA WhatsApp pour e-commerçants.

## Stack technique

| Composant     | Technologie          |
|---------------|----------------------|
| Runtime       | Node.js 18+          |
| Framework     | Express 4            |
| Base données  | PostgreSQL 15        |
| Cache/Sessions| Redis 7              |
| IA            | Anthropic Claude API |
| WhatsApp      | Meta Cloud API       |
| Paiements     | Stripe               |
| Auth          | JWT (jsonwebtoken)   |

## Structure du projet

```
whazia-backend/
├── src/
│   ├── index.js                  # Point d'entrée
│   ├── app.js                    # Config Express + middlewares
│   ├── config/
│   │   ├── database.js           # Pool PostgreSQL
│   │   └── redis.js              # Client Redis
│   ├── controllers/
│   │   ├── auth.controller.js    # Inscription, connexion, profil
│   │   └── conversation.controller.js
│   ├── middleware/
│   │   ├── auth.middleware.js    # Vérification JWT
│   │   └── validate.middleware.js
│   ├── routes/
│   │   ├── auth.routes.js
│   │   ├── agent.routes.js
│   │   ├── product.routes.js
│   │   ├── merchant.routes.js
│   │   ├── conversation.routes.js
│   │   ├── webhook.routes.js     # Webhook Meta WhatsApp
│   │   └── billing.routes.js     # Stripe
│   ├── services/
│   │   └── agent.service.js      # Logique IA (cœur du système)
│   └── utils/
│       └── logger.js             # Winston
├── tests/
├── logs/
├── .env.example
└── package.json
```

## Installation

### 1. Prérequis

```bash
node --version   # >= 18.0.0
psql --version   # >= 15
redis-cli ping   # PONG
```

### 2. Cloner et installer

```bash
git clone https://github.com/votre-org/whazia-backend.git
cd whazia-backend
npm install
```

### 3. Variables d'environnement

```bash
cp .env.example .env
# Éditer .env avec vos clés
```

### 4. Créer la base de données

```bash
psql -U postgres -c "CREATE DATABASE whazia_db;"
psql -U postgres -d whazia_db -f ../whazia_database.sql
```

### 5. Lancer en développement

```bash
npm run dev
# → API disponible sur http://localhost:3000
```

## Endpoints API

### Authentification
```
POST   /api/v1/auth/register      Créer un compte marchand
POST   /api/v1/auth/login         Connexion (retourne JWT)
GET    /api/v1/auth/me            Profil du marchand connecté
PUT    /api/v1/auth/me            Mettre à jour le profil
PUT    /api/v1/auth/me/password   Changer le mot de passe
```

### Agent IA
```
GET    /api/v1/agents             Récupérer l'agent
PUT    /api/v1/agents             Mettre à jour l'agent
PATCH  /api/v1/agents/toggle      Activer / désactiver
```

### Produits
```
GET    /api/v1/products           Liste du catalogue
POST   /api/v1/products           Ajouter un produit
PUT    /api/v1/products/:id       Modifier un produit
DELETE /api/v1/products/:id       Supprimer un produit
```

### Conversations
```
GET    /api/v1/conversations/stats         Statistiques dashboard
GET    /api/v1/conversations               Liste des conversations
GET    /api/v1/conversations/:id           Détail + messages
POST   /api/v1/conversations/:id/send     Envoyer (mode humain)
PATCH  /api/v1/conversations/:id/escalate Escalader
PATCH  /api/v1/conversations/:id/resolve  Résoudre
```

### WhatsApp (Étape 3)
```
GET    /api/v1/webhook/whatsapp   Vérification webhook Meta
POST   /api/v1/webhook/whatsapp   Réception messages entrants
POST   /api/v1/merchants/whatsapp Connecter un numéro
GET    /api/v1/merchants/whatsapp Numéros connectés
```

### Facturation
```
POST   /api/v1/billing/checkout   Créer session paiement Stripe
POST   /api/v1/billing/portal     Portail client Stripe
GET    /api/v1/billing/status     Statut de l'abonnement
POST   /api/v1/billing/webhook    Webhook Stripe (événements)
```

## Authentification

Toutes les routes protégées nécessitent le header :
```
Authorization: Bearer <jwt_token>
```

## Exemple d'utilisation

```bash
# 1. Créer un compte
curl -X POST http://localhost:3000/api/v1/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Ma Boutique","email":"test@boutique.cd","password":"secret123","sector":"Mode"}'

# 2. Se connecter
curl -X POST http://localhost:3000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"test@boutique.cd","password":"secret123"}'
# → retourne { token: "eyJ..." }

# 3. Ajouter un produit
curl -X POST http://localhost:3000/api/v1/products \
  -H "Authorization: Bearer eyJ..." \
  -H "Content-Type: application/json" \
  -d '{"name":"Robe wax","price":25000,"currency":"CDF","in_stock":true}'

# 4. Vérifier les stats
curl http://localhost:3000/api/v1/conversations/stats \
  -H "Authorization: Bearer eyJ..."
```

## Prochaine étape

**Étape 3 — Connexion WhatsApp Business** : compléter `webhook.routes.js`
avec la réception et le traitement des messages entrants via Meta Cloud API.
