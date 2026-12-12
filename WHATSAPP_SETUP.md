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
Cocher ce champ dans "Champs du webhook" :
- ✅ messages
Les statuts (envoyé, distribué, lu) arrivent dans ce même champ.


## ÉTAPE E — Connecter le numéro via l'API Whazia

Une fois les tokens et IDs récupérés, appeler votre API :

```bash
curl -X POST https://votre-api.com/api/v1/whatsapp-numbers \
  -H "Authorization: Bearer <votre-jwt>" \
  -H "Content-Type: application/json" \
  -d '{
    "phone_number_id": "123456789012345",
    "waba_id": "987654321098765",
    "access_token": "EAABcde..."
  }'
```

L'API vérifie le token auprès de Meta, abonne l'app aux webhooks du WABA
(si `waba_id` est fourni), puis stocke le token **chiffré** en base.


## ÉTAPE F — Tester l'intégration complète

### Test 1 : Envoyer un message de test
```bash
# Envoyer un message depuis Meta vers votre numéro de test
# Dans la console Meta : WhatsApp → Configuration de l'API
# Section "Envoyer et recevoir des messages"
# Entrez votre numéro personnel → "Envoyer un message"
```

### Test 2 : Vérifier la conversation
```bash
curl https://votre-api.com/api/v1/conversations -H "Authorization: Bearer <votre-jwt>"
```


## Variables .env nécessaires pour cette étape

```env
META_APP_SECRET=abcdef1234567890
META_WEBHOOK_VERIFY_TOKEN=whazia_mon_token_secret_aleatoire
META_API_VERSION=v23.0
```


## Erreurs courantes

| Erreur | Cause | Solution |
|--------|-------|----------|
| 403 sur /webhook | Token de vérification incorrect | Vérifier META_WEBHOOK_VERIFY_TOKEN |
| Message non reçu | Webhook pas subscrit à "messages" | Cocher "messages" dans les champs webhook |
| Error 131030 | Numéro pas dans la liste test Meta | Ajouter le numéro dans Destinataires test |
| Error 100 | Token expiré | Régénérer le token d'accès |
| 200 mais pas de réponse | Agent désactivé, conversation en mode humain, ou numéro non connecté | `GET /api/v1/agent` et `GET /api/v1/conversations` |
| 401 sur POST /webhook | META_APP_SECRET incorrect | Copier l'App Secret de l'app Meta |


## CONNEXION EN UN CLIC DES MARCHANDS (Embedded Signup)

Le bouton « Connecter WhatsApp » de l'espace marchand ouvre la fenêtre officielle
de Meta : le marchand se connecte à Facebook, choisit son entreprise et son numéro,
valide le code SMS. Whazia échange ensuite le code reçu contre un token, abonne
l'app au WABA et enregistre le numéro (PIN aléatoire, chiffré en base). Aucune
saisie d'identifiant. La saisie manuelle reste disponible en « Option avancée ».

Côté Meta (app Whazia) :
1. Facebook Login for Business → Configurations → Créer, à partir du modèle
   « WhatsApp Embedded Signup Configuration With 60 Expiration Token »
   (produits : WhatsApp Cloud API). Copier l'ID de configuration.
2. Facebook Login for Business → Paramètres : activer Client OAuth login,
   Web OAuth login, Enforce HTTPS, Embedded Browser OAuth Login, JavaScript SDK
   login ; ajouter le domaine de Whazia dans « Allowed domains » et
   « Valid OAuth redirect URIs ».
3. Webhooks WhatsApp : abonner aussi le champ « account_update ».
4. Railway : META_ES_CONFIG_ID = l'ID de configuration (META_APP_ID déjà défini).

Tant que l'app n'est pas validée (Tech Provider : vérification d'entreprise,
examen de l'app avec accès avancé à whatsapp_business_management et
whatsapp_business_messaging), seuls les comptes ayant un rôle sur l'app
peuvent utiliser le bouton.


## CONNEXION PAR CODE SMS (méthode affichée aux marchands)

Section 4 de l'espace marchand : pays + numéro → code SMS → validation. Le numéro est
ajouté au WABA de Whazia (POST /{WABA}/phone_numbers avec verified_name = nom de la
boutique), vérifié (request_code / verify_code) puis enregistré (/register, PIN aléatoire
chiffré). Les messages de ce numéro arrivent sur le webhook de Whazia, déjà abonné.

Compte hôte : variables HOST_WABA_ID et HOST_ACCESS_TOKEN (token d'utilisateur système
permanent, autorisations whatsapp_business_management et whatsapp_business_messaging).
Sans elles, Whazia reprend le WABA et le token de son propre numéro (SALES_WHATSAPP_NUMBERS).

Limites Meta : nombre de numéros par portefeuille business (bas tant que l'entreprise
n'est pas vérifiée), nom affiché validé par Meta pour chaque numéro, facturation Meta
sur le compte de Whazia. L'Embedded Signup (POST /api/v1/whatsapp-numbers/embedded-signup)
reste disponible côté API.
