// Démo animée de la page d'accueil : un « film » piloté par le temps écoulé,
// qu'on peut mettre en pause, rejouer, et qui tourne en boucle.
(() => {
  const player = document.getElementById('demo-player');
  if (!player) return;
  const DURATION = 25000;
  const chat = document.getElementById('demo-chat');
  const items = [...chat.querySelectorAll('[data-at]')];
  const typing = document.getElementById('demo-typing');
  const status = document.getElementById('demo-status');
  const end = document.getElementById('demo-end');
  const steps = [...player.querySelectorAll('.demo-steps li')];
  const progress = document.getElementById('demo-progress');
  const clock = document.getElementById('demo-clock');
  const toggle = document.getElementById('demo-toggle');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let elapsed = 0;
  let playing = false;
  let last = 0;
  let inView = false;
  let userPaused = false;
  let lastShown = -1;

  function render(t) {
    let shown = 0;
    let isTyping = false;
    items.forEach((el) => {
      const at = Number(el.dataset.at);
      const visible = t >= at;
      el.classList.toggle('on', visible);
      if (visible) shown += 1;
      const ty = Number(el.dataset.typing || 0);
      if (ty && t >= at - ty && t < at) isTyping = true;
    });
    typing.classList.toggle('on', isTyping);
    status.textContent = isTyping ? 'écrit…' : 'en ligne';
    const key = shown * 2 + (isTyping ? 1 : 0);
    if (key !== lastShown) {
      lastShown = key;
      chat.scrollTo({ top: chat.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
    }
    end.classList.toggle('on', t >= Number(end.dataset.at));
    steps.forEach((li) => li.classList.toggle('active', t >= Number(li.dataset.from) && t < Number(li.dataset.to)));
    progress.style.width = `${Math.min(100, (t / DURATION) * 100)}%`;
    const s = Math.floor(t / 1000);
    clock.textContent = `0:${String(s).padStart(2, '0')}`;
  }

  function frame(now) {
    if (!playing) return;
    elapsed += now - last;
    last = now;
    if (elapsed >= DURATION) { elapsed = 0; lastShown = -1; }
    render(elapsed);
    requestAnimationFrame(frame);
  }

  function setPlaying(on) {
    if (on === playing) return;
    playing = on;
    player.classList.toggle('paused', !on);
    toggle.setAttribute('aria-label', on ? 'Pause' : 'Lecture');
    if (on) { last = performance.now(); requestAnimationFrame(frame); }
  }

  function restart() { elapsed = 0; lastShown = -1; render(0); userPaused = false; setPlaying(true); }

  toggle.addEventListener('click', () => { userPaused = playing; setPlaying(!playing); });
  document.getElementById('demo-replay').addEventListener('click', restart);
  document.getElementById('demo-replay-end').addEventListener('click', restart);

  // Lecture automatique seulement quand la démo est visible (et pas en arrière-plan).
  const sync = () => setPlaying(inView && !userPaused && !document.hidden);
  new IntersectionObserver(([e]) => { inView = e.isIntersecting; sync(); }, { threshold: 0.35 }).observe(player);
  document.addEventListener('visibilitychange', sync);

  if (reduced) { userPaused = true; elapsed = 20000; }
  render(elapsed);
  player.classList.add('paused');
})();
