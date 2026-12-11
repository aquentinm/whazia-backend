# Déploiement Whazia sur Railway
# =====================================================
# Tout en un : PostgreSQL + Node.js Backend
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


## ÉTAPE 5 — (Redis : pas nécessaire pour le MVP)

Le MVP tourne sur une seule instance sans Redis. Redis deviendra utile
quand on passera à plusieurs instances (verrous de conversation partagés).


## ÉTAPE 6 — Configurer les variables d'environnement

Dans le service Node.js → onglet "Variables" → "RAW Editor",
coller et compléter ce bloc :

```
NODE_ENV=production
DATABASE_URL=${{Postgres.DATABASE_URL}}

# Secrets — générer des valeurs aléatoires (voir ci-dessous)
JWT_SECRET=REMPLACER_PAR_64_CHARS_ALEATOIRES
ENCRYPTION_KEY=REMPLACER_PAR_64_CHARS_HEX
CORS_ORIGIN=https://app.whazia.app

# Anthropic
ANTHROPIC_API_KEY=sk-ant-...

# Meta WhatsApp
META_APP_SECRET=votre_app_secret
META_WEBHOOK_VERIFY_TOKEN=whazia_webhook_secret_aleatoire
```

### Générer des secrets forts :
```bash
# Dans votre terminal local
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # → ENCRYPTION_KEY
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

Au démarrage, l'API applique automatiquement les migrations SQL puis écoute sur le port fourni par Railway.


## ÉTAPE 9 — Vérifier le déploiement

```bash
# Tester le health check
curl https://whazia-backend-production.up.railway.app/health
# → {"status":"ok"}

# Tester l'inscription
curl -X POST https://whazia-backend-production.up.railway.app/api/v1/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Test Boutique","email":"test@test.cd","password":"secret123"}'
```


## ÉTAPE 10 — Configurer les webhooks en production

### WhatsApp (Meta)
URL webhook à donner à Meta :
→ https://whazia-backend-production.up.railway.app/api/v1/webhook/whatsapp



## Tarifs Railway estimés

| Service      | Ressources       | Coût/mois |
|--------------|------------------|-----------|
| Node.js      | 512MB RAM, 1vCPU | ~5$       |
| PostgreSQL   | 1GB stockage     | ~5$       |
| **TOTAL**    |                  | **~10$/mois** |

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
