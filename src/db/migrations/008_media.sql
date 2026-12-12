-- Médias reçus sur WhatsApp (images, vocaux…) : identifiant Meta (valable 30 jours)
-- et type MIME, pour renvoyer l'image à l'agent IA. body garde la légende ou la transcription.
ALTER TABLE messages ADD COLUMN media_id TEXT;
ALTER TABLE messages ADD COLUMN media_mime TEXT;
