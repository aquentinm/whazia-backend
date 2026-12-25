(() => {
  const $ = (sel) => document.querySelector(sel);
  let token = sessionStorage.getItem('whazia_admin');
  const PLANS = ['starter', 'business'];
  const STATUS = { trialing: 'essai', trial_ended: 'essai terminé', active: 'actif', past_due: 'échu (sursis)', expired: 'expiré' };

  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = `toast${isError ? ' error' : ''}`;
    t.style.whiteSpace = 'pre-line';
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, isError ? 30000 : 5000);
  }

  async function api(method, path, body) {
    const res = await fetch(`/api/v1/admin${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 404) { logout(); throw new Error('Jeton refusé (ou ADMIN_TOKEN non configuré).'); }
    if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
    return data;
  }

  const fcfa = (n) => `${Number(n).toLocaleString('fr-FR')} FCFA`;
  const day = (d) => (d ? new Date(d).toLocaleDateString('fr-FR') : '—');
  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
  const btn = (text, fn, cls = '') => {
    const b = el('button', { type: 'button', textContent: text, className: cls });
    b.addEventListener('click', async () => { b.disabled = true; try { await fn(); } catch (err) { toast(err.message, true); } finally { b.disabled = false; } });
    return b;
  };

  // Capture du marchand, affichée à la demande sous le paiement.
  const showProof = (p) => {
    if (!p.has_proof) return '';
    const box = el('div', {});
    box.append(btn('Voir la capture', async () => {
      const { image } = await api('GET', `/payments/${p.id}/proof`);
      const img = el('img', { src: image, alt: `Capture du paiement ${p.reference}` });
      img.style.maxWidth = '320px'; img.style.display = 'block';
      box.replaceChildren(img);
    }, 'link'));
    return box;
  };

  async function load() {
    const [pending, merchants, proofs, notices] = await Promise.all([
      api('GET', '/payments?status=pending'), api('GET', '/merchants'), api('GET', '/payments?proof=accepted'), api('GET', '/notices'),
    ]);
    const NOTICE = { matched: 'Rattaché', unmatched: 'À identifier', ignored: 'Ignoré', unauthenticated: 'Refusé', error: 'Illisible' };
    $('#notices').replaceChildren(...(notices.recent.length ? notices.recent.map((n) => el('tr', {},
      el('td', {}, el('strong', { textContent: n.amount ? fcfa(n.amount) : 'E-mail' }), el('div', { className: 'sub', textContent: day(n.received_at) })),
      el('td', {}, n.merchant_name || '', el('div', { className: 'sub', textContent: n.reference || '' })),
      el('td', {}, NOTICE[n.status], el('div', { className: 'sub', textContent: n.detail || '' })),
    )) : [el('tr', {}, el('td', { className: 'empty', textContent: 'Aucune notification reçue.' }))]));
    $('#proofs').replaceChildren(...(proofs.length ? proofs.map((p) => el('tr', {},
      el('td', {}, el('strong', { textContent: p.proof_ref || p.reference }), el('div', { className: 'sub', textContent: day(p.completed_at) })),
      el('td', {}, p.merchant_name, el('div', { className: 'sub', textContent: p.merchant_email })),
      el('td', {}, `${fcfa(p.amount)} · ${p.plan}`, showProof(p)),
      el('td', {},
        btn('Argent reçu', async () => { await api('POST', `/payments/${p.id}/proof/verify`, {}); toast('Paiement validé.'); await load(); }),
        btn('Non reçu', async () => {
          if (!window.confirm(`Annuler l'abonnement de ${p.merchant_name} ? Son agent s'arrêtera si aucune période payée ne reste.`)) return;
          await api('POST', `/payments/${p.id}/proof/revoke`, {}); toast('Activation annulée.'); await load();
        }, 'danger')),
    )) : [el('tr', {}, el('td', { className: 'empty', textContent: 'Aucun paiement à contrôler.' }))]));
    $('#pending').replaceChildren(...(pending.length ? pending.map((p) => el('tr', {},
      el('td', {}, el('strong', { textContent: p.reference }), el('div', { className: 'sub', textContent: day(p.created_at) })),
      el('td', {}, `${p.merchant_name}`, el('div', { className: 'sub', textContent: p.merchant_email })),
      el('td', {}, `${fcfa(p.amount)} · ${p.plan}, ${p.months} mois`, el('div', { className: 'sub', textContent: [p.provider, p.phone, ...(p.proof_reasons || [])].filter(Boolean).join(' · ') }), showProof(p)),
      el('td', {},
        btn('Confirmer la réception', async () => {
          if (!window.confirm(`Confirmer la réception de ${fcfa(p.amount)} (réf. ${p.reference}) ?`)) return;
          await api('POST', `/payments/${p.id}/confirm`, {}); toast('Abonnement activé.'); await load();
        }),
        btn('Refuser', async () => {
          const reason = window.prompt('Motif du refus ?', 'Paiement non reçu');
          if (!reason) return;
          await api('POST', `/payments/${p.id}/reject`, { reason }); await load();
        }, 'danger')),
    )) : [el('tr', {}, el('td', { className: 'empty', textContent: 'Aucun paiement en attente.' }))]));

    $('#merchants').replaceChildren(...merchants.map((m) => {
      const plan = el('select', {}, ...PLANS.map((p) => el('option', { value: p, textContent: p, selected: p === m.plan })));
      const months = el('select', {}, ...[1, 3, 6, 12].map((n) => el('option', { value: n, textContent: `${n} mois` })));
      return el('tr', {},
        el('td', {}, el('strong', { textContent: m.name }), el('div', { className: 'sub', textContent: m.email })),
        el('td', {}, `${STATUS[m.status]}${m.plan ? ` · ${m.plan}` : ''}`,
          el('div', { className: 'sub', textContent: m.paid_until ? `payé jusqu'au ${day(m.paid_until)}` : `essai jusqu'au ${day(m.trial_ends_at)}` })),
        el('td', { textContent: `${m.usage.used} / ${m.usage.included} conv.` }),
        el('td', {}, plan, months,
          btn('Activer', async () => {
            if (!window.confirm(`Activer ${plan.value} pour ${months.value} mois chez ${m.name} ?`)) return;
            await api('POST', `/merchants/${m.id}/activate`, { plan: plan.value, months: Number(months.value) });
            toast('Abonnement activé.'); await load();
          })),
      );
    }));
  }

  const STATE = { replied: 'répondu', human: "confié à l'équipe", skipped: 'ignoré', error: 'erreur' };
  async function loadGmail() {
    const g = await api('GET', '/gmail');
    const box = $('#gmail');
    if (!g.configured) {
      box.replaceChildren(el('p', { className: 'sub', textContent: 'Non configuré : ajoutez GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET et APP_URL sur Railway.' }));
      return;
    }
    if (!g.connected) {
      box.replaceChildren(
        el('p', { textContent: 'Aucune boîte connectée.' }),
        btn('Connecter la boîte Gmail', async () => { window.location.href = (await api('POST', '/gmail/connect')).url; }),
      );
      return;
    }
    const stats = Object.entries(g.last_7_days).map(([k, n]) => `${n} ${STATE[k] || k}`).join(' · ') || 'aucun e-mail';
    box.replaceChildren(
      el('p', {}, 'Connectée : ', el('strong', { textContent: g.address }), el('div', { className: 'sub', textContent: `7 derniers jours : ${stats}` })),
      el('table', { className: 'admin' }, el('tbody', {}, ...g.recent.map((r) => el('tr', {},
        el('td', {}, r.sender || '—', el('div', { className: 'sub', textContent: r.subject || '' })),
        el('td', {}, STATE[r.status] || r.status, el('div', { className: 'sub', textContent: r.detail || '' })),
        el('td', { textContent: new Date(r.created_at).toLocaleString('fr-FR') }),
      )))),
      btn('Relever maintenant', async () => { const r = await api('POST', '/gmail/poll'); toast(r.skipped || `${r.replied} réponse(s), ${r.human} confiée(s), ${r.skipped} ignoré(s)`); await loadGmail(); }),
      btn('Déconnecter', async () => {
        if (!window.confirm('Julie ne répondra plus aux e-mails. Déconnecter ?')) return;
        await api('POST', '/gmail/disconnect'); await loadGmail();
      }, 'link'),
    );
  }

  function logout() {
    token = null; sessionStorage.removeItem('whazia_admin');
    $('#login').hidden = false; $('#panel').hidden = true; $('#logout').hidden = true;
  }

  async function enter() {
    await load();
    await loadGmail().catch((err) => toast(err.message, true));
    $('#login').hidden = true; $('#panel').hidden = false; $('#logout').hidden = false;
  }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    token = e.target.token.value.trim();
    sessionStorage.setItem('whazia_admin', token);
    try { await enter(); } catch (err) { toast(err.message, true); }
  });
  $('#number-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = Object.fromEntries(['email', 'phone_number_id', 'waba_id', 'business_id', 'access_token']
      .map((k) => [k, f[k].value.trim()]).filter(([, v]) => v));
    const submit = f.querySelector('button');
    submit.disabled = true;
    try {
      const n = await api('POST', '/whatsapp-numbers', body);
      f.access_token.value = '';
      toast(n.warning ? [n.warning, ...(n.failures || [])].join('\n') : `Numéro ${n.display_phone_number || n.phone_number_id} connecté et abonné aux messages.`, Boolean(n.warning));
    } catch (err) { toast(err.message, true); } finally { submit.disabled = false; }
  });
  $('#logout').addEventListener('click', logout);
  const q = new URLSearchParams(window.location.search);
  if (q.get('gmail') === 'ok') toast(`Boîte ${q.get('address') || ''} connectée : Julie répond aux e-mails.`);
  if (q.get('gmail') === 'error') toast(`Connexion Gmail échouée : ${q.get('reason') || ''}`, true);
  if (q.has('gmail')) window.history.replaceState(null, '', '/admin');
  if (token) enter().catch((err) => toast(err.message, true));
})();
