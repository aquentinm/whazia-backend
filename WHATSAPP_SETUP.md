# Guide de connexion Meta WhatsApp Business API
# =====================================================
# Étape 3 — Configuration complète en 6 étapes
# =====================================================

## ÉTAPE A — Créer l'application Meta

1. Aller sur https://developers.facebook.com
2. Cliquer "Mes applications" → "Créer une application"
3. Type : "Business" → Suivant
4. Remplir : Nom de l'app (ex: "Whazia"), Email, Compte Business
5. Une fois créée, aller dans "Tableau de bord" et noter :
   - App ID         → META_APP_ID dans votre .env
   - App Secret     → META_APP_SECRET dans votre .env


## ÉTAPE B — Ajouter WhatsApp à l'application

1. Dans le menu gauche : "Produits" → "+" → "WhatsApp" → Configurer
2. Vous arrivez sur "Configuration de l'API WhatsApp"
3. Dans "Numéros de téléphone" → Ajouter un numéro de production
   OU utiliser le numéro de test fourni par Meta (pour le dev)
4. Copier :
   - Phone Number ID → à stocker en BDD (table whatsapp_numbers)
   - WhatsApp Business Account ID (WABA ID)


## ÉTAPE C — Générer le token d'accès

### Pour le développement (token temporaire 24h) :
1. Aller dans WhatsApp → Configuration de l'API
2. Section "Token d'accès temporaire" → Copier le token
3. Ce token expire toutes les 24h — bon pour les tests

### Pour la production (token permanent) :
1. Aller dans Paramètres → Avancé → Token d'accès système
2. Créer un "Utilisateur système" dans votre Business Manager
3. Accorder les permissions : whatsapp_business_messaging, whatsapp_business_management
4. Générer un token permanent (ne jamais l'exposer côté client)


## ÉTAPE D — Configurer le Webhook

### 1. Exposer votre backend localement (développement)
```bash
# Installer ngrok
npm install -g ngrok

# Exposer le port 3000
ngrok http 3000

# Vous obtenez une URL comme :
# https://abc123.ngrok-free.app
```

### 2. Dans la console Meta
1. Aller dans WhatsApp → Configuration → Webhooks
2. URL de rappel : https://votre-domaine.com/api/v1/webhook/whatsapp
   (ou l'URL ngrok pour le dev)
3. Token de vérification : la valeur de META_WEBHOOK_VERIFY_TOKEN dans votre .env
4. Cliquer "Vérifier et enregistrer"
5. Si succès : votre backend a répondu au GET avec le challenge ✅

### 3. Souscrire aux événements
Cocher UNIQUEMENT ces champs dans "Champs du webhook" :
- ✅ messages
- ✅ message_deliveries  
- ✅ message_reads
Ne pas cocher les autres (inutiles et coûteux en quota)


## ÉTAPE E — Connecter le numéro via l'API Whazia

Une fois les tokens et IDs récupérés, appeler votre API :

```bash
curl -X POST https://votre-api.com/api/v1/merchants/whatsapp \
  -H "Authorization: Bearer <votre-jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "phone_number": "+243810000001",
    "phone_number_id": "123456789012345",
    "waba_id": "987654321098765",
    "access_token": "EAABcde..."
  }'
```

Cela enregistre le numéro en base et l'active.


## ÉTAPE F — Tester l'intégration complète

### Test 1 : Envoyer un message de test
```bash
# Envoyer un message depuis Meta vers votre numéro de test
# Dans la console Meta : WhatsApp → Configuration de l'API
# Section "Envoyer et recevoir des messages"
# Entrez votre numéro personnel → "Envoyer un message"
```

### Test 2 : Vérifier les logs
```bash
tail -f logs/combined.log
# Vous devriez voir :
# [INFO] Message envoyé à 243810000001 via 123456789012345
# [INFO] Agent IA [merchant:uuid] — 342 tokens utilisés
```

### Test 3 : Vérifier en BDD
```sql
-- Vérifier qu'une conversation a été créée
SELECT * FROM conversations ORDER BY created_at DESC LIMIT 5;

-- Vérifier les messages
SELECT role, content, source, sent_at 
FROM messages 
ORDER BY sent_at DESC 
LIMIT 10;
```


## Variables .env nécessaires pour cette étape

```env
META_APP_ID=123456789
META_APP_SECRET=abcdef1234567890
META_WEBHOOK_VERIFY_TOKEN=whazia_mon_token_secret_aleatoire
META_API_VERSION=v19.0
```


## Erreurs courantes

| Erreur | Cause | Solution |
|--------|-------|----------|
| 403 sur /webhook | Token de vérification incorrect | Vérifier META_WEBHOOK_VERIFY_TOKEN |
| Message non reçu | Webhook pas subscrit à "messages" | Cocher "messages" dans les champs webhook |
| Error 131030 | Numéro pas dans la liste test Meta | Ajouter le numéro dans Destinataires test |
| Error 100 | Token expiré | Régénérer le token d'accès |
| 200 mais pas de réponse | Quota dépassé ou agent désactivé | Vérifier subscriptions.messages_used |
