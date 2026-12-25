-- Produit du prestataire (Chariow) utilisé pour ce paiement, comparé à la vente avant activation.
ALTER TABLE payments ADD COLUMN provider_product TEXT;
