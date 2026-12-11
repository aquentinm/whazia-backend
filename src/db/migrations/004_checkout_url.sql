-- Page de paiement hébergée (Chariow) propre à chaque paiement
ALTER TABLE payments ADD COLUMN checkout_url TEXT;
