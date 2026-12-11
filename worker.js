const GATE_HOST = 'https://api.gateio.ws';
const PREFIX = '/api/v4';
const COST_PCT = 0.10;
const LEVERAGE = 2;
const OPEN_BEFORE_SEC = 999999;
const MAX_MIN_ORDER = 5;

let contractInfo = {};

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runArbitrage(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' } });
    }
    if (url.pathname === '/balance') {
      const b = await getBalance(env);
      return new Response(JSON.stringify(b), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname === '/run') {
      const result = await runArbitrage(env);
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.searchParams.get('url')) {
      try {
        const res = await fetch(url.searchParams.get('url'));
        return new Response(await res.text(), { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
      }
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
  try { return JSON.parse(text); } catch { return { raw: text.substring(0, 200), status: res.status }; }
}

async function getBalance(env) {
  const unified = await gateRequest(env, 'GET', '/unified/accounts', '');
  let usdt = 0;
  if (unified && unified.balances && unified.balances.USDT) {
    usdt = parseFloat(unified.balances.USDT.available) || 0;
  }
  return { ok: true, total: usdt.toFixed(1), raw: usdt };
}

async function loadContractInfo() {
  if (Object.keys(contractInfo).length > 0) return;
  const res = await fetch(GATE_HOST + PREFIX + '/futures/usdt/contracts');
  const data = await res.json();
  data.forEach(c => {
    contractInfo[c.name] = {
      sizeMin: c.order_size_min || 1,
      quanto: parseFloat(c.quanto_multiplier || 1)
    };
  });
}

function getMinOrderValue(pair, price) {
  const info = contractInfo[pair];
  if (!info) return 999;
  return info.sizeMin * info.quanto * price;
}

async function runArbitrage(env) {
  if (!env.GATE_API_KEY || !env.GATE_API_SECRET) return { ok: false, msg: 'no key' };

  try {
    await loadContractInfo();

    const balance = await getBalance(env);
    if (!balance.ok) return { ok: false, msg: 'balance error' };

    const totalUsdt = balance.raw;
    if (totalUsdt < 3) return { ok: false, msg: 'insufficient balance', total: totalUsdt };

    const useUsdt = Math.min(totalUsdt / 2, 6);

    const [spotRes, futRes] = await Promise.all([
      fetch(GATE_HOST + PREFIX + '/spot/tickers'),
      fetch(GATE_HOST + PREFIX + '/futures/usdt/tickers')
    ]);
    const spot = await spotRes.json();
    const fut = await futRes.json();
    const spotMap = {};
    spot.forEach(t => { if (t.currency_pair && t.last) spotMap[t.currency_pair] = parseFloat(t.last); });

    let candidates = [];
    fut.forEach(f => {
      if (!f.contract || !f.last || f.funding_rate == null) return;
      const pair = f.contract;
      if (!spotMap[pair]) return;
      const price = parseFloat(f.last);
      const minOrder = getMinOrderValue(pair, price);
      if (minOrder > MAX_MIN_ORDER) return;
      const rate = parseFloat(f.funding_rate);
      const absRate = Math.abs(rate * 100);
      if (absRate <= COST_PCT) return;
      const netPct = absRate - COST_PCT;
      candidates.push({ pair, spotPrice: spotMap[pair], ratePct: rate * 100, netPct, dir: rate > 0 ? 'short_fut' : 'long_fut', minOrder });
    });
    candidates.sort((a, b) => b.netPct - a.netPct);

    if (candidates.length === 0) return { ok: true, msg: 'no opportunity' };

    const errors = [];
    for (const best of candidates.slice(0, 2)) {
      if (useUsdt < 3) continue;

      const qty = useUsdt / best.spotPrice;
      const qtyStr = qty.toFixed(2);
      const futSize = best.dir === 'short_fut' ? -parseFloat(qtyStr) : parseFloat(qtyStr);
      const spotSide = best.dir === 'short_fut' ? 'buy' : 'sell';

      const futBody = JSON.stringify({ contract: best.pair, size: futSize, price: '0', tif: 'ioc' });
      const spotBody = JSON.stringify({
        currency_pair: best.pair,
        side: spotSide,
        amount: qtyStr,
        type: 'market',
        time_in_force: 'ioc',
        account: 'unified'
      });

      const [futOrder, spotOrder] = await Promise.all([
        gateRequest(env, 'POST', '/futures/usdt/orders', futBody),
        gateRequest(env, 'POST', '/spot/orders', spotBody)
      ]);

      if (futOrder.id && spotOrder.id) {
        return { ok: true, msg: 'opened', best, futOrder, spotOrder, used: useUsdt.toFixed(1) };
      }
      errors.push({ pair: best.pair, futOrder, spotOrder });
    }

    return { ok: true, msg: 'tried but failed', errors, balance: totalUsdt };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
