import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './index.css';
import { sanitizeLocalStorage } from './utils/security';
import { installFriendlyToastErrors } from './utils/friendlyError';

// Show all error toasts in simple, plain English
installFriendlyToastErrors();

// Clean and secure localStorage on initial load
sanitizeLocalStorage();

// Silence console text
console.log = () => {};
console.info = () => {};
console.debug = () => {};
console.warn = () => {};

// Self-heal after a new deploy: stale index.html points to chunk files that no
// longer exist (server returns HTML -> MIME error -> blank page). Reload once.
const reloadOnce = () => {
  const key = 'chunk-reload-at';
  const last = Number(sessionStorage.getItem(key) || 0);
  if (Date.now() - last > 10000) {
    sessionStorage.setItem(key, String(Date.now()));
    window.location.reload();
  }
};
window.addEventListener('vite:preloadError', (e) => {
  e.preventDefault();
  reloadOnce();
});
window.addEventListener('unhandledrejection', (e) => {
  const msg = String(e?.reason?.message || e?.reason || '');
  if (/dynamically imported module|Importing a module script failed|MIME type/i.test(msg)) {
    reloadOnce();
  }
});

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>
);
