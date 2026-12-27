for (const b of document.querySelectorAll('[data-confirm]')) b.addEventListener('click', (e) => { if (!confirm(b.dataset.confirm)) e.preventDefault(); });
for (const b of document.querySelectorAll('[data-print]')) b.addEventListener('click', () => print());
