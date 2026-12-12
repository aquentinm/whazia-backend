-- Réglages de l'application (ex. connexion Gmail de l'adresse de contact).
CREATE TABLE app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- E-mails reçus sur l'adresse de contact et traités par Julie (un seul traitement par e-mail).
CREATE TABLE email_replies (
  gmail_message_id TEXT PRIMARY KEY,
  thread_id        TEXT NOT NULL,
  sender           TEXT,
  subject          TEXT,
  status           TEXT NOT NULL CHECK (status IN ('replied', 'human', 'skipped', 'error')),
  detail           TEXT,
  reply_message_id TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX email_replies_thread_idx ON email_replies (thread_id);
CREATE INDEX email_replies_sender_idx ON email_replies (sender, created_at);
