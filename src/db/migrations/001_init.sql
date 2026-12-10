-- Whazia — schéma initial (multi-tenant : toutes les données métier portent merchant_id)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE merchants (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  sector        TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Un agent IA par marchand
CREATE TABLE agents (
  merchant_id         UUID PRIMARY KEY REFERENCES merchants(id) ON DELETE CASCADE,
  name                TEXT NOT NULL DEFAULT 'Assistant',
  enabled             BOOLEAN NOT NULL DEFAULT true,
  language            TEXT NOT NULL DEFAULT 'fr',
  tone                TEXT NOT NULL DEFAULT 'chaleureux et professionnel',
  instructions        TEXT NOT NULL DEFAULT '',
  escalation_keywords TEXT[] NOT NULL DEFAULT ARRAY['humain','conseiller','réclamation','remboursement'],
  handoff_message     TEXT NOT NULL DEFAULT 'Je transmets votre demande à un conseiller, il vous répond au plus vite.',
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Base de connaissances : FAQ, politiques (livraison, retours…), infos boutique
CREATE TABLE knowledge_items (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX knowledge_items_merchant_idx ON knowledge_items(merchant_id);

CREATE TABLE products (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price       NUMERIC(14,2),
  currency    TEXT NOT NULL DEFAULT 'XAF',
  in_stock    BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX products_merchant_idx ON products(merchant_id);

-- Numéros WhatsApp Cloud API connectés (le token Meta est chiffré au repos)
CREATE TABLE whatsapp_numbers (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id            UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  phone_number_id        TEXT NOT NULL UNIQUE,
  waba_id                TEXT,
  display_phone_number   TEXT,
  access_token_encrypted TEXT NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX whatsapp_numbers_merchant_idx ON whatsapp_numbers(merchant_id);

-- status : ai (l'agent répond) | human (un humain a la main) | resolved
CREATE TABLE conversations (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id        UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  whatsapp_number_id UUID NOT NULL REFERENCES whatsapp_numbers(id) ON DELETE CASCADE,
  customer_wa_id     TEXT NOT NULL,
  customer_name      TEXT,
  status             TEXT NOT NULL DEFAULT 'ai' CHECK (status IN ('ai','human','resolved')),
  escalation_reason  TEXT,
  last_message_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (whatsapp_number_id, customer_wa_id)
);
CREATE INDEX conversations_merchant_idx ON conversations(merchant_id, last_message_at DESC);

-- sender : customer | ai | human | system
CREATE TABLE messages (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  merchant_id     UUID NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  sender          TEXT NOT NULL CHECK (sender IN ('customer','ai','human','system')),
  type            TEXT NOT NULL DEFAULT 'text',
  body            TEXT NOT NULL,
  wa_message_id   TEXT UNIQUE,      -- déduplication des webhooks Meta (renvois)
  delivery_status TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_idx ON messages(conversation_id, created_at);
