const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }
    if (url.pathname === '/sell') {
      const result = await sellTLM(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/balance') {
      const result = await getBalance(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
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

async function gateRequest(env, method, path, bodyStr) {
  const ts = (Date.now() / 1000).toString();
  const bodyHash = await sha512Hex(bodyStr || '');
  const fullPath = PREFIX + path;
  const signStr = method + '\n' + fullPath + '\n' + '' + '\n' + bodyHash + '\n' + ts;
  const sign = await hmacSha512Hex(env.GATE_API_SECRET, signStr);
  const url = GATE_HOST + fullPath;
  const res = await fetch(url, {
    method,
    headers: { 'KEY': env.GATE_API_KEY, 'Timestamp': ts, 'SIGN': sign, 'Content-Type': 'application/json' },
    body: bodyStr || undefined
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text.substring(0, 200) }; }
}

async function getBalance(env) {
  const unified = await gateRequest(env, 'GET', '/unified/accounts', '');
  const balances = {};
  if (unified && unified.balances) {
    for (const [coin, info] of Object.entries(unified.balances)) {
      const avail = parseFloat(info.available);
      if (avail > 0) balances[coin] = avail;
    }
  }
  return { balances, total: unified.unified_account_total };
}

async function sellTLM(env) {
  const bal = await getBalance(env);
  const tlm = bal.balances.TLM || 0;
  if (tlm < 1) return { ok: false, msg: 'no TLM', tlm };

  const spotBody = JSON.stringify({
    currency_pair: 'TLM_USDT',
    side: 'sell',
    amount: tlm.toFixed(2),
    type: 'market',
    time_in_force: 'ioc',
    account: 'unified'
  });

  const order = await gateRequest(env, 'POST', '/spot/orders', spotBody);
  return { ok: true, tlm, order };
}
