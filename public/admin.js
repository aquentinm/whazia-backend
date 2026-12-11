(() => {
  const $ = (sel) => document.querySelector(sel);
  let token = sessionStorage.getItem('whazia_admin');
  const PLANS = ['starter', 'essentiel', 'pro', 'business'];
  const STATUS = { trialing: 'essai', trial_ended: 'essai terminé', active: 'actif', past_due: 'échu (sursis)', expired: 'expiré' };

  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = `toast${isError ? ' error' : ''}`;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, 5000);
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

  async function load() {
    const [pending, merchants] = await Promise.all([api('GET', '/payments?status=pending'), api('GET', '/merchants')]);
    $('#pending').replaceChildren(...(pending.length ? pending.map((p) => el('tr', {},
      el('td', {}, el('strong', { textContent: p.reference }), el('div', { className: 'sub', textContent: day(p.created_at) })),
      el('td', {}, `${p.merchant_name}`, el('div', { className: 'sub', textContent: p.merchant_email })),
      el('td', {}, `${fcfa(p.amount)} · ${p.plan}, ${p.months} mois`, el('div', { className: 'sub', textContent: [p.provider, p.phone].filter(Boolean).join(' · ') })),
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
          }),
          m.paid_until ? '' : btn('+7 j d\'essai', async () => { await api('POST', `/merchants/${m.id}/trial`, { days: 7 }); await load(); }, 'link')),
      );
    }));
  }

  function logout() {
    token = null; sessionStorage.removeItem('whazia_admin');
    $('#login').hidden = false; $('#panel').hidden = true; $('#logout').hidden = true;
  }

  async function enter() {
    await load();
    $('#login').hidden = true; $('#panel').hidden = false; $('#logout').hidden = false;
  }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    token = e.target.token.value.trim();
    sessionStorage.setItem('whazia_admin', token);
    try { await enter(); } catch (err) { toast(err.message, true); }
  });
  $('#logout').addEventListener('click', logout);
  if (token) enter().catch((err) => toast(err.message, true));
})();
