(function () {
  const root = document.documentElement;
  const safeKey = /^[a-z0-9-]{1,40}$/i;

  function applyTheme(theme) {
    if (!theme || typeof theme !== 'object') return;
    if (typeof theme.dark === 'boolean') {
      root.dataset.theme = theme.dark ? 'dark' : 'light';
      root.style.colorScheme = theme.dark ? 'dark' : 'light only';
    }
    if (typeof theme.lang === 'string' && theme.lang) root.lang = theme.lang;
    root.toggleAttribute('data-magpie-wall', Boolean(theme.wall));
    if (theme.tokens && typeof theme.tokens === 'object') {
      for (const [key, value] of Object.entries(theme.tokens)) {
        if (safeKey.test(key) && typeof value === 'string') root.style.setProperty('--magpie-' + key, value);
      }
    }
  }

  try {
    const raw = location.hash.replace(/^#/, '');
    if (raw.startsWith('theme=')) applyTheme(JSON.parse(decodeURIComponent(raw.slice(6))));
  } catch {
    /* A broken or missing theme fragment just falls back to the system theme. */
  }

  addEventListener('message', event => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.magpie !== 1 || message.event !== 'theme') return;
    applyTheme(message.data);
  });
})();
