'use strict';

/** LLM 调用：OpenAI 兼容 chat/completions，Node 18+ 原生 fetch，零依赖。 */
const DEFAULT_ENDPOINT = 'https://api.openai.com/v1/chat/completions';

async function complete(cfg, { persona, context, question }) {
  const endpoint = cfg.endpoint || DEFAULT_ENDPOINT;
  const messages = [
    { role: 'system', content: persona || '你是一个友善、简明的群聊助手。' },
  ];
  if (context && context.length) {
    messages.push({ role: 'system', content: '最近的群聊上下文：\n' + context.join('\n') });
  }
  messages.push({ role: 'user', content: question });

  const body = {
    model: cfg.model || 'gpt-4o-mini',
    messages,
    max_tokens: cfg.maxTokens || 300,
    temperature: cfg.temperature == null ? 0.7 : cfg.temperature,
  };
  // 推理模型（如混元 Hy4）默认先花几百上千 token 思考：慢、贵，而且思考文字不该进群。
  // cfg.reasoningEffort 默认 'none'（关掉思考）；设 low/medium/high 可重新打开。
  const effort = cfg.reasoningEffort === undefined ? 'none' : cfg.reasoningEffort;
  if (effort) body.reasoning_effort = effort;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + (cfg.apiKey || ''),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error('LLM ' + res.status + ': ' + t.slice(0, 300));
  }
  const json = await res.json();
  const choice = json && json.choices && json.choices[0];
  const msg = choice && choice.message;
  const content = msg && msg.content;
  // 不回退把 reasoning 当正文：那是模型的内部思考，发到群里是噪音。
  if (!content || !String(content).trim()) {
    const reason = choice && choice.finish_reason;
    throw new Error(
      'LLM 返回空内容' + (reason ? ' (finish_reason=' + reason + '，可尝试增大 max_tokens)' : '')
    );
  }
  return String(content).trim();
}

module.exports = { complete };
