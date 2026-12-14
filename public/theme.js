// Applies the saved theme before the page draws, so there's no flash. Dark is the default;
// "felt" is the green table look. Kept as its own file because the site's security policy
// doesn't allow inline scripts.
(() => {
  const KEY = 'bitwager.theme';
  const read = () => { try { return localStorage.getItem(KEY) === 'felt' ? 'felt' : 'dark'; } catch { return 'dark'; } };
  const apply = (t) => {
    document.documentElement.dataset.theme = t;
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', t === 'felt' ? '#0d3f2b' : '#0a0c0d');
    const b = document.getElementById('theme');
    if (b) b.textContent = t === 'felt' ? 'Dark mode' : 'Felt table';
  };
  apply(read());
  document.addEventListener('DOMContentLoaded', () => {
    apply(read());
    document.getElementById('theme')?.addEventListener('click', () => {
      const next = read() === 'felt' ? 'dark' : 'felt';
      try { localStorage.setItem(KEY, next); } catch {}
      apply(next);
    });
  });
})();
