// « Configurer mon agent » : entretien avec Julie, proposition de Julien, relecture, enregistrement.
(() => {
  const $ = (sel) => document.querySelector(sel);
  const app = () => window.whaziaApp;
  const KEY = 'whazia_setup';
  const WELCOME = "Bonjour, je suis Julie 👋 Je vais vous poser quelques questions sur votre activité, puis Julien, notre expert, préparera la configuration de votre agent. Pour commencer : que vendez-vous, et où se trouve votre boutique ?";

  const dialog = $('#setup');
  const log = $('#setup-log');
  const input = $('#setup-input');
  const form = $('#setup-form');
  if (!dialog || !form) return;

  // État conservé le temps de la session du navigateur.
  let state = { messages: [], dossier: null, plan: null, draft: null, todo: [] };
  try { state = { ...state, ...JSON.parse(sessionStorage.getItem(KEY)) }; } catch { /* état neuf */ }
  const save = () => sessionStorage.setItem(KEY, JSON.stringify(state));
  let busy = false;
  let julienRunning = false;

  function bubble(role, text) {
    const p = Object.assign(document.createElement('p'), { className: `jmsg ${role}`, textContent: text });
    log.appendChild(p);
    log.scrollTop = log.scrollHeight;
    return p;
  }

  function setBusy(on) {
    busy = on;
    form.querySelector('button').disabled = on;
    input.disabled = on || Boolean(state.dossier);
  }

  function renderPlan() {
    $('#setup-plan').hidden = !state.plan;
    if (state.plan) {
      $('#setup-plan-text').textContent = `Formule conseillée : ${state.plan.name}, ${state.plan.price.toLocaleString('fr-FR')} FCFA par mois (${state.plan.conversations.toLocaleString('fr-FR')} conversations).`;
    }
  }

  function renderChat() {
    log.replaceChildren();
    bubble('assistant', WELCOME);
    state.messages.forEach((m) => bubble(m.role, m.content));
    renderPlan();
    form.hidden = Boolean(state.dossier);
  }

  function showView(view) {
    $('#setup-chat').hidden = view !== 'chat';
    $('#setup-review').hidden = view !== 'review';
    $('#setup-title').textContent = view === 'review' ? 'Julien' : 'Julie';
    $('#setup-sub').textContent = view === 'review' ? 'Expert configuration · proposition à relire' : 'Conseillère clientèle · configuration de votre agent';
  }

  function open() {
    renderChat();
    if (state.draft) { renderReview(); showView('review'); } else showView('chat');
    if (!dialog.open) dialog.showModal();
    if (state.dossier && !state.draft) askJulien();
    else if (!state.draft) setTimeout(() => input.focus(), 50);
  }

  async function send(text) {
    const q = text.trim().slice(0, 4000);
    if (!q || busy || state.dossier) return;
    setBusy(true);
    state.messages.push({ role: 'user', content: q });
    bubble('user', q);
    const typing = bubble('assistant typing', 'Julie écrit…');
    try {
      const res = await app().api('POST', '/setup/chat', { messages: state.messages.slice(-60) });
      state.messages.push({ role: 'assistant', content: res.reply });
      typing.className = 'jmsg assistant';
      typing.textContent = res.reply;
      if (res.plan) state.plan = res.plan;
      if (res.dossier) state.dossier = res.dossier;
      save();
      renderPlan();
      if (state.dossier) { form.hidden = true; await askJulien(); }
    } catch (err) {
      state.messages.pop();
      typing.className = 'jmsg error';
      typing.textContent = err.message;
    } finally {
      setBusy(false);
      log.scrollTop = log.scrollHeight;
      if (!state.dossier) input.focus();
    }
  }

  // Julien rédige la configuration à partir du dossier de Julie et de l'entretien.
  async function askJulien() {
    if (julienRunning || !state.dossier) return;
    julienRunning = true;
    $('#setup-retry-box').hidden = true;
    const wait = bubble('assistant typing', "Julien prépare la configuration de votre agent… Cela prend en général moins d'une minute.");
    try {
      const res = await app().api('POST', '/setup/draft', { dossier: state.dossier, messages: state.messages.slice(-60) });
      wait.remove();
      state.draft = res.draft;
      state.todo = res.todo || [];
      save();
      renderReview();
      showView('review');
    } catch (err) {
      wait.className = 'jmsg error';
      wait.textContent = err.message;
      $('#setup-retry-box').hidden = false;
    } finally {
      julienRunning = false;
    }
  }

  // ---------- relecture ----------
  function field(label, el) {
    const l = document.createElement('label');
    l.append(label, el);
    return l;
  }

  function removeBtn(row) {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'danger', textContent: 'Retirer' });
    b.addEventListener('click', () => row.remove());
    return b;
  }

  function kbRow(k = { title: '', content: '' }) {
    const row = Object.assign(document.createElement('div'), { className: 'setup-item kb' });
    const title = Object.assign(document.createElement('input'), { name: 'title', maxLength: 200, value: k.title });
    const content = Object.assign(document.createElement('textarea'), { name: 'content', rows: 3, maxLength: 10000, value: k.content });
    row.append(removeBtn(row), field('Sujet', title), field('Contenu', content));
    return row;
  }

  function productRow(p = { name: '', description: '', price: null, currency: 'XAF', in_stock: true }) {
    const row = Object.assign(document.createElement('div'), { className: 'setup-item product' });
    const grid = Object.assign(document.createElement('div'), { className: 'grid' });
    const name = Object.assign(document.createElement('input'), { name: 'name', maxLength: 200, value: p.name });
    const price = Object.assign(document.createElement('input'), { name: 'price', type: 'number', min: 0, step: 'any', value: p.price ?? '' });
    const currency = Object.assign(document.createElement('input'), { name: 'currency', maxLength: 3, value: p.currency || 'XAF' });
    const desc = Object.assign(document.createElement('input'), { name: 'description', maxLength: 2000, value: p.description || '' });
    const stock = Object.assign(document.createElement('input'), { name: 'in_stock', type: 'checkbox', checked: p.in_stock !== false });
    const wide = (el) => { el.classList.add('wide'); return el; };
    const stockLabel = wide(field('', stock));
    stockLabel.classList.add('switch');
    stockLabel.append(' En stock');
    grid.append(wide(field('Produit', name)), field('Prix', price), field('Devise', currency), wide(field('Description', desc)), stockLabel);
    row.append(removeBtn(row), grid);
    return row;
  }

  function renderReview() {
    const d = state.draft;
    const f = $('#setup-agent');
    f.name.value = d.agent.name;
    f.tone.value = d.agent.tone;
    f.instructions.value = d.agent.instructions;
    f.escalation_keywords.value = d.agent.escalation_keywords.join(', ');
    f.handoff_message.value = d.agent.handoff_message;
    $('#setup-kb').replaceChildren(...d.knowledge.map(kbRow));
    $('#setup-products').replaceChildren(...d.products.map(productRow));
    const todo = $('#setup-todo');
    todo.hidden = !state.todo.length;
    todo.textContent = state.todo.length ? `À compléter si possible : ${state.todo.join(' · ')}` : '';
  }

  function readReview() {
    const f = $('#setup-agent');
    const agent = {
      name: f.name.value.trim(),
      tone: f.tone.value.trim(),
      instructions: f.instructions.value,
      escalation_keywords: f.escalation_keywords.value.split(',').map((s) => s.trim()).filter(Boolean),
      handoff_message: f.handoff_message.value.trim(),
    };
    if (!agent.name) throw new Error("Indiquez le prénom de l'agent.");
    if (!agent.handoff_message) throw new Error('Indiquez le message envoyé lors du transfert.');
    const knowledge = [...document.querySelectorAll('#setup-kb .kb')]
      .map((r) => ({ title: r.querySelector('[name=title]').value.trim(), content: r.querySelector('[name=content]').value.trim() }))
      .filter((k) => k.title || k.content);
    if (knowledge.some((k) => !k.title || !k.content)) throw new Error('Chaque information doit avoir un sujet et un contenu.');
    const products = [...document.querySelectorAll('#setup-products .product')].map((r) => {
      const v = (n) => r.querySelector(`[name=${n}]`);
      const priceRaw = v('price').value;
      return {
        name: v('name').value.trim(),
        description: v('description').value.trim(),
        price: priceRaw === '' ? null : Number(priceRaw),
        currency: (v('currency').value.trim() || 'XAF').toUpperCase(),
        in_stock: v('in_stock').checked,
      };
    }).filter((p) => p.name);
    if (products.some((p) => p.currency.length !== 3)) throw new Error('La devise s\'écrit en 3 lettres (ex. XAF).');
    return { agent, knowledge, products };
  }

  $('#setup-apply').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const draft = readReview();
      state.draft = { ...draft };
      save();
      const res = await app().api('POST', '/setup/apply', { draft });
      await app().reloadConfig();
      const plan = state.plan;
      state = { messages: [], dossier: null, plan: null, draft: null, todo: [] };
      sessionStorage.removeItem(KEY);
      dialog.close();
      app().toast(`Configuration enregistrée : agent, ${res.knowledge} information(s) et ${res.products} produit(s). Vous pouvez tout modifier ci-dessous.`);
      if (plan) setTimeout(() => app().showPlan(plan.id), 400);
    } catch (err) {
      app().toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('#setup-kb-add').addEventListener('click', () => { const r = kbRow(); $('#setup-kb').append(r); r.querySelector('input').focus(); });
  $('#setup-product-add').addEventListener('click', () => { const r = productRow(); $('#setup-products').append(r); r.querySelector('input').focus(); });
  $('#setup-back').addEventListener('click', () => {
    try { state.draft = readReview(); save(); } catch { /* brouillon incomplet : on garde l'ancien */ }
    showView('chat');
  });

  function restart() {
    if (state.messages.length && !window.confirm('Recommencer la conversation avec Julie ? Les réponses données seront effacées.')) return;
    state = { messages: [], dossier: null, plan: null, draft: null, todo: [] };
    sessionStorage.removeItem(KEY);
    $('#setup-retry-box').hidden = true;
    renderChat();
    showView('chat');
    setBusy(false);
    input.focus();
  }

  $('#setup-open').addEventListener('click', open);
  $('#setup-close').addEventListener('click', () => dialog.close());
  $('#setup-restart').addEventListener('click', restart);
  $('#setup-retry').addEventListener('click', askJulien);
  $('#setup-plan-btn').addEventListener('click', () => { dialog.close(); if (state.plan) app().showPlan(state.plan.id); });
  form.addEventListener('submit', (e) => { e.preventDefault(); const v = input.value; input.value = ''; input.style.height = ''; send(v); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 160)}px`; });
})();
