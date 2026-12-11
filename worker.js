const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';
const COST_PCT = 0.10;
const POSITION_USDT = 100;
const LEVERAGE = 2;

// 简单状态（重启会重置，建议用 KV 持久化）
let tradingEnabled = false;

export default {
  async scheduled(event, env, ctx) {
    if (tradingEnabled) {
      ctx.waitUntil(runArbitrage(env));
    }
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const target = url.searchParams.get('url');

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }

    if (url.pathname === '/toggle') {
      const on = url.searchParams.get('on') === '1';
      tradingEnabled = on;
      return new Response(JSON.stringify({ ok: true, enabled: tradingEnabled }), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    if (url.pathname === '/status') {
      return new Response(JSON.stringify({ enabled: tradingEnabled }), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    if (target) {
      try {
        const res = await fetch(target);
        const data = await res.text();
        return new Response(data, { status: res.status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }
    }

    if (url.pathname === '/run') {
      if (!tradingEnabled) return new Response(JSON.stringify({ ok: false, msg: 'trading disabled' }), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      const result = await runArbitrage(env);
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
    headers: {
      'KEY': env.GATE_API_KEY,
      'Timestamp': ts,
      'SIGN': sign,
      'Content-Type': 'application/json'
    },
    body: bodyStr || undefined
  });
  return res.json();
}

async function runArbitrage(env) {
  if (!env.GATE_API_KEY || !env.GATE_API_SECRET) return { ok: false, msg: 'no key' };
  try {
    const [spotRes, futRes] = await Promise.all([
      fetch(GATE_HOST + PREFIX + '/spot/tickers'),
      fetch(GATE_HOST + PREFIX + '/futures/usdt/tickers')
    ]);
    const spot = await spotRes.json();
    const fut = await futRes.json();
    const spotMap = {};
    spot.forEach(t => { if (t.currency_pair && t.last) spotMap[t.currency_pair] = parseFloat(t.last); });

    let best = null;
    fut.forEach(f => {
      if (!f.contract || !f.last || f.funding_rate == null) return;
      const pair = f.contract;
      if (!spotMap[pair]) return;
      const rate = parseFloat(f.funding_rate);
      const absRate = Math.abs(rate * 100);
      if (absRate <= COST_PCT) return;
      const netPct = absRate - COST_PCT;
      const leveragedPct = netPct * LEVERAGE;
      if (!best || leveragedPct > best.leveragedPct) {
        best = { pair, spotPrice: spotMap[pair], ratePct: rate * 100, netPct, leveragedPct, dir: rate > 0 ? 'short_fut' : 'long_fut' };
      }
    });
    if (!best) return { ok: true, msg: 'no opportunity' };

    await gateRequest(env, 'POST', '/futures/usdt/positions/' + best.pair + '/leverage', '', 'leverage=' + LEVERAGE);

    const notional = POSITION_USDT * LEVERAGE;
    const qty = (notional / best.spotPrice).toFixed(2);
    const futSize = best.dir === 'short_fut' ? -parseFloat(qty) : parseFloat(qty);

    const futBody = JSON.stringify({ contract: best.pair, size: futSize, price: '0', tif: 'ioc' });
    const futOrder = await gateRequest(env, 'POST', '/futures/usdt/orders', futBody);

    const spotSide = best.dir === 'short_fut' ? 'buy' : 'sell';
    const spotBody = JSON.stringify({ currency_pair: best.pair, side: spotSide, amount: qty, type: 'market', time_in_force: 'ioc', account: 'spot' });
    const spotOrder = await gateRequest(env, 'POST', '/spot/orders', spotBody);

    return { ok: true, msg: 'done', best, futOrder, spotOrder };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
