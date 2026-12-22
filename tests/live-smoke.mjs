// 端到端烟测：用真实 DeepSeek 接口验证 core 的提示词与 SSE 解析。
import { chatEndpoint } from '../dist-core/endpoint.js';
import { chatDeltas } from '../dist-core/sse.js';
import { messages, feedbackMessages } from '../dist-core/dialogue.js';
import { parseFeedback } from '../dist-core/feedback.js';

const KEY = process.env.DEEPSEEK_KEY;
if (!KEY) throw new Error('set DEEPSEEK_KEY');

const profile = { baseUrl: 'https://api.deepseek.com/v1', endpointMode: 'base' };
const plan = { topic: '兴趣爱好', topicId: 'hobbies', goal: '说明兴趣的原因', level: 'B1', mode: 'guided', maxCorrections: 2 };

const t0 = Date.now();
const res = await fetch(chatEndpoint(profile), {
  method: 'POST',
  redirect: 'error',
  headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'deepseek-flash', messages: messages(plan, [], 'start'), stream: true }),
});
if (!res.ok) throw new Error('HTTP ' + res.status);
let reply = '';
let firstToken = 0;
for await (const delta of chatDeltas(res.body)) {
  if (!firstToken) firstToken = Date.now() - t0;
  reply += delta;
}
const turnMs = Date.now() - t0;
console.log(JSON.stringify({ firstTokenMs: firstToken, turnMs, reply }, null, 2));

const fbRes = await fetch(chatEndpoint(profile), {
  method: 'POST',
  redirect: 'error',
  headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: 'deepseek-flash',
    messages: feedbackMessages('I very like play basketball, because it make me happy.', reply, 2),
    stream: false,
  }),
});
const data = await fbRes.json();
const raw = data?.choices?.[0]?.message?.content ?? '';
const fb = parseFeedback(raw, 'I very like play basketball, because it make me happy.', 2);
console.log(JSON.stringify({ rawPreview: raw.slice(0, 120), corrections: fb.corrections, replyZh: fb.replyZh, vocab: fb.vocab }, null, 2));
