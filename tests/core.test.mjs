import test from 'node:test';
import assert from 'node:assert/strict';
import { chatEndpoint } from '../dist-core/endpoint.js';
import { messages, language, helpRequested, feedbackMessages } from '../dist-core/dialogue.js';
import { parseFeedback } from '../dist-core/feedback.js';
import { chatDeltas } from '../dist-core/sse.js';
import { markdown } from '../dist-core/archive.js';
import { to16k, peak } from '../dist-core/resample.js';

const plan = {
  topic: 'Travel',
  topicId: 'travel',
  goal: 'Describe a trip',
  level: 'B1',
  mode: 'guided',
  maxCorrections: 2,
};

const stream = (chunks) =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

test('endpoint: base, full, and rejected forms', () => {
  assert.equal(
    chatEndpoint({ baseUrl: 'https://example.com/custom/v1/', endpointMode: 'base' }),
    'https://example.com/custom/v1/chat/completions',
  );
  assert.equal(chatEndpoint({ baseUrl: 'https://example.com/chat', endpointMode: 'full' }), 'https://example.com/chat');
  assert.throws(() => chatEndpoint({ baseUrl: 'http://example.com', endpointMode: 'base' }));
  assert.throws(() => chatEndpoint({ baseUrl: 'https://example.com/v1?key=secret', endpointMode: 'base' }));
  assert.throws(() => chatEndpoint({ baseUrl: 'https://user:pw@example.com/v1', endpointMode: 'base' }));
});

test('opening turn is proactive', () => {
  const msgs = messages(plan, [], 'start');
  assert.match(msgs[0].content, /Begin now/);
  assert.equal(msgs.at(-1).role, 'user');
});

test('language and help detection', () => {
  assert.equal(language('I like 徒步'), 'mixed');
  assert.equal(language('hello'), 'en');
  assert.equal(language('你好'), 'zh');
  assert.equal(helpRequested('我喜欢徒步'), false);
  assert.equal(helpRequested('这个用英语怎么说'), true);
  assert.equal(helpRequested('I don\'t know how to say this'), true);
  assert.equal(helpRequested('', true), true);
});

test('feedback keeps only verifiable corrections and reference-only tips', () => {
  const raw = JSON.stringify({
    corrections: [
      { original: 'I goes', revised: 'I go', reasonZh: '主谓一致', kind: 'grammar' },
      { original: 'not in text', revised: 'x', reasonZh: 'x', kind: 'grammar' },
    ],
    hint: '试试用 I have been…',
    replyZh: '好的，继续说说你的旅行。',
    userEn: 'I like hiking.',
    pronunciationTips: [
      { word: 'go', tipZh: '参考：短音', evidence: 'reference_only' },
      { word: 'go', tipZh: '声学得分 80', evidence: 'acoustic' },
    ],
    vocab: [{ term: 'hike', meaningZh: '徒步', example: 'I hiked last week.' }],
  });
  const fb = parseFeedback(raw, 'I goes home', 2);
  assert.equal(fb.corrections.length, 1);
  assert.equal(fb.corrections[0].revised, 'I go');
  assert.equal(fb.pronunciationTips.length, 1);
  assert.equal(fb.pronunciationTips[0].evidence, 'reference_only');
  assert.equal(fb.hint, '试试用 I have been…');
  assert.equal(fb.replyZh, '好的，继续说说你的旅行。');
  assert.equal(fb.userEn, 'I like hiking.');
  assert.equal(parseFeedback(raw, 'I goes home', 0).corrections.length, 0);
});

test('feedback handles fenced JSON and garbage', () => {
  const fenced = '```json\n{"corrections":[],"replyZh":"你好"}\n```';
  assert.equal(parseFeedback(fenced, 'x', 2).replyZh, '你好');
  assert.deepEqual(parseFeedback('not json', 'x', 2).corrections, []);
});

test('SSE: chunk splitting, reasoning ignored, CRLF', async () => {
  const s = stream([
    'data: {"choices":[{"delta":{"reasoning_content":"x"}}]}\r\n\r',
    '\ndata: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
    'data: [DONE]\n\n',
  ]);
  let out = '';
  for await (const d of chatDeltas(s)) out += d;
  assert.equal(out, 'Hi');
});

test('SSE: truncated and empty streams fail', async () => {
  await assert.rejects(async () => {
    for await (const _ of chatDeltas(stream(['data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n']))) {
    }
  }, /without completion/);
  await assert.rejects(async () => {
    for await (const _ of chatDeltas(stream(['data: [DONE]\n\n']))) {
    }
  }, /no spoken content/);
});

test('markdown: bilingual table, escaping, corrections section', () => {
  const md = markdown({
    id: 's1',
    topic: 'Test | Topic',
    topicId: 'test',
    level: 'B1',
    mode: 'guided',
    goal: 'g',
    providerName: 'DeepSeek',
    model: 'deepseek-flash',
    startedAt: '2026-12-11T10:00:00.000Z',
    endedAt: '2026-12-11T10:20:00.000Z',
    turns: [
      {
        id: 'u1',
        role: 'user',
        text: '我|like <tag>',
        lang: 'mixed',
        translation: 'I like <tag>',
        createdAt: '2026-12-11T10:01:00.000Z',
        feedback: {
          corrections: [{ original: '我|like <tag>', revised: 'I like it', reasonZh: '表达自然', kind: 'naturalness' }],
          vocab: [],
          pronunciationTips: [],
          hint: '用 I like…',
        },
      },
      {
        id: 'a1',
        role: 'assistant',
        text: 'Nice. What else?',
        lang: 'en',
        createdAt: '2026-12-11T10:01:05.000Z',
        feedback: { corrections: [], vocab: [{ term: 'nice', meaningZh: '不错', example: 'Nice work.' }], pronunciationTips: [], replyZh: '很好，还有呢？' },
      },
    ],
  });
  assert.ok(md.includes('| 我 | 我\\|like &lt;tag&gt; | I like &lt;tag&gt; |'));
  assert.ok(md.includes('| 很好，还有呢？ |'));
  assert.ok(md.includes('## 纠错'));
  assert.ok(md.includes('| nice | 不错 | Nice work. |'));
  assert.match(md, /duration_min: 20/);
});

test('resample: 48k to 16k halves nothing but divides length by three', () => {
  const input = new Float32Array(4800);
  input.fill(0.5);
  const out = to16k(input, 48000);
  assert.equal(out.length, 1600);
  assert.ok(Math.abs(out[0] - 0.5) < 1e-6);
  assert.equal(peak(input), 0.5);
  assert.equal(to16k(input, 16000), input);
});

test('normalize lifts very quiet recordings but leaves loud ones alone', async () => {
  const { normalize } = await import('../dist-core/resample.js');
  const quiet = new Float32Array(1000).fill(0.02);
  const lifted = normalize(quiet);
  assert.ok(peak(lifted) > 0.5, `peak=${peak(lifted)}`);
  const tiny = new Float32Array(1000).fill(0.002);
  assert.ok(peak(normalize(tiny)) <= 0.081, '极弱信号只放大 40 倍，避免放大底噪');
  const loud = new Float32Array(1000).fill(0.4);
  assert.equal(normalize(loud), loud);
  const silent = new Float32Array(1000);
  assert.equal(normalize(silent), silent);
});

test('feedback prompt carries the correction budget', () => {
  const msgs = feedbackMessages('I goes', 'You go.', 1);
  assert.match(msgs[0].content, /at most 1 corrections/);
  assert.match(msgs[1].content, /I goes/);
  assert.match(msgs[0].content, /userEn is REQUIRED/);
});

test('collapseRepeats removes looped and truncated duplicates', async () => {
  const { collapseRepeats } = await import('../dist-core/dialogue.js');
  assert.equal(collapseRepeats('I like tea. I like tea.'), 'I like tea.');
  assert.equal(collapseRepeats('He runs.He runs.He runs.'), 'He runs.');
  assert.equal(
    collapseRepeats('我周末喜欢和朋友一起打篮球。我周末喜欢和朋友一起打。'),
    '我周末喜欢和朋友一起打篮球。',
  );
  assert.equal(collapseRepeats('I like tea. She likes coffee.'), 'I like tea. She likes coffee.');
  assert.equal(collapseRepeats(''), '');
});

test('translation prompt asks for one English sentence', async () => {
  const { translationMessages } = await import('../dist-core/dialogue.js');
  const msgs = translationMessages('我周末喜欢打篮球。');
  assert.match(msgs[0].content, /only the English sentence/i);
  assert.equal(msgs[1].content, '我周末喜欢打篮球。');
});

test('wantsChinese 识别中文请求', async () => {
  const { wantsChinese } = await import('../dist-core/dialogue.js');
  assert.equal(wantsChinese('用中文说吧'), true);
  assert.equal(wantsChinese('我听不懂'), true);
  assert.equal(wantsChinese('switch to Chinese please'), true);
  assert.equal(wantsChinese('Please explain in Chinese'), true);
  assert.equal(wantsChinese('I like basketball'), false);
  assert.equal(wantsChinese('这个用英语怎么说'), false);
});

test('systemPrompt 按讲解语言给出策略，explain 指令带中文', async () => {
  const { systemPrompt, messages } = await import('../dist-core/dialogue.js');
  const base = {
    topic: 'Travel', topicId: 'travel', goal: 'g', level: 'B1', mode: 'guided', maxCorrections: 2,
  };
  const en = systemPrompt({ ...base, replyLang: 'en' });
  const bilingual = systemPrompt({ ...base, replyLang: 'bilingual' });
  const zh = systemPrompt({ ...base, replyLang: 'zh' });

  assert.match(en, /Language mode: English practice/);
  assert.match(bilingual, /Language mode: bilingual/);
  assert.match(bilingual, /中文：/);
  assert.match(zh, /Language mode: mostly Chinese/);
  for (const p of [en, bilingual, zh]) assert.match(p, /switch language/i);

  const explain = messages({ ...base, replyLang: 'en' }, [], 'explain');
  assert.match(explain[0].content, /asked you to speak Chinese/);
  assert.equal(explain.at(-1).role, 'user');
});

test('splitSentences: 英文标点、缩写、数字、中文句号', async () => {
  const { splitSentences } = await import('../dist-core/segments.js');
  const en = splitSentences('Nice work! What do you like? I like it.');
  assert.deepEqual(en.map((s) => s.text), ['Nice work!', 'What do you like?', 'I like it.']);

  const abbrev = splitSentences('I met Mr. Smith at 3.5 metres away. He was kind.');
  assert.equal(abbrev.length, 2, JSON.stringify(abbrev));
  assert.match(abbrev[0].text, /Mr\. Smith/);

  const zh = splitSentences('很好！你说得不错。继续说说原因？');
  assert.deepEqual(zh.map((s) => s.text), ['很好！', '你说得不错。', '继续说说原因？']);

  const mixed = splitSentences('你 can say "I like it." Tell me why.');
  assert.equal(mixed.length, 2, JSON.stringify(mixed));

  assert.deepEqual(splitSentences('').map((s) => s.text), []);
  assert.deepEqual(splitSentences('嗯。').map((s) => s.text), ['嗯。']);
});

test('splitSentences: 点分缩写 / 域名 / 版本号不误切', async () => {
  const { splitSentences } = await import('../dist-core/segments.js');
  const us = splitSentences('The U.S. and the U.K. signed it. Then they left.');
  assert.equal(us.length, 2, JSON.stringify(us));
  assert.match(us[0].text, /U\.S\./);
  const url = splitSentences('Open www.example.com for details. Then read on.');
  assert.equal(url.length, 2, JSON.stringify(url));
  assert.match(url[0].text, /www\.example\.com/);
  const ver = splitSentences('Install version 2.0 first. Then restart.');
  assert.equal(ver.length, 2, JSON.stringify(ver));
  const time = splitSentences('We met at 3.5 p.m. near the park. It was late.');
  assert.equal(time.length, 2, JSON.stringify(time));
});
