const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }
    if (url.pathname === '/balance') {
      const result = await getDetailedBalance(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/run') {
      return new Response(JSON.stringify({ ok: true, msg: 'balance check mode' }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    return new Response('ok');
  }
};

async function sha512Hex(text) {
  const hash = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha512Hex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function gateRequest(env, method, path, bodyStr, query) {
  const ts = (Date.now() / 1000).toString();
  const bodyHash = await sha512Hex(bodyStr || '');
  const fullPath = PREFIX + path;
  const q = query || '';
  const signStr = method + '\n' + fullPath + '\n' + q + '\n' + bodyHash + '\n' + ts;
  const sign = await hmacSha512Hex(env.GATE_API_SECRET, signStr);
  const url = GATE_HOST + fullPath + (q ? '?' + q : '');
  const res = await fetch(url, {
    method,
    headers: { 'KEY': env.GATE_API_KEY, 'Timestamp': ts, 'SIGN': sign, 'Content-Type': 'application/json' },
    body: bodyStr || undefined
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text, status: res.status }; }
}

async function getDetailedBalance(env) {
  const result = {};
  try {
    result.unified = await gateRequest(env, 'GET', '/unified/accounts', '');
  } catch (e) { result.unifiedError = e.message; }
  try {
    result.spot = await gateRequest(env, 'GET', '/spot/accounts', '');
  } catch (e) { result.spotError = e.message; }
  try {
    result.futures = await gateRequest(env, 'GET', '/futures/usdt/accounts', '');
  } catch (e) { result.futuresError = e.message; }
  return result;
}
