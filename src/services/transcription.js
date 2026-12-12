const config = require('../config');

const enabled = () => Boolean(config.TRANSCRIPTION_API_KEY);

const EXT = { 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'm4a', 'audio/amr': 'amr', 'audio/webm': 'webm', 'audio/wav': 'wav' };

// Transcrit un message vocal (Groq Whisper par défaut). Renvoie le texte, '' si inaudible.
async function transcribe({ buffer, mime = 'audio/ogg' }) {
  if (!enabled()) throw new Error('transcription non configurée');
  const type = mime.split(';')[0].trim();
  const form = new FormData();
  form.append('file', new Blob([buffer], { type }), `vocal.${EXT[type] || 'ogg'}`);
  form.append('model', config.TRANSCRIPTION_MODEL);
  form.append('response_format', 'json');
  if (config.TRANSCRIPTION_LANGUAGE) form.append('language', config.TRANSCRIPTION_LANGUAGE);
  const res = await fetch(config.TRANSCRIPTION_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.TRANSCRIPTION_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`transcription ${res.status} : ${data?.error?.message || 'erreur'}`);
  return String(data.text ?? '').trim();
}

module.exports = { transcribe, enabled };
