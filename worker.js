const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }
    try {
      if (url.pathname === '/balance') {
        const result = await getDetailedBalance(env);
        return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }
      return new Response(JSON.stringify({ ok: true, path: url.pathname }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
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

async function gateRequest(env, method, path) {
  const ts = (Date.now() / 1000).toString();
  const bodyHash = await sha512Hex('');
  const fullPath = PREFIX + path;
  const signStr = method + '\n' + fullPath + '\n' + '' + '\n' + bodyHash + '\n' + ts;
  const sign = await hmacSha512Hex(env.GATE_API_SECRET, signStr);
  const url = GATE_HOST + fullPath;
  const res = await fetch(url, {
    method,
    headers: { 'KEY': env.GATE_API_KEY, 'Timestamp': ts, 'SIGN': sign, 'Content-Type': 'application/json' }
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text.substring(0, 200), status: res.status }; }
}

async function getDetailedBalance(env) {
  const result = {};
  result.unified = await gateRequest(env, 'GET', '/unified/accounts');
  result.spot = await gateRequest(env, 'GET', '/spot/accounts');
  result.futures = await gateRequest(env, 'GET', '/futures/usdt/accounts');
  return result;
}
