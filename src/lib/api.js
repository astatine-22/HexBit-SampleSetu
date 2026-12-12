// Optional API origin for native/field deployments. Web/Vite keeps relative
// /api paths; a Capacitor phone can point at an LAN/HTTPS server without a rebuild.
const KEY = 'sample_setu.api_base.v1';
const envBase = import.meta.env?.VITE_API_BASE || '';

function readBase() {
  try { return localStorage.getItem(KEY) ?? envBase; } catch { return envBase; }
}
let base = String(readBase() || '').trim().replace(/\/+$/, '');

export function getApiBase() { return base; }
export function setApiBase(url) {
  base = String(url || '').trim().replace(/\/+$/, '');
  try { base ? localStorage.setItem(KEY, base) : localStorage.removeItem(KEY); } catch { /* non-browser */ }
  return base;
}
export function apiUrl(path) {
  const p = String(path || '');
  if (!base) return p;
  return `${base}${p.startsWith('/') ? '' : '/'}${p}`;
}
