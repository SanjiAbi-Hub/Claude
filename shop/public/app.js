document.documentElement.classList.add('js');
for (const s of document.querySelectorAll('[data-submit]')) s.addEventListener('change', () => s.form.requestSubmit());
for (const b of document.querySelectorAll('[data-print]')) b.addEventListener('click', () => print());
// Doppelklick soll nicht zweimal bestellen
for (const f of document.forms) f.addEventListener('submit', (e) => { if (f.dataset.sent) e.preventDefault(); else f.dataset.sent = '1'; });
addEventListener('pageshow', () => { for (const f of document.forms) delete f.dataset.sent; });

for (const el of document.querySelectorAll('.countdown')) {
  const end = Date.parse(el.dataset.until);
  const label = document.createElement('p');
  label.textContent = el.textContent;
  el.before(label);
  const cells = ['Tage', 'Std.', 'Min.', 'Sek.'].map((n) => {
    const s = document.createElement('span'), b = document.createElement('b');
    s.append(b, n);
    return [s, b];
  });
  el.replaceChildren(...cells.map((c) => c[0]));
  el.classList.add('live');
  const tick = () => {
    const t = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    [Math.floor(t / 86400), Math.floor(t / 3600) % 24, Math.floor(t / 60) % 60, t % 60].forEach((n, i) => { cells[i][1].textContent = String(n).padStart(2, '0'); });
    // Zufällig verteilt neu laden, damit nicht alle in derselben Sekunde kommen
    if (!t) { clearInterval(timer); setTimeout(() => location.reload(), 500 + Math.random() * 2500); }
  };
  const timer = setInterval(tick, 1000);
  tick();
}
