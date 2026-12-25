-- Capture du reçu envoyée par le marchand (GoesPay, Mobile Money manuel).
-- proof_status : accepted = abonnement activé d'après la capture, à contrôler ;
-- review = à vérifier par l'équipe ; verified = argent reçu ; revoked = activation annulée.
ALTER TABLE payments
  ADD COLUMN proof_status    TEXT CHECK (proof_status IN ('accepted','review','verified','revoked')),
  ADD COLUMN proof_ref       TEXT,
  ADD COLUMN proof_hash      TEXT,
  ADD COLUMN proof_data      JSONB,
  ADD COLUMN proof_reasons   TEXT[],
  ADD COLUMN proof_image     BYTEA,
  ADD COLUMN proof_mime      TEXT,
  ADD COLUMN proof_at        TIMESTAMPTZ,
  ADD COLUMN proof_attempts  INT NOT NULL DEFAULT 0,
  ADD COLUMN probation_until TIMESTAMPTZ,
  ADD COLUMN previous_sub    JSONB;
-- Un même reçu ne peut activer qu'un seul abonnement, même pour deux envois simultanés.
CREATE UNIQUE INDEX payments_proof_ref_idx ON payments(proof_ref) WHERE proof_status IN ('accepted','verified','revoked');
CREATE UNIQUE INDEX payments_proof_hash_idx ON payments(proof_hash) WHERE proof_status IN ('accepted','verified','revoked');
