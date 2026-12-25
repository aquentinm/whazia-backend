-- Notifications d'encaissement reçues par e-mail (GoesPay), rapprochées des paiements en attente.
CREATE TABLE payment_notices (
  gmail_message_id TEXT PRIMARY KEY,
  status           TEXT NOT NULL CHECK (status IN ('matched','unmatched','ignored','unauthenticated')),
  detail           TEXT,
  amount           INT,
  reference        TEXT,
  received_at      TIMESTAMPTZ NOT NULL,
  payment_id       UUID REFERENCES payments(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Une même transaction, même annoncée deux fois, n'active qu'un abonnement.
CREATE UNIQUE INDEX payment_notices_ref_idx ON payment_notices(reference) WHERE status = 'matched' AND reference IS NOT NULL;
