(() => {
  const $ = (sel) => document.querySelector(sel);
  const API = '/api/v1';
  let token = localStorage.getItem('whazia_token');

  // ---------- utilitaires ----------
  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = `toast${isError ? ' error' : ''}`;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 5000);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function api(method, path, body) {
    const res = await fetch(API + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && token) { logout(); throw new Error('Session expirée, reconnectez-vous.'); }
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const details = (data.details || []).map((d) => d.message).join(' · ');
      throw new Error(data.error ? `${data.error}${details ? ` : ${details}` : ''}` : `Erreur ${res.status}`);
    }
    return data;
  }

  const formData = (form) => Object.fromEntries(new FormData(form).entries());

  // Envoie un formulaire en désactivant le bouton et en affichant les erreurs.
  function onSubmit(form, handler) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      try { await handler(form); } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
    });
  }

  function li(main, sub, onDelete) {
    const el = document.createElement('li');
    const text = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = main;
    text.append(strong);
    if (sub) {
      const s = document.createElement('div');
      s.className = 'sub';
      s.textContent = sub;
      text.append(s);
    }
    el.append(text);
    if (onDelete) {
      const del = document.createElement('button');
      del.className = 'danger';
      del.type = 'button';
      del.textContent = 'Supprimer';
      del.addEventListener('click', async () => {
        if (!window.confirm(`Supprimer « ${main} » ?`)) return;
        try { await onDelete(); } catch (err) { toast(err.message, true); }
      });
      el.append(del);
    }
    return el;
  }

  function renderList(ul, items, emptyText, toLi) {
    ul.replaceChildren(...(items.length ? items.map(toLi) : [Object.assign(document.createElement('li'), { className: 'empty', textContent: emptyText })]));
  }

  // ---------- authentification ----------
  function showAuth() {
    $('#auth').hidden = false; $('#dash').hidden = true; $('#logout').hidden = true; $('#who').textContent = '';
  }

  function logout() {
    token = null;
    localStorage.removeItem('whazia_token');
    showAuth();
  }

  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('#login-form').hidden = tab.dataset.tab !== 'login';
    $('#register-form').hidden = tab.dataset.tab !== 'register';
  }));

  async function signedIn(data) {
    token = data.token;
    localStorage.setItem('whazia_token', token);
    await loadDashboard();
  }

  onSubmit($('#login-form'), async (f) => signedIn(await api('POST', '/auth/login', formData(f))));
  onSubmit($('#register-form'), async (f) => {
    const body = formData(f);
    if (!body.sector) delete body.sector;
    await signedIn(await api('POST', '/auth/register', body));
    toast('Compte créé. Connectez maintenant votre numéro WhatsApp.');
  });
  $('#logout').addEventListener('click', logout);

  // ---------- tableau de bord ----------
  async function loadNumbers() {
    const numbers = await api('GET', '/whatsapp-numbers');
    renderList($('#numbers'), numbers, 'Aucun numéro connecté pour le moment.', (n) => li(
      n.display_phone_number || n.phone_number_id,
      n.webhook_subscribed
        ? `Connecté · ID ${n.phone_number_id}`
        : `Enregistré, abonnement aux messages non confirmé · ID ${n.phone_number_id}`,
      async () => { await api('DELETE', `/whatsapp-numbers/${n.id}`); await loadNumbers(); },
    ));
    $('#number-box').open = numbers.length === 0;
    const pending = numbers.find((n) => !n.webhook_subscribed);
    $('#fix-box').hidden = !pending;
    $('#fix-box').dataset.id = pending ? pending.id : '';
  }

  async function withButton(btn, fn) {
    btn.disabled = true;
    try { await fn(); } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
  }

  function showDiag(data) {
    const pre = $('#diag');
    pre.textContent = JSON.stringify(data, null, 2);
    pre.hidden = false;
  }

  $('#fix-retry').addEventListener('click', (e) => withButton(e.target, async () => {
    const businessId = $('#fix-business').value.trim();
    const res = await api('POST', `/whatsapp-numbers/${$('#fix-box').dataset.id}/retry`, businessId ? { business_id: businessId } : {});
    if (res.warning) { toast(res.warning, true); showDiag(res.trace); } else toast('Abonnement confirmé. Votre agent répond désormais sur WhatsApp.');
    await loadNumbers();
  }));

  $('#fix-diag').addEventListener('click', (e) => withButton(e.target, async () => {
    showDiag(await api('GET', `/whatsapp-numbers/${$('#fix-box').dataset.id}/diagnose`));
  }));

  async function loadAgent() {
    const a = await api('GET', '/agent');
    const f = $('#agent-form');
    f.enabled.checked = a.enabled;
    f.name.value = a.name;
    f.tone.value = a.tone;
    f.instructions.value = a.instructions;
    f.escalation_keywords.value = a.escalation_keywords.join(', ');
    f.handoff_message.value = a.handoff_message;
  }

  async function loadFaq() {
    const items = await api('GET', '/knowledge');
    renderList($('#faq'), items, 'Aucune information pour le moment.', (k) => li(
      k.title, k.content,
      async () => { await api('DELETE', `/knowledge/${k.id}`); await loadFaq(); },
    ));
  }

  async function loadProducts() {
    const items = await api('GET', '/products');
    renderList($('#products'), items, 'Aucun produit pour le moment.', (p) => li(
      p.name,
      [
        p.price != null ? `${Number(p.price).toLocaleString('fr-FR')} ${p.currency}` : 'Prix non communiqué',
        p.in_stock ? 'en stock' : 'rupture',
        p.description,
      ].filter(Boolean).join(' · '),
      async () => { await api('DELETE', `/products/${p.id}`); await loadProducts(); },
    ));
  }

  async function loadDashboard() {
    const me = await api('GET', '/auth/me');
    $('#who').textContent = me.name;
    $('#auth').hidden = true; $('#dash').hidden = false; $('#logout').hidden = false;
    await Promise.all([loadNumbers(), loadAgent(), loadFaq(), loadProducts()]);
  }

  onSubmit($('#number-form'), async (f) => {
    const body = formData(f);
    if (!body.waba_id) delete body.waba_id;
    if (!body.business_id) delete body.business_id;
    const res = await api('POST', '/whatsapp-numbers', body);
    f.reset();
    await loadNumbers();
    if (res.warning) toast(res.warning, true);
    else toast('Numéro connecté. Votre agent répond désormais sur WhatsApp.');
  });

  onSubmit($('#agent-form'), async (f) => {
    await api('PATCH', '/agent', {
      enabled: f.enabled.checked,
      name: f.name.value.trim(),
      tone: f.tone.value.trim(),
      instructions: f.instructions.value,
      escalation_keywords: f.escalation_keywords.value.split(',').map((s) => s.trim()).filter(Boolean),
      handoff_message: f.handoff_message.value.trim(),
    });
    toast('Agent enregistré.');
  });

  onSubmit($('#faq-form'), async (f) => {
    await api('POST', '/knowledge', formData(f));
    f.reset();
    await loadFaq();
  });

  onSubmit($('#product-form'), async (f) => {
    const body = {
      name: f.name.value.trim(),
      currency: f.currency.value.trim(),
      in_stock: f.in_stock.checked,
    };
    if (f.price.value !== '') body.price = Number(f.price.value);
    if (f.description.value.trim()) body.description = f.description.value.trim();
    await api('POST', '/products', body);
    f.reset();
    f.currency.value = body.currency;
    await loadProducts();
  });

  // ---------- démarrage ----------
  if (token) loadDashboard().catch((err) => { toast(err.message, true); showAuth(); });
  else showAuth();
})();
