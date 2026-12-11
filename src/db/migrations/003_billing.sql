-- Abonnements, consommation et paiements (montants en XAF, entiers)

-- Un abonnement par marchand. Jamais payé (paid_until NULL) = période d'essai.
-- Les quotas se comptent par cycles de 30 jours à partir de cycle_anchor.
CREATE TABLE subscriptions (
  merchant_id          UUID PRIMARY KEY REFERENCES merchants(id) ON DELETE CASCADE,
  plan                 TEXT NOT NULL DEFAULT 'essentiel',
  trial_ends_at        TIMESTAMPTZ NOT NULL,
  cycle_anchor         TIMESTAMPTZ,
  paid_until           TIMESTAMPTZ,
  overage_billed_until TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Comptes existants : essai de 14 jours à partir de la mise en production.
INSERT INTO subscriptions (merchant_id, trial_ends_at)
SELECT id, now() + interval '14 days' FROM merchants;

-- Une ligne par conversation facturable : un client qui écrit et auquel l'agent
-- répond, par tranche de 24 h (même logique que la fenêtre WhatsApp).
CREATE TABLE usage_events (
  id              BIGSERIAL PRIMARY KEY,
  merchant_id     UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX usage_events_merchant_idx ON usage_events(merchant_id, created_at);
CREATE INDEX usage_events_conversation_idx ON usage_events(conversation_id, created_at DESC);

CREATE TABLE payments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id    UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  reference      TEXT NOT NULL UNIQUE,
  plan           TEXT NOT NULL,
  months         INT  NOT NULL DEFAULT 1,
  plan_amount    INT  NOT NULL,
  overage_units  INT  NOT NULL DEFAULT 0,
  overage_amount INT  NOT NULL DEFAULT 0,
  amount         INT  NOT NULL,
  currency       TEXT NOT NULL DEFAULT 'XAF',
  overage_until  TIMESTAMPTZ,
  provider       TEXT NOT NULL,
  provider_ref   TEXT,
  phone          TEXT,
  operator       TEXT,
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','completed','failed','canceled')),
  failure_reason TEXT,
  note           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at   TIMESTAMPTZ
);
CREATE INDEX payments_merchant_idx ON payments(merchant_id, created_at DESC);
CREATE INDEX payments_status_idx ON payments(status, created_at DESC);
