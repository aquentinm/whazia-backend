# Déploiement Whazia sur Railway
# =====================================================
# Tout en un : PostgreSQL + Redis + Node.js Backend
# =====================================================

## Vue d'ensemble

Sur Railway, on va créer 1 projet avec 3 services :
┌─────────────────────────────────────────┐
│           Projet Whazia                 │
│                                         │
│  ┌──────────┐  ┌───────┐  ┌─────────┐  │
│  │ Node.js  │  │Postgres│  │  Redis  │  │
│  │ Backend  │→ │  DB   │  │  Cache  │  │
│  └──────────┘  └───────┘  └─────────┘  │
└─────────────────────────────────────────┘


## ÉTAPE 1 — Préparer le dépôt GitHub

```bash
# Dans le dossier whazia-backend
git init
git add .
git commit -m "feat: initial commit — Whazia backend v1.0"

# Créer un repo sur github.com/new (Public ou Private)
git remote add origin https://github.com/VOTRE_USERNAME/whazia-backend.git
git branch -M main
git push -u origin main
```


## ÉTAPE 2 — Créer le compte Railway

1. Aller sur https://railway.app
2. "Start a New Project" → "Login with GitHub"
3. Autoriser Railway à accéder à vos repos
4. Plan gratuit : 500h/mois + 1GB RAM (suffisant pour démarrer)


## ÉTAPE 3 — Créer le projet

1. Dashboard Railway → "New Project"
2. Choisir "Deploy from GitHub repo"
3. Sélectionner "whazia-backend"
4. Railway détecte automatiquement Node.js ✅


## ÉTAPE 4 — Ajouter PostgreSQL

1. Dans le projet, cliquer "+ New" → "Database" → "Add PostgreSQL"
2. Railway crée automatiquement une instance PostgreSQL
3. Cliquer sur le service PostgreSQL → onglet "Variables"
4. Copier la valeur de DATABASE_URL (format : postgresql://...)

⚠️ Ne pas modifier cette variable — Railway la gère automatiquement.


## ÉTAPE 5 — Ajouter Redis

1. Cliquer "+ New" → "Database" → "Add Redis"
2. Railway crée l'instance Redis
3. Cliquer sur Redis → onglet "Variables"
4. Copier REDIS_URL (format : redis://...)


## ÉTAPE 6 — Configurer les variables d'environnement

Dans le service Node.js → onglet "Variables" → "RAW Editor",
coller et compléter ce bloc :

```
NODE_ENV=production
PORT=3000

# Copiées automatiquement par Railway (référencer les services)
DATABASE_URL=${{Postgres.DATABASE_URL}}
REDIS_URL=${{Redis.REDIS_URL}}

# JWT — générer des secrets aléatoires forts
JWT_SECRET=REMPLACER_PAR_64_CHARS_ALEATOIRES
REFRESH_TOKEN_SECRET=REMPLACER_PAR_64_CHARS_ALEATOIRES_DIFFERENT
JWT_EXPIRES_IN=15m

# Anthropic
ANTHROPIC_API_KEY=sk-ant-...

# Meta WhatsApp
META_APP_ID=votre_app_id
META_APP_SECRET=votre_app_secret
META_WEBHOOK_VERIFY_TOKEN=whazia_webhook_secret_aleatoire
META_API_VERSION=v19.0

# Stripe
STRIPE_SECRET_KEY=sk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_GROWTH=price_...
STRIPE_PRICE_PRO=price_...

# Email SMTP
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=noreply@whazia.app
SMTP_PASS=votre_mot_de_passe_app

# Frontend
FRONTEND_URL=https://whazia.app
```

### Générer des secrets forts :
```bash
# Dans votre terminal local
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
# Exécuter 2 fois — une pour JWT_SECRET, une pour REFRESH_TOKEN_SECRET
```


## ÉTAPE 7 — Configurer le domaine

1. Service Node.js → onglet "Settings" → "Networking"
2. "Generate Domain" → Railway génère : whazia-backend-production.up.railway.app
3. OU ajouter votre domaine custom : api.whazia.app
   - Ajouter un CNAME chez votre registrar pointant vers Railway
   - Railway génère automatiquement le certificat SSL


## ÉTAPE 8 — Déployer

Railway déploie automatiquement dès que vous poussez sur GitHub.

```bash
# Chaque mise à jour = redéploiement automatique
git add .
git commit -m "fix: update config"
git push
# → Railway redéploie en ~2 minutes
```

Suivre les logs en temps réel dans Railway → onglet "Deployments" → "View Logs"

Les logs de démarrage attendus :
```
✅ PostgreSQL connecté
✅ Migrations terminées
✅ Redis connecté
✅ Tâches planifiées activées
🚀 Whazia API démarré — port 3000
```


## ÉTAPE 9 — Vérifier le déploiement

```bash
# Tester le health check
curl https://whazia-backend-production.up.railway.app/health
# → {"status":"ok","timestamp":"...","version":"1.0.0"}

# Tester l'inscription
curl -X POST https://whazia-backend-production.up.railway.app/api/v1/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Test Boutique","email":"test@test.cd","password":"secret123"}'
```


## ÉTAPE 10 — Configurer les webhooks en production

### WhatsApp (Meta)
URL webhook à donner à Meta :
→ https://whazia-backend-production.up.railway.app/api/v1/webhook/whatsapp

### Stripe
URL webhook à donner à Stripe :
→ https://whazia-backend-production.up.railway.app/api/v1/billing/webhook


## Tarifs Railway estimés

| Service      | Ressources       | Coût/mois |
|--------------|------------------|-----------|
| Node.js      | 512MB RAM, 1vCPU | ~5$       |
| PostgreSQL   | 1GB stockage     | ~5$       |
| Redis        | 256MB            | ~3$       |
| **TOTAL**    |                  | **~13$/mois** |

Plan gratuit disponible : 500h de compute/mois (suffisant pour tester).
Passer en payant uniquement quand vous avez vos premiers clients.


## Commandes Railway CLI (optionnel)

```bash
# Installer Railway CLI
npm install -g @railway/cli

# Se connecter
railway login

# Lier le projet local
railway link

# Voir les logs en direct
railway logs

# Ouvrir une console PostgreSQL
railway connect Postgres

# Lancer localement avec les variables Railway
railway run npm run dev
```


## En cas de problème

### L'application ne démarre pas
→ Vérifier "Deployments" → "View Logs" pour l'erreur exacte
→ Cause fréquente : variable d'environnement manquante

### Erreur de connexion PostgreSQL
→ Vérifier que DATABASE_URL référence bien ${{Postgres.DATABASE_URL}}
→ Railway injecte automatiquement cette variable

### Les migrations échouent
→ Aller dans Railway → PostgreSQL → "Query" → exécuter manuellement le SQL

### Le webhook WhatsApp ne reçoit rien
→ Vérifier que le domaine Railway est bien configuré dans la console Meta
→ S'assurer que META_WEBHOOK_VERIFY_TOKEN correspond exactement
