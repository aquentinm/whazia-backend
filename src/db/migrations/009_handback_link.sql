-- Lien « Rendre la main à Julie » envoyé dans l'alerte de transfert : jeton à usage unique.
-- Effacé dès que la conversation repart à l'IA (lien utilisé, ou bouton de l'espace marchand).
ALTER TABLE conversations ADD COLUMN handback_nonce TEXT;
