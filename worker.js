const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }
    if (url.pathname === '/close') {
      const result = await closeAll(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/balance') {
      const result = await getBalance(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/positions') {
      const result = await getPositions(env);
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

async function getPositions(env) {
  const positions = await gateRequest(env, 'GET', '/futures/usdt/positions');
  if (!Array.isArray(positions)) return positions;
  return positions.filter(p => p.size && Math.abs(p.size) > 0).map(p => ({
    contract: p.contract, size: p.size, leverage: p.leverage, mode: p.mode
  }));
}

async function closeAll(env) {
  const results = [];
  const bal = await getBalance(env);

  // 卖掉所有非 USDT 的币
  for (const [coin, amount] of Object.entries(bal.balances)) {
    if (coin === 'USDT' || coin === 'GT' || amount < 1) continue;
    const pair = coin + '_USDT';
    const order = await gateRequest(env, 'POST', '/spot/orders', JSON.stringify({
      currency_pair: pair,
      side: 'sell',
      amount: amount.toFixed(2),
      type: 'market',
      time_in_force: 'ioc',
      account: 'unified'
    }));
    results.push({ type: 'spot', coin, amount, order });
  }

  // 平掉永续仓位
  const positions = await gateRequest(env, 'GET', '/futures/usdt/positions');
  if (Array.isArray(positions)) {
    for (const p of positions) {
      if (p.size && Math.abs(p.size) > 0) {
        const order = await gateRequest(env, 'POST', '/futures/usdt/orders', JSON.stringify({
          contract: p.contract,
          size: -p.size,
          price: '0',
          tif: 'ioc',
          reduce_only: true,
          pos_margin_mode: p.pos_margin_mode || 'isolated'
        }));
        results.push({ type: 'futures', contract: p.contract, size: p.size, order });
      }
    }
  }

  return { ok: true, results };
}
