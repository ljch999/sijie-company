// Cloudflare Worker 代理 — 更多免 Key 接口
const PROVIDERS = [
  {
    name: 'Kilo',
    url: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
    model: 'kilo-auto/free',
    headers: { 'Content-Type': 'application/json' },
    timeout: 6000
  },
  {
    name: 'Kilo2',
    url: 'https://api.kilo.ai/api/gateway/v1/chat/completions',
    model: 'stealth/glyph-cluster',
    headers: { 'Content-Type': 'application/json' },
    timeout: 7000
  },
  {
    name: 'Pollinations',
    url: 'https://text.pollinations.ai/openai/chat/completions',
    model: 'openai-fast',
    headers: { 'Content-Type': 'application/json' },
    timeout: 5500
  },
  {
    name: 'OVH',
    url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    model: 'Qwen2.5-7B-Instruct',
    headers: { 'Content-Type': 'application/json' },
    timeout: 7000
  },
  {
    name: 'OVH2',
    url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    model: 'Meta-Llama-3_3-70B-Instruct',
    headers: { 'Content-Type': 'application/json' },
    timeout: 8000
  },
  {
    name: 'Horde',
    url: 'https://oai.aihorde.net/v1/chat/completions',
    model: 'koboldcpp/mythomax-l2-13b',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer 0000000000' },
    timeout: 9000
  },
  {
    name: 'LLM7',
    url: 'https://api.llm7.io/v1/chat/completions',
    model: 'default',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer unused' },
    timeout: 6000
  }
];

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400'
        }
      });
    }

    if (request.method !== 'POST') {
      return new Response('Only POST', { status: 405 });
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
      });
    }

    const messages = body.messages || [];
    const max_tokens = Math.min(body.max_tokens || 80, 100);
    const temperature = body.temperature || 0.6;

    for (const p of PROVIDERS) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), p.timeout);
        const res = await fetch(p.url, {
          method: 'POST',
          headers: p.headers,
          body: JSON.stringify({
            model: p.model,
            messages,
            max_tokens,
            temperature
          }),
          signal: controller.signal
        });
        clearTimeout(timeout);

        if (!res.ok) continue;

        const data = await res.json();
        const reply = data.choices?.[0]?.message?.content;

        if (reply && reply.trim()) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: reply.trim() } }],
            provider: p.name
          }), {
            headers: {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'no-store'
            }
          });
        }
      } catch (e) {
        continue;
      }
    }

    return new Response(JSON.stringify({
      choices: [{ message: { content: '好的老板，我正在处理。' } }],
      provider: 'fallback'
    }), {
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
};