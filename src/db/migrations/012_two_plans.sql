-- Deux formules en vente : Starter et Business, avec de nouveaux prix et quotas.
-- Les abonnements et paiements antérieurs gardent les conditions d'origine.
UPDATE subscriptions SET plan = plan || '_2026', updated_at = now()
WHERE plan IN ('starter', 'business') AND paid_until IS NOT NULL;
UPDATE payments SET plan = plan || '_2026' WHERE plan IN ('starter', 'business');
ALTER TABLE subscriptions ALTER COLUMN plan SET DEFAULT 'starter';
