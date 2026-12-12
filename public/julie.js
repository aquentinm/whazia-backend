// Julie : bulle de discussion présente sur toutes les pages publiques et l'espace marchand.
// Visiteur : conseillère commerciale. Marchand connecté : aide à l'utilisation de son espace.
(() => {
  const MODES = {
    sales: {
      key: 'whazia_julie',
      welcome: "Bonjour, je suis Julie, conseillère clientèle chez Whazia. Posez-moi vos questions sur le fonctionnement, les formules ou l'essai gratuit.",
      suggest: ['Comment ça marche ?', 'Quelle formule choisir ?', "L'essai est-il gratuit ?"],
      label: 'Une question ?',
    },
    support: {
      key: 'whazia_julie_support',
      welcome: "Bonjour, je suis Julie. Je vous aide à configurer votre agent, connecter votre numéro WhatsApp ou payer votre formule. Que souhaitez-vous faire ?",
      suggest: ['Que me reste-t-il à faire ?', 'Connecter mon numéro', 'Payer ma formule'],
      label: "Besoin d'aide ?",
    },
  };
  const ICON_SEND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12l16-8-6 16-2-6z"/></svg>';
  const ICON_CHAT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/></svg>';

  const root = document.createElement('div');
  root.id = 'julie';
  root.className = 'julie';
  root.innerHTML = `
    <section id="julie-panel" class="julie-panel" role="dialog" aria-label="Discussion avec Julie" hidden>
      <header class="julie-head">
        <span class="julie-avatar" aria-hidden="true">J</span>
        <div><strong>Julie</strong><small>Conseillère clientèle Whazia</small></div>
        <button type="button" id="julie-close" class="julie-x" aria-label="Fermer la discussion">×</button>
      </header>
      <div id="julie-log" class="julie-log" aria-live="polite"></div>
      <div id="julie-suggest" class="julie-suggest"></div>
      <form id="julie-form" class="julie-form">
        <input id="julie-input" name="q" maxlength="1000" autocomplete="off" placeholder="Posez votre question…" aria-label="Votre message" required>
        <button type="submit" aria-label="Envoyer">${ICON_SEND}</button>
      </form>
      <p class="julie-note">Réponses automatiques : elles peuvent contenir des erreurs.</p>
    </section>
    <button type="button" id="julie-open" class="julie-bubble" aria-label="Discuter avec Julie, conseillère clientèle de Whazia" aria-expanded="false">
      ${ICON_CHAT}<span></span>
    </button>`;
  document.body.appendChild(root);

  const $ = (sel) => root.querySelector(sel);
  const panel = $('#julie-panel');
  const log = $('#julie-log');
  const input = $('#julie-input');
  const form = $('#julie-form');
  const openBtn = $('#julie-open');
  const suggest = $('#julie-suggest');
  let busy = false;

  const token = () => localStorage.getItem('whazia_token');
  const mode = () => (token() ? MODES.support : MODES.sales);
  const load = () => { try { return JSON.parse(sessionStorage.getItem(mode().key)) || []; } catch { return []; } };
  const save = (h) => sessionStorage.setItem(mode().key, JSON.stringify(h.slice(-20)));

  function bubble(role, text) {
    const p = document.createElement('p');
    p.className = `jmsg ${role}`;
    p.textContent = text;
    log.appendChild(p);
    log.scrollTop = log.scrollHeight;
    return p;
  }

  function render() {
    const m = mode();
    const history = load();
    log.replaceChildren();
    bubble('assistant', m.welcome);
    history.forEach((x) => bubble(x.role, x.content));
    suggest.replaceChildren(...m.suggest.map((t) => {
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: t });
      b.addEventListener('click', () => send(t));
      return b;
    }));
    suggest.hidden = history.length > 0;
  }

  function refreshLabel() { openBtn.querySelector('span').textContent = mode().label; }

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
    const history = load();
    history.push({ role: 'user', content: q });
    bubble('user', q);
    suggest.hidden = true;
    const typing = bubble('assistant typing', 'Julie écrit…');
    const t = token();
    try {
      const res = await fetch('/api/v1/sales-chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}) },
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
      save(history);
      busy = false;
      form.querySelector('button').disabled = false;
      log.scrollTop = log.scrollHeight;
      input.focus();
    }
  }

  openBtn.addEventListener('click', () => { refreshLabel(); setOpen(panel.hidden); });
  $('#julie-close').addEventListener('click', () => setOpen(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) setOpen(false); });
  form.addEventListener('submit', (e) => { e.preventDefault(); const v = input.value; input.value = ''; send(v); });
  // Connexion ou déconnexion (dans cet onglet ou un autre) : la bulle change de rôle.
  window.addEventListener('storage', (e) => { if (e.key === 'whazia_token') { refreshLabel(); if (!panel.hidden) render(); } });
  window.addEventListener('whazia:auth', () => { refreshLabel(); if (!panel.hidden) render(); });
  refreshLabel();
})();
