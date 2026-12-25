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
  // Page publique (présentation + connexion) ou espace marchand.
  function setView(signedInView) {
    $('#landing').hidden = signedInView; $('#nav').hidden = signedInView;
    $('#app').hidden = !signedInView; $('#app-foot').hidden = !signedInView;
    $('#dash').hidden = !signedInView; $('#logout').hidden = !signedInView;
    document.body.classList.toggle('signed-in', signedInView);
    if (!signedInView) { $('#who').textContent = ''; $('#plan-badge').hidden = true; }
    window.dispatchEvent(new Event('whazia:auth'));
  }

  function showAuth() { setView(false); }

  function logout() {
    token = null;
    localStorage.removeItem('whazia_token');
    sessionStorage.removeItem('whazia_setup');
    sessionStorage.removeItem('whazia_julie_support');
    showAuth();
  }

  function selectTab(name) {
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.tab === name);
      t.setAttribute('aria-selected', String(t.dataset.tab === name));
    });
    $('#login-form').hidden = name !== 'login';
    $('#register-form').hidden = name !== 'register';
  }
  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => selectTab(tab.dataset.tab)));
  // Liens « Essai gratuit » / « Se connecter » de la page publique.
  document.querySelectorAll('[data-auth]').forEach((a) => a.addEventListener('click', () => {
    selectTab(a.dataset.auth);
    setTimeout(() => { const f = $(`#${a.dataset.auth}-form input`); if (f) f.focus({ preventScroll: true }); }, 400);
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
    toast('Compte créé. Cliquez sur « Configurer mon agent » : Julie vous guide en quelques questions.');
  });
  $('#logout').addEventListener('click', logout);

  // ---------- tableau de bord ----------
  async function loadNumbers() {
    const numbers = await api('GET', '/whatsapp-numbers');
    // Préremplit le numéro de paiement avec le numéro WhatsApp connecté (modifiable).
    const phoneInput = $('#checkout-form').phone;
    const connected = numbers.find((n) => n.display_phone_number);
    if (connected && !phoneInput.value) phoneInput.value = connected.display_phone_number;
    renderList($('#numbers'), numbers.filter((n) => n.connected_via !== 'hosted' || n.registered), 'Aucun numéro connecté pour le moment.', (n) => li(
      n.display_phone_number || n.phone_number_id,
      n.webhook_subscribed && n.registered !== false
        ? 'Connecté : votre agent répond sur ce numéro'
        : 'Activation en cours. Si cela dure, contactez-nous.',
      async () => { await api('DELETE', `/whatsapp-numbers/${n.id}`); await loadNumbers(); },
    ));
    const waiting = numbers.find((n) => n.connected_via === 'hosted' && !n.registered);
    const active = numbers.some((n) => n.registered && n.webhook_subscribed);
    numbersActive = active;
    showCodeStep(waiting || null);
    if (active) { $('#wa-form').hidden = true; $('#code-form').hidden = true; }
    applyWaMode();
  }

  // ---------- section 4 : choix du numéro (nouveau ou WhatsApp Business existant) ----------
  let waMode = 'new';
  let numbersActive = false;

  function applyWaMode() {
    const done = numbersActive;
    const existing = waMode === 'existing';
    $('#wa-choice').hidden = done;
    for (const b of document.querySelectorAll('#wa-choice button')) b.setAttribute('aria-selected', String(b.dataset.mode === waMode));
    $('#coex-box').hidden = done || !existing;
    $('#new-hint').hidden = done || existing;
    if (existing) { $('#wa-form').hidden = true; $('#code-form').hidden = true; }
    else if (!done) showCodeStep(pendingHosted);
    const on = Boolean(esConfig?.enabled);
    $('#coex-connect').hidden = !on;
    $('#coex-steps').hidden = !on;
    $('#coex-soon').hidden = on;
    $('#coex-badge').hidden = on;
  }
  $('#coex-use-new').addEventListener('click', () => { waMode = 'new'; applyWaMode(); $('#wa-form').number.focus(); });

  for (const b of document.querySelectorAll('#wa-choice button')) {
    b.addEventListener('click', () => { waMode = b.dataset.mode; applyWaMode(); });
  }

  // Connexion par la fenêtre officielle de Meta (Embedded Signup), en mode
  // « coexistence » : le marchand garde l'application WhatsApp Business.
  let esConfig = null;
  let esSession = null;
  let sdkReady = null;

  function loadFacebookSdk() {
    if (sdkReady) return sdkReady;
    sdkReady = new Promise((resolve, reject) => {
      window.fbAsyncInit = () => {
        window.FB.init({ appId: esConfig.app_id, autoLogAppEvents: true, xfbml: false, version: esConfig.api_version });
        resolve();
      };
      const sc = document.createElement('script');
      sc.src = 'https://connect.facebook.net/fr_FR/sdk.js';
      sc.async = true;
      sc.defer = true;
      sc.crossOrigin = 'anonymous';
      sc.onerror = () => { sdkReady = null; reject(new Error('Impossible de charger Facebook. Vérifiez votre connexion et réessayez.')); };
      document.head.appendChild(sc);
    });
    return sdkReady;
  }

  // La fenêtre Meta envoie le compte et le numéro choisis par message.
  window.addEventListener('message', (e) => {
    let host;
    try { host = new URL(e.origin).hostname; } catch { return; }
    if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return;
    let data;
    try { data = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; } catch { return; }
    if (data?.type !== 'WA_EMBEDDED_SIGNUP') return;
    esSession = data;
    if (data.event === 'CANCEL' && data.data?.error_message) toast(`Meta : ${data.data.error_message}`, true);
  });

  async function loadSignupConfig() {
    try { esConfig = await api('GET', '/whatsapp-numbers/signup-config'); } catch { esConfig = null; }
    applyWaMode();
  }

  async function finishSignup(code) {
    // Le message de la fenêtre Meta peut arriver juste après le code : on l'attend un peu.
    for (let i = 0; i < 20 && !esSession?.event?.startsWith('FINISH'); i++) await new Promise((r) => setTimeout(r, 100));
    const info = esSession?.event?.startsWith('FINISH') ? esSession.data || {} : {};
    const body = { code, event: esSession?.event };
    for (const k of ['phone_number_id', 'waba_id', 'business_id']) if (info[k]) body[k] = String(info[k]);
    if (!body.event) delete body.event;
    const res = await api('POST', '/whatsapp-numbers/embedded-signup', body);
    await loadNumbers();
    if (res.warning) toast(res.warning, true);
    else toast('WhatsApp Business connecté. Votre agent répond désormais à vos clients, et vous gardez votre application.');
  }

  $('#coex-connect').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await loadFacebookSdk();
    } catch (err) { toast(err.message, true); btn.disabled = false; return; }
    esSession = null;
    // Le rappel de FB.login ne doit pas être une fonction async.
    window.FB.login((response) => {
      const code = response?.authResponse?.code;
      if (!code) {
        btn.disabled = false;
        toast('Connexion annulée. Cliquez à nouveau sur « Connecter mon WhatsApp Business » pour reprendre.', true);
        return;
      }
      finishSignup(code)
        .catch((err) => toast(err.message, true))
        .finally(() => { btn.disabled = false; });
    }, {
      config_id: esConfig.config_id,
      response_type: 'code',
      override_default_response_type: true,
      extras: { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' },
    });
  });

  // ---------- section 4 : numéro + code SMS ----------
  let pendingHosted = null;

  function showCodeStep(n) {
    pendingHosted = n;
    $('#wa-form').hidden = Boolean(n);
    $('#code-form').hidden = !n;
    if (n) $('#code-number').textContent = n.display_phone_number;
  }

  $('#wa-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const cc = f.cc.value;
    let number = f.number.value.replace(/\D/g, '');
    if (number.startsWith(cc) && number.length > 9) number = number.slice(cc.length);
    // Au Congo, en Côte d'Ivoire et au Gabon, le 0 initial fait partie du numéro ; ailleurs c'est le préfixe national.
    if (!['242', '225', '241'].includes(cc)) number = number.replace(/^0+/, '');
    if (number.length < 6 || number.length > 12) { toast("Numéro invalide : saisissez-le sans l'indicatif.", true); return; }
    withButton(f.querySelector('button[type=submit]'), async () => {
      const res = await api('POST', '/whatsapp-numbers/hosted', { cc, number });
      if (res.warning) toast(res.warning, true);
      else toast(res.registered ? 'Ce numéro est déjà connecté à votre compte.' : 'Code envoyé par SMS.');
      await loadNumbers();
      $('#code-form').code.focus();
    });
  });

  $('#code-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    withButton(f.querySelector('button[type=submit]'), async () => {
      await api('POST', `/whatsapp-numbers/${pendingHosted.id}/hosted/verify`, { code: f.code.value.replace(/\D/g, '') });
      f.reset();
      await loadNumbers();
      toast('Numéro connecté. Votre agent répond désormais à vos clients sur WhatsApp.');
    });
  });

  const resend = (method) => (e) => withButton(e.currentTarget, async () => {
    await api('POST', `/whatsapp-numbers/${pendingHosted.id}/hosted/resend`, { method });
    toast(method === 'VOICE' ? 'Vous allez recevoir un appel avec le code.' : 'Nouveau code envoyé par SMS.');
  });
  $('#code-resend').addEventListener('click', resend('SMS'));
  $('#code-call').addEventListener('click', resend('VOICE'));
  $('#code-change').addEventListener('click', () => showCodeStep(null));

  async function withButton(btn, fn) {
    btn.disabled = true;
    try { await fn(); } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
  }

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

  // ---------- conversations ----------
  const CONV_STATUS = { ai: "gérée par l'agent", human: 'transférée à un conseiller', resolved: 'résolue' };
  const WHO = { customer: 'Client', ai: 'Agent', human: 'Conseiller', system: 'Système' };
  const when = (d) => new Date(d).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  async function openConversation(c, box) {
    const full = await api('GET', `/conversations/${c.id}`);
    // Conversation transférée ou résolue : l'agent se tait jusqu'à ce qu'on lui rende la main.
    const handback = [];
    if (full.status && full.status !== 'ai') {
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: "Rendre la main à l'agent" });
      b.addEventListener('click', () => withButton(b, async () => {
        await api('POST', `/conversations/${c.id}/handback`);
        toast("L'agent répondra au prochain message de ce client.");
        await loadConversations();
      }));
      handback.push(b);
    }
    box.replaceChildren(...handback, ...full.messages.map((m) => {
      const el = Object.assign(document.createElement('div'), { className: `msg${m.sender === 'customer' ? '' : ' out'}` });
      const meta = document.createElement('small');
      meta.textContent = `${WHO[m.sender] || m.sender} · ${when(m.created_at)}${m.delivery_status === 'failed' ? ' · non envoyé' : ''}`;
      el.append(meta, document.createTextNode(m.body || `(${m.type})`));
      return el;
    }));
  }

  async function loadConversations() {
    const items = await api('GET', '/conversations');
    renderList($('#conversations'), items, 'Aucune conversation pour le moment.', (c) => {
      const el = document.createElement('li');
      const d = document.createElement('details');
      const sum = document.createElement('summary');
      const strong = document.createElement('strong');
      strong.textContent = `${c.customer_name ? `${c.customer_name} · ` : ''}+${c.customer_wa_id}`;
      const sub = Object.assign(document.createElement('div'), { className: 'sub' });
      sub.textContent = `${CONV_STATUS[c.status] || c.status}${c.escalation_reason ? ` (${c.escalation_reason})` : ''} · ${when(c.last_message_at)}`
        + (c.last_message ? `\n${WHO[c.last_sender] || ''} : ${c.last_message.slice(0, 120)}` : '');
      sum.append(strong, sub);
      const box = Object.assign(document.createElement('div'), { className: 'thread' });
      d.append(sum, box);
      d.addEventListener('toggle', () => { if (d.open) openConversation(c, box).catch((err) => toast(err.message, true)); });
      el.append(d);
      return el;
    });
  }
  $('#conv-refresh').addEventListener('click', (e) => withButton(e.target, loadConversations));

  // ---------- abonnement ----------
  const fcfa = (n) => `${Number(n).toLocaleString('fr-FR')} FCFA`;
  const day = (d) => new Date(d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
  const STATUS = {
    trialing: (s) => `Essai gratuit jusqu'au ${day(s.trial_ends_at)}.`,
    trial_ended: () => 'Essai terminé.',
    active: (s) => `Formule ${s.plan.name} active jusqu'au ${day(s.paid_until)}.`,
    past_due: (s) => `Formule ${s.plan.name} échue le ${day(s.paid_until)}.`,
    expired: () => 'Abonnement expiré.',
  };
  // Badge de la formule, sous le nom de la boutique (en-tête).
  function renderPlanBadge(s) {
    const b = $('#plan-badge');
    let tier = 'trial'; let long; let short; let state = '';
    if (s.status === 'trialing') {
      const days = Math.ceil((new Date(s.trial_ends_at) - Date.now()) / 86400000);
      long = `Essai gratuit · ${days <= 1 ? 'dernier jour' : `${days} jours restants`}`;
      short = `Essai · ${days <= 1 ? 'dernier jour' : `${days} j`}`;
    } else if (s.status === 'trial_ended') {
      long = short = 'Essai terminé'; state = 'off';
    } else {
      tier = s.plan.id.replace(/_2026$/, '');
      const suffix = s.status === 'past_due' ? ' · échue' : s.status === 'expired' ? ' · expirée' : '';
      long = `Formule ${s.plan.name}${suffix}`; short = `${s.plan.name}${suffix}`;
      if (s.status === 'past_due') state = 'late';
      if (s.status === 'expired') state = 'off';
    }
    // Version longue sur ordinateur, courte sur mobile.
    const span = (cls, t) => Object.assign(document.createElement('span'), { className: cls, textContent: t });
    b.replaceChildren(span('pb-long', long), span('pb-short', short));
    b.className = `plan-badge tier-${tier}${state ? ` is-${state}` : ''}`;
    b.hidden = false;
  }
  $('#plan-badge').addEventListener('click', () => $('#billing').scrollIntoView({ behavior: 'smooth', block: 'start' }));

  const ALERTS = {
    trial_ended: ['bad', "Votre essai gratuit est terminé : l'agent ne répond plus. Choisissez une formule pour le réactiver."],
    trial_quota_reached: ['bad', "Vous avez utilisé toutes les conversations de l'essai : l'agent ne répond plus aux nouveaux clients. Choisissez une formule pour continuer."],
    expired: ['bad', "Votre abonnement a expiré : l'agent ne répond plus. Renouvelez-le pour le réactiver."],
    past_due: ['', "Votre abonnement est échu. L'agent fonctionne encore quelques jours : renouvelez-le pour éviter l'interruption."],
    probation_quota: ['bad', "Votre paiement est en cours de contrôle : l'agent ne répond plus aux nouveaux clients en attendant. L'équipe a été prévenue."],
    over_quota: ['', "Quota du mois dépassé : l'agent continue de répondre et les conversations en plus seront facturées au renouvellement."],
    near_quota: ['', 'Vous approchez du quota de conversations de votre formule.'],
    renew_soon: ['', 'Votre abonnement arrive bientôt à échéance.'],
    renew_tomorrow: ['bad', "Votre abonnement se termine dans moins de 24 h. Renouvelez-le pour que l'agent continue de répondre."],
    trial_ending: ['bad', "Votre essai gratuit se termine dans moins de 24 h. Choisissez une formule pour que l'agent continue de répondre."],
  };
  let billingData = null;

  function updateTotal() {
    const f = $('#checkout-form');
    const plan = billingData.plans.find((p) => p.id === (f.plan && f.plan.value));
    if (!plan) { $('#checkout-total').textContent = ''; return; }
    const due = billingData.fixed_amount ? { units: 0, amount: 0 } : billingData.subscription.overage_due;
    const total = plan.price * Number(f.months.value) + due.amount;
    $('#checkout-total').textContent = `Total : ${fcfa(total)}${due.units ? ` (dont ${due.units} conversations en dépassement : ${fcfa(due.amount)})` : ''}`;
  }

  function renderPlans(plans, current) {
    // Une ancienne formule n'est plus dans la liste : Starter est alors cochée.
    const selected = plans.some((p) => p.id === current) ? current : 'starter';
    $('#plans').replaceChildren(...plans.map((p) => {
      const label = document.createElement('label');
      label.className = 'plan';
      const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'plan', value: p.id, required: true });
      input.checked = p.id === selected;
      input.addEventListener('change', updateTotal);
      const title = document.createElement('strong');
      title.textContent = p.name;
      const price = Object.assign(document.createElement('div'), { className: 'price', textContent: `${fcfa(p.price)} / mois` });
      const sub = Object.assign(document.createElement('div'), {
        className: 'hint', textContent: `${p.conversations.toLocaleString('fr-FR')} conversations, puis ${p.overage_price} FCFA l'unité`,
      });
      label.append(input, title, price, sub);
      // Lien de paiement par formule : un bouton « Payer » par carte, le lien n'est jamais affiché.
      if (billingData.fixed_amount) {
        input.hidden = true;
        const pay = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Payer', className: 'pay' });
        pay.addEventListener('click', () => withButton(pay, () => payWithLink(p.id)));
        label.append(pay);
      }
      return label;
    }));
  }

  function showPending(p) {
    $('#pending-box').hidden = !p;
    if (!p) return;
    $('#pending-text').textContent = p.instructions
      || `Paiement ${p.reference} de ${fcfa(p.amount)} en attente de confirmation.`;
    $('#pending-link').hidden = !p.payment_url;
    if (p.payment_url) $('#pending-link').href = p.payment_url;
    $('#proof-box').hidden = !p.accepts_proof;
    $('#pending-refresh').hidden = Boolean(p.accepts_proof);
    $('#proof-state').textContent = p.proof_status === 'review'
      ? "Capture reçue : l'équipe la vérifie sous 24 h ouvrées. Image floue ou incomplète ? Envoyez-en une autre."
      : '';
  }

  // Réduit la photo avant l'envoi : assez nette pour lire le reçu, assez légère pour le réseau mobile.
  async function shrink(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch { throw new Error('Image illisible : envoyez une capture au format JPG ou PNG.'); }
    for (const [side, quality] of [[1800, 0.85], [1400, 0.75], [1000, 0.7]]) {
      const k = Math.min(1, side / Math.max(bmp.width, bmp.height));
      const c = Object.assign(document.createElement('canvas'), { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(bmp, 0, 0, c.width, c.height);
      const data = c.toDataURL('image/jpeg', quality).split(',')[1];
      if (data.length < 950000) return data;
    }
    throw new Error('Image trop lourde : envoyez une capture plus petite.');
  }
  $('#proof-send').addEventListener('click', () => $('#proof-file').click());
  $('#proof-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    await withButton($('#proof-send'), async () => {
      $('#proof-state').textContent = 'Lecture du reçu en cours…';
      try {
        const r = await api('POST', `/billing/payments/${$('#pending-box').dataset.id}/proof`, { image: await shrink(file) });
        toast(r.message);
        await loadBilling();
      } catch (err) { $('#proof-state').textContent = ''; throw err; }
    });
  });

  async function loadBilling() {
    billingData = await api('GET', '/billing');
    const s = billingData.subscription;
    $('#sub-status').textContent = STATUS[s.status](s);
    renderPlanBadge(s);
    const pct = s.usage.included ? Math.min(100, (s.usage.used / s.usage.included) * 100) : 100;
    $('#sub-meter').style.width = `${pct}%`;
    $('#sub-meter').className = s.usage.overage > 0 ? 'over' : '';
    $('#sub-usage').textContent = `${s.usage.used.toLocaleString('fr-FR')} / ${s.usage.included.toLocaleString('fr-FR')} conversations`
      + (s.status === 'trialing' || s.status === 'trial_ended' ? " pendant l'essai" : ` du cycle en cours (jusqu'au ${day(s.usage.period_end)})`)
      + (s.usage.overage ? ` · ${s.usage.overage} en dépassement` : '');
    const alert = s.alert && ALERTS[s.alert];
    $('#sub-banner').hidden = !alert;
    if (alert) { $('#sub-banner').className = `banner ${alert[0]}`; $('#sub-banner').textContent = alert[1]; }
    $('#momo-fields').hidden = !billingData.needs_phone;
    $('#operator-field').hidden = billingData.payment_provider !== 'pawapay';
    $('#months-field').hidden = billingData.fixed_amount;
    $('#checkout-submit').hidden = billingData.fixed_amount;
    $('#checkout-total').hidden = billingData.fixed_amount;
    if (billingData.fixed_amount) $('#checkout-form').months.value = '1';
    $('#checkout-form').phone.required = billingData.needs_phone;
    renderPlans(billingData.plans, s.plan && s.plan.id);
    updateTotal();
    $('#plans-box').open = ['trial_ended', 'expired', 'past_due'].includes(s.status) && !billingData.pending_payment;
    showPending(billingData.pending_payment);
    $('#pending-box').dataset.id = billingData.pending_payment ? billingData.pending_payment.id : '';

    const history = await api('GET', '/billing/payments');
    const LABEL = { pending: 'en attente', completed: 'payé', failed: 'échoué', canceled: 'annulé' };
    renderList($('#payments'), history, 'Aucun paiement pour le moment.', (p) => li(
      `${fcfa(p.amount)} · ${LABEL[p.status]}`,
      `${day(p.created_at)} · formule ${p.plan}, ${p.months} mois · réf. ${p.reference}${p.failure_reason ? ` · ${p.failure_reason}` : ''}`,
    ));
  }

  // Ouvre l'onglet tout de suite (sinon le navigateur bloque la fenêtre), puis y charge le lien.
  async function payWithLink(planId) {
    const phone = $('#checkout-form').phone.value.trim();
    if (billingData.needs_phone && !phone) {
      $('#checkout-form').phone.focus();
      throw new Error('Indiquez votre numéro de téléphone avant de payer.');
    }
    const tab = window.open('', '_blank');
    let p;
    try {
      p = await api('POST', '/billing/checkout', { plan: planId, ...(phone ? { phone } : {}) });
    } catch (err) { if (tab) tab.close(); throw err; }
    if (p.status === 'failed') { if (tab) tab.close(); await loadBilling(); throw new Error(p.failure_reason || 'Paiement refusé'); }
    if (tab && p.payment_url) { tab.opener = null; tab.location.href = p.payment_url; }
    await loadBilling();
    $('#plans-box').open = false;
    toast(`Paiement ouvert dans un nouvel onglet. Référence : ${p.reference}`);
  }

  onSubmit($('#checkout-form'), async (f) => {
    const body = { plan: f.plan.value, months: Number(f.months.value) };
    if (f.phone.value.trim()) body.phone = f.phone.value.trim();
    if (f.operator.value) body.operator = f.operator.value;
    const p = await api('POST', '/billing/checkout', body);
    if (p.status === 'failed') { toast(p.failure_reason || 'Paiement refusé', true); await loadBilling(); return; }
    await loadBilling();
    $('#plans-box').open = false;
    toast(billingData.payment_provider === 'pawapay' ? 'Validez le paiement sur votre téléphone.' : 'Demande de paiement créée : suivez les instructions.');
  });
  $('#checkout-form').months.addEventListener('change', () => updateTotal());

  $('#pending-refresh').addEventListener('click', (e) => withButton(e.target, async () => {
    const p = await api('GET', `/billing/payments/${$('#pending-box').dataset.id}`);
    if (p.status === 'completed') toast('Paiement reçu : votre abonnement est actif.');
    else if (p.status === 'failed') toast(p.failure_reason || 'Paiement échoué', true);
    else toast('Paiement toujours en attente.');
    await loadBilling();
  }));

  async function loadDashboard() {
    const me = await api('GET', '/auth/me');
    $('#who').textContent = me.name;
    setView(true);
    window.scrollTo(0, 0);
    loadSignupConfig();
    await Promise.all([loadBilling(), loadNumbers(), loadAgent(), loadFaq(), loadProducts(), loadConversations()]);
  }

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

  // ---------- pont avec setup.js (« Configurer mon agent ») ----------
  window.whaziaApp = {
    api,
    toast,
    reloadConfig: () => Promise.all([loadAgent(), loadFaq(), loadProducts()]),
    // Ouvre la section Abonnement sur la formule conseillée par Julie.
    showPlan(planId) {
      $('#plans-box').open = true;
      const input = document.querySelector(`#plans input[value="${planId}"]`);
      if (input && !input.hidden && billingData) { input.checked = true; updateTotal(); }
      $('#billing').scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
  };

  // ---------- démarrage ----------
  if (token) setView(true);
  if (token) loadDashboard().catch((err) => { toast(err.message, true); showAuth(); });
  else showAuth();
})();
