// Gate 套利后台自动下单
// Secret: GATE_API_KEY, GATE_API_SECRET

const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';
const COST_PCT = 0.10;
const POSITION_USDT = 100;

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runArbitrage(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const target = url.searchParams.get('url');

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type'
        }
      });
    }

    if (target) {
      try {
        const res = await fetch(target, {
          headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
        });
        const data = await res.text();
        return new Response(data, {
          status: res.status,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
        });
      }
    }

    if (url.pathname === '/run') {
      const result = await runArbitrage(env);
      return new Response(JSON.stringify(result), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    return new Response('Gate Arbitrage Worker', { status: 200 });
  }
};

async function sha512Hex(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-512', data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha512Hex(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function gateRequest(env, method, path, query, bodyStr) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const hashedBody = await sha512Hex(bodyStr || '');
  const signPath = PREFIX + path;
  const signStr = [method, signPath, query || '', hashedBody, timestamp].join('\n');
  const signature = await hmacSha512Hex(env.GATE_API_SECRET, signStr);

  const url = GATE_HOST + signPath + (query ? '?' + query : '');
  const res = await fetch(url, {
    method,
    headers: {
      'KEY': env.GATE_API_KEY,
      'Timestamp': timestamp,
      'SIGN': signature,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: bodyStr || undefined
  });
  return res.json();
}

async function runArbitrage(env) {
  if (!env.GATE_API_KEY || !env.GATE_API_SECRET) {
    return { ok: false, msg: 'API 密钥未配置' };
  }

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
      if (!best || netPct > best.netPct) {
        best = {
          pair,
          spotPrice: spotMap[pair],
          futPrice: parseFloat(f.last),
          ratePct: rate * 100,
          netPct,
          dir: rate > 0 ? 'short_fut_long_spot' : 'long_fut_short_spot'
        };
      }
    });

    if (!best) return { ok: true, msg: '暂无利润机会' };

    const qty = (POSITION_USDT / best.spotPrice).toFixed(2);

    // 永续下单
    const futSize = best.dir === 'short_fut_long_spot' ? -Math.abs(parseFloat(qty)) : Math.abs(parseFloat(qty));
    const futBody = JSON.stringify({
      contract: best.pair,
      size: futSize,
      price: '0',
      tif: 'ioc'
    });
    const futOrder = await gateRequest(env, 'POST', '/futures/usdt/orders', '', futBody);

    // 现货下单
    const spotSide = best.dir === 'short_fut_long_spot' ? 'buy' : 'sell';
    const spotBody = JSON.stringify({
      currency_pair: best.pair,
      side: spotSide,
      amount: qty,
      type: 'market',
      account: 'spot'
    });
    const spotOrder = await gateRequest(env, 'POST', '/spot/orders', '', spotBody);

    return { ok: true, msg: '已下单', best, futOrder, spotOrder };

  } catch (e) {
    return { ok: false, error: e.message };
  }
}
