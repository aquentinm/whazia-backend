// Julie : assistante commerciale de la page d'accueil.
(() => {
  const $ = (sel) => document.querySelector(sel);
  const KEY = 'whazia_julie';
  const WELCOME = "Bonjour, je suis Julie, conseillère clientèle chez Whazia. Posez-moi vos questions sur le fonctionnement, les formules ou l'essai gratuit.";
  const panel = $('#julie-panel');
  const log = $('#julie-log');
  const input = $('#julie-input');
  const form = $('#julie-form');
  const openBtn = $('#julie-open');
  let history = [];
  let busy = false;
  try { history = JSON.parse(sessionStorage.getItem(KEY)) || []; } catch { history = []; }

  function bubble(role, text) {
    const p = document.createElement('p');
    p.className = `jmsg ${role}`;
    p.textContent = text;
    log.appendChild(p);
    log.scrollTop = log.scrollHeight;
    return p;
  }

  function render() {
    log.replaceChildren();
    bubble('assistant', WELCOME);
    history.forEach((m) => bubble(m.role, m.content));
    $('#julie-suggest').hidden = history.length > 0;
  }

  function setOpen(open) {
    panel.hidden = !open;
    openBtn.setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('julie-open', open);
    if (open) { render(); setTimeout(() => input.focus(), 50); }
  }

  async function send(text) {
    const q = text.trim().slice(0, 1000);
    if (!q || busy) return;
    busy = true;
    form.querySelector('button').disabled = true;
    history.push({ role: 'user', content: q });
    bubble('user', q);
    $('#julie-suggest').hidden = true;
    const typing = bubble('assistant typing', 'Julie écrit…');
    try {
      const res = await fetch('/api/v1/sales-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history.slice(-12) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.reply) throw new Error(data.error || "Julie n'est pas disponible pour le moment.");
      history.push({ role: 'assistant', content: data.reply });
      typing.className = 'jmsg assistant';
      typing.textContent = data.reply;
    } catch (err) {
      history.pop();
      typing.className = 'jmsg error';
      typing.textContent = err.message;
    } finally {
      history = history.slice(-20);
      sessionStorage.setItem(KEY, JSON.stringify(history));
      busy = false;
      form.querySelector('button').disabled = false;
      log.scrollTop = log.scrollHeight;
      input.focus();
    }
  }

  openBtn.addEventListener('click', () => setOpen(panel.hidden));
  $('#julie-close').addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) setOpen(false); });
  form.addEventListener('submit', (e) => { e.preventDefault(); const v = input.value; input.value = ''; send(v); });
  document.querySelectorAll('#julie-suggest button').forEach((b) => b.addEventListener('click', () => send(b.textContent)));
})();
