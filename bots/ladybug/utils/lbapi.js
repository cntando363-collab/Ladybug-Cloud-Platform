/**
 * Ladybug API client (https://lbapis.opik.net)
 *
 * Shared by .shazam, .chatgpt, .lyrics and .yts.
 * Auth: X-API-Key header, taken from the bot's environment:
 *   LB_API_KEY=...                         (required)
 *   LB_API_URL=https://lbapis.opik.net     (optional)
 */

const config = require('../config');

const BASE = String(process.env.LB_API_URL || config.lbApiUrl || 'https://lbapis.opik.net').replace(/\/$/, '');
const KEY = String(process.env.LB_API_KEY || config.lbApiKey || '').trim();

function enabled() {
  return Boolean(KEY);
}

/**
 * Call the API. Never throws on HTTP errors, only on network failure/timeouts.
 * @returns {Promise<{ok:boolean,status:number,data:any}>}
 */
async function request(pathname, { method = 'GET', query, form, body, timeout = 60000 } = {}) {
  const url = new URL(`${BASE}${pathname}`);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  const init = { method, headers: { 'X-API-Key': KEY, Accept: 'application/json' } };
  if (form instanceof FormData) {
    init.body = form; // multipart
  } else if (form) {
    init.body = new URLSearchParams(Object.entries(form).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  } else if (body) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { data = { raw: text.slice(0, 300) }; }
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/** Human-readable reason for a failed response. */
function errorText(res) {
  const d = res?.data || {};
  const detail = typeof d.detail === 'string' ? d.detail : d.error || d.message || '';
  if (res.status === 401 || res.status === 403) return 'The API key was rejected. Ask the owner to check LB_API_KEY.';
  if (res.status === 429) return 'The service is rate limited right now. Try again in a minute.';
  if (res.status === 404) return detail ? String(detail).slice(0, 200) : 'Nothing found.';
  return detail ? String(detail).slice(0, 200) : `Service error (HTTP ${res.status}).`;
}

module.exports = { BASE, enabled, request, errorText };
