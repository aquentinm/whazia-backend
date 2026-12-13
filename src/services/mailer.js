const config = require('../config');

// Envoi d'emails via l'API Resend (https://resend.com/docs/api-reference/emails/send-email).
// Sans RESEND_API_KEY / MAIL_FROM, rien n'est envoyé (configured = false).
const configured = () => Boolean(config.RESEND_API_KEY && config.MAIL_FROM);

async function sendEmail({ to, subject, text, html }) {
  if (!configured()) return { sent: false };
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: config.MAIL_FROM, to: [to], subject, text, ...(html ? { html } : {}) }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return { sent: true };
}

module.exports = { sendEmail, configured };
