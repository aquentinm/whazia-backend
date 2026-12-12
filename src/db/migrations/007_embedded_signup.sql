-- Connexion par l'Embedded Signup de Meta : code PIN de vérification en deux étapes
-- choisi par Whazia à l'enregistrement du numéro (chiffré), et mode de connexion.
ALTER TABLE whatsapp_numbers ADD COLUMN pin_encrypted TEXT;
ALTER TABLE whatsapp_numbers ADD COLUMN connected_via TEXT NOT NULL DEFAULT 'manual';
