// Cloudflare Worker 代理 — 绕过 CORS，自动切换免费 AI 接口
const PROVIDERS = [
  {
    name: 'Kilo',
    url: 'https://ai-gateway.kilo.ai/api/v1/chat/completions',
    model: 'kilo-auto/free',
    headers: { 'Content-Type': 'application/json' }
  },
  {
    name: 'OVHcloud',
    url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    model: 'Qwen2.5-7B-Instruct',
    headers: { 'Content-Type': 'application/json' }
  },
  {
    name: 'Pollinations',
    url: 'https://text.pollinations.ai/openai/chat/completions',
    model: 'openai-fast',
    headers: { 'Content-Type': 'application/json' }
  },
  {
    name: 'LLM7',
    url: 'https://api.llm7.io/v1/chat/completions',
    model: 'default',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer unused' }
  },
  {
    name: 'AI Horde',
    url: 'https://oai.aihorde.net/v1/chat/completions',
    model: 'koboldcpp/mythomax-l2-13b',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer 0000000000' }
  }
];

export default {
  async fetch(request, env, ctx) {
    // CORS 预检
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
    const max_tokens = body.max_tokens || 150;
    const temperature = body.temperature || 0.7;

    // 依次尝试所有提供商
    for (const p of PROVIDERS) {
      try {
        const res = await fetch(p.url, {
          method: 'POST',
          headers: p.headers,
          body: JSON.stringify({
            model: p.model,
            messages,
            max_tokens,
            temperature
          })
        });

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
              'Access-Control-Allow-Origin': '*'
            }
          });
        }
      } catch (e) {
        continue;
      }
    }

    // 全部失败
    return new Response(JSON.stringify({
      choices: [{ message: { content: '所有免费接口暂时不可用，本地回复：好的老板，我正在处理。' } }],
      provider: 'fallback'
    }), {
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
};