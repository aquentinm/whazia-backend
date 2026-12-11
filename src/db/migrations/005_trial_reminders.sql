-- Essai ramené à 3 jours : les essais en cours se terminent au plus tard dans 3 jours.
UPDATE subscriptions SET trial_ends_at = LEAST(trial_ends_at, now() + interval '3 days'), updated_at = now()
WHERE paid_until IS NULL;

-- Rappels envoyés (un seul par échéance) : fin d'essai ou fin de période payée.
CREATE TABLE billing_reminders (
  merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('trial_end', 'renewal')),
  due_at      TIMESTAMPTZ NOT NULL,
  channel     TEXT,
  sent_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, kind, due_at)
);
