// Light or dark, as chosen on the Account page and kept in this browser. Light
// unless the person picks dark: the device's own theme is not followed.
// Loaded in the <head> of every page, before anything is drawn, so a dark page
// never flashes white.
const theme = {
  get now() {
    try { return localStorage.getItem('theme') === 'dark' ? 'dark' : 'light'; } catch { return 'light'; }
  },
  set(value) {
    try { localStorage.setItem('theme', value); } catch {}
    theme.apply();
  },
  apply() {
    document.documentElement.dataset.theme = theme.now;
    // The phone's status bar matches the page: these are --surface in style.css.
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme.now === 'dark' ? '#101613' : '#ffffff');
  },
};
theme.apply();
// Changed in another tab, or on Account before coming back with the back button.
addEventListener('storage', theme.apply);
addEventListener('pageshow', theme.apply);
