> ⚠️ **Hors MVP.** La facturation n'est pas encore implémentée dans le code. Stripe n'ouvre pas de compte marchand en RDC ni en zone CEMAC : le moyen de paiement (Stripe via une société étrangère, CinetPay, Flutterwave, Mobile Money…) reste à décider.

# Guide de configuration Stripe
# =====================================================
# Étape 5 — Facturation & abonnements
# =====================================================

## ÉTAPE A — Créer le compte Stripe

1. Aller sur https://stripe.com et créer un compte
2. Activer le compte (vérification email + informations bancaires)
3. En mode TEST pour commencer (bascule en haut à gauche)


## ÉTAPE B — Créer les produits et prix

Dans Stripe Dashboard → Catalogue de produits :

### Plan Croissance (25 000 XAF/mois)
1. Créer un produit : "Whazia Croissance"
2. Ajouter un prix :
   - Modèle : Récurrent
   - Montant : 25 000
   - Devise : XAF (ou USD/EUR si XAF non supporté)
   - Intervalle : Mensuel
3. Copier le Price ID (ex: price_1Abc...) → STRIPE_PRICE_GROWTH dans .env

### Plan Pro (65 000 XAF/mois)
1. Créer un produit : "Whazia Pro"
2. Ajouter un prix similaire → 65 000 XAF/mois
3. Copier le Price ID → STRIPE_PRICE_PRO dans .env


## ÉTAPE C — Récupérer les clés API

Dashboard Stripe → Développeurs → Clés API :
- Clé secrète (sk_test_...) → STRIPE_SECRET_KEY dans .env
- Clé publiable (pk_test_...) → à utiliser côté frontend


## ÉTAPE D — Configurer le Webhook Stripe

### En développement avec Stripe CLI :
```bash
# Installer Stripe CLI
npm install -g @stripe/stripe-cli

# Se connecter
stripe login

# Écouter les webhooks et les relayer vers votre API locale
stripe listen --forward-to http://localhost:3000/api/v1/billing/webhook

# Stripe affiche un webhook signing secret (whsec_...)
# → STRIPE_WEBHOOK_SECRET dans votre .env
```

### En production :
1. Dashboard Stripe → Développeurs → Webhooks
2. Ajouter un endpoint :
   - URL : https://votre-api.com/api/v1/billing/webhook
   - Événements à écouter :
     ✅ checkout.session.completed
     ✅ invoice.paid
     ✅ invoice.payment_failed
     ✅ customer.subscription.deleted
     ✅ customer.subscription.updated
     ✅ customer.subscription.trial_will_end
3. Révéler le Signing Secret → STRIPE_WEBHOOK_SECRET


## ÉTAPE E — Tester le flux complet

### Variables .env à remplir
```env
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_GROWTH=price_...
STRIPE_PRICE_PRO=price_...
```

### Test 1 : Créer une session checkout
```bash
curl -X POST http://localhost:3000/api/v1/billing/checkout \
  -H "Authorization: Bearer <jwt>" \
  -H "Content-Type: application/json" \
  -d '{"plan":"growth"}'
# → retourne { url: "https://checkout.stripe.com/..." }
```

### Test 2 : Cartes de test Stripe
```
Paiement réussi   : 4242 4242 4242 4242
Paiement refusé   : 4000 0000 0000 0002
3D Secure requis  : 4000 0025 0000 3155
Date exp.         : n'importe quelle date future
CVC               : n'importe quel nombre à 3 chiffres
```

### Test 3 : Déclencher des événements manuellement
```bash
# Simuler un paiement réussi
stripe trigger checkout.session.completed

# Simuler un échec de paiement
stripe trigger invoice.payment_failed

# Simuler une annulation
stripe trigger customer.subscription.deleted
```

### Test 4 : Vérifier la mise à jour en BDD
```sql
SELECT m.name, m.plan, s.status, s.messages_limit, s.stripe_customer_id
FROM merchants m
JOIN subscriptions s ON s.merchant_id = m.id
ORDER BY m.created_at DESC
LIMIT 5;
```


## ÉTAPE F — Portail client (gérer son abonnement)

```bash
# Activer le portail client dans Stripe Dashboard
# → Paramètres → Portail client → Activer

curl -X POST http://localhost:3000/api/v1/billing/portal \
  -H "Authorization: Bearer <jwt>"
# → retourne { url: "https://billing.stripe.com/..." }
# Le marchand peut annuler, modifier ou voir ses factures
```


## Plans tarifaires

| Plan     | Prix/mois  | Messages | Produits | Agents |
|----------|------------|----------|----------|--------|
| Starter  | Gratuit    | 500      | 50       | 1      |
| Croissance| 25 000 XAF| 5 000    | 500      | 1      |
| Pro      | 65 000 XAF | Illimité | Illimité | 3      |

Note : Si Stripe ne supporte pas XAF dans votre région,
utiliser USD (15$/mois Growth, 40$/mois Pro) et convertir à l'affichage.
