-- Essai de 3 jours au plus, compté depuis l'inscription : corrige les essais
-- créés avec une durée plus longue (ancienne variable TRIAL_DAYS).
UPDATE subscriptions SET trial_ends_at = created_at + interval '3 days', updated_at = now()
WHERE paid_until IS NULL AND trial_ends_at > created_at + interval '3 days';
