-- Connexion par code SMS : une demande en attente (numéro hébergé dont le code n'a
-- pas encore été saisi) ne réserve plus le numéro. Seuls les numéros actifs sont
-- uniques ; plusieurs marchands peuvent avoir une demande en attente pour le même
-- numéro, et c'est le code SMS (reçu par le seul propriétaire) qui tranche.
ALTER TABLE whatsapp_numbers DROP CONSTRAINT IF EXISTS whatsapp_numbers_phone_number_id_key;
CREATE UNIQUE INDEX whatsapp_numbers_active_phone_idx ON whatsapp_numbers (phone_number_id)
  WHERE NOT (connected_via = 'hosted' AND pin_encrypted IS NULL);
CREATE UNIQUE INDEX whatsapp_numbers_phone_merchant_idx ON whatsapp_numbers (phone_number_id, merchant_id);
