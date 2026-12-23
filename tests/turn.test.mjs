import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTurnMessages, validateTurn, speechText } from '../dist-core/turn.js';
import {
  createState,
  detectLangRequest,
  detectStopCorrections,
  detectResumeCorrections,
  planTurn,
  applyTurn,
  repeatedTarget,
} from '../dist-core/controller.js';

const transcript = 'I very like basketball.';

const baseTurn = {
  intent: 'chat',
  nextMode: 'auto',
  speech: [{ lang: 'en', text: 'I really like basketball. Who do you play with?' }],
  userEn: transcript,
  userZh: '我非常喜欢篮球。',
  assistantEn: 'Who do you play with?',
  assistantZh: '你和谁一起打球？',
  corrections: [{ original: 'very like', improved: 'really like', reasonZh: '用 really 修饰 like' }],
  pronunciation: [],
  practice: { stage: 'conversation', target: '', topic: 'basketball' },
};

const raw = (patch = {}) => JSON.stringify({ ...baseTurn, ...patch });

test('turn: 合法回合通过校验并保留 speech blocks', () => {
  const turn = validateTurn(raw(), transcript);
  assert.equal(turn.intent, 'chat');
  assert.equal(turn.speech.length, 1);
  assert.equal(turn.corrections[0].improved, 'really like');
  assert.equal(speechText(turn), 'I really like basketball. Who do you play with?');
});

test('turn: 拒绝编造的纠错（原文不在转写里）', () => {
  assert.throws(
    () => validateTurn(raw({ corrections: [{ original: 'invented phrase', improved: 'a', reasonZh: 'b' }] }), transcript),
    /correction not in transcript/,
  );
});

test('turn: pronunciation 的 evidence 一律强制为 reference_only', () => {
  const turn = validateTurn(raw({ pronunciation: [{ word: 'like', tip: 'bad', evidence: 'detected' }] }), transcript);
  assert.equal(turn.pronunciation[0].evidence, 'reference_only');
});

test('turn: help 意图必须含中文 speech block', () => {
  assert.throws(() => validateTurn(raw({ intent: 'help' }), transcript), /help without Chinese/);
  const ok = validateTurn(
    raw({
      intent: 'help',
      speech: [
        { lang: 'zh', text: '你想说的是每周打两次球。' },
        { lang: 'en', text: 'Say: I play twice a week.' },
      ],
    }),
    transcript,
  );
  assert.equal(ok.speech.length, 2);
});

test('turn: 缺翻译字段直接拒绝', () => {
  assert.throws(() => validateTurn(raw({ userZh: '' }), transcript), /missing userZh/);
  assert.throws(() => validateTurn(raw({ assistantZh: '   ' }), transcript), /missing assistantZh/);
});

test('turn: 开场允许空 userEn/userZh', () => {
  const turn = validateTurn(raw({ userEn: '', userZh: '' }), '', true);
  assert.equal(turn.userEn, '');
});

test('turn: 拒绝把 JSON/代码放进 speech，拒绝超过 6 个 block', () => {
  assert.throws(() => validateTurn(raw({ speech: [{ lang: 'en', text: '```json {"a":1}' }] }), transcript), /markup/);
  const many = Array.from({ length: 7 }, () => ({ lang: 'en', text: 'Hello there.' }));
  assert.throws(() => validateTurn(raw({ speech: many }), transcript), /speech length/);
});

test('turn: 提示词包含协议字段与历史', () => {
  const messages = buildTurnMessages({
    topic: 'hobbies',
    level: 'B1',
    practiceType: 'guided',
    langMode: 'auto',
    transcript: 'earlier message',
    history: [{ transcript: 'earlier message', turn: validateTurn(raw(), transcript) }],
  });
  assert.match(messages[0].content, /Output ONE JSON object only/);
  assert.ok(messages.some((m) => m.content === 'earlier message'));
  assert.ok(messages.some((m) => m.content.includes('"stopCorrections":false')));
});

test('controller: 语言请求区分一次性与持久偏好', () => {
  assert.deepEqual(detectLangRequest('这句用中文解释一下'), { mode: 'zh', persist: false, backToEnglish: false });
  assert.deepEqual(detectLangRequest('以后都用中文解释'), { mode: 'zh', persist: true, backToEnglish: false });
  assert.deepEqual(detectLangRequest('我们继续英文吧'), { mode: 'en', persist: true, backToEnglish: true });
  assert.deepEqual(detectLangRequest("let's switch back to English"), { mode: 'en', persist: true, backToEnglish: true });
  assert.deepEqual(detectLangRequest('我要中英双语'), { mode: 'bilingual', persist: true, backToEnglish: false });
  // 中文陈述本身不是切换请求
  assert.equal(detectLangRequest('我周末喜欢打篮球。'), null);
  assert.equal(detectLangRequest('I like basketball'), null);
});

test('controller: 纠错开关与复述判断', () => {
  assert.equal(detectStopCorrections('先别纠错'), true);
  assert.equal(detectStopCorrections('please keep correcting me'), false);
  assert.equal(detectResumeCorrections('可以继续纠错了'), true);
  assert.equal(repeatedTarget('I play twice a week.', 'i play twice a week'), true);
  assert.equal(repeatedTarget('I play twice a week.', 'basketball'), false);
  // 整词匹配：子串不算（display / twicer / weekday 不算 play / twice / week）
  assert.equal(repeatedTarget('I play twice a week.', 'display twicer weekday'), false);
  assert.equal(repeatedTarget('I play twice a week.', 'i like to play football'), false);
  assert.equal(repeatedTarget('I play twice a week.', 'I play twice a week'), true);
});

test('controller: 一次性中文不改持久偏好，持久请求才改', () => {
  const state = createState('hobbies', 'B1', 'guided');
  const oneTurn = planTurn(state, '这句用中文解释');
  assert.equal(oneTurn.options.langMode, 'zh');
  assert.equal(applyTurn(state, validateTurn(raw({ corrections: [] }), '这句用中文解释'), '这句用中文解释').langPref, 'auto');

  const persistent = applyTurn(state, validateTurn(raw({ corrections: [] }), '以后都用中文解释'), '以后都用中文解释');
  assert.equal(persistent.langPref, 'zh');
  assert.equal(planTurn(persistent, 'I play basketball').options.langMode, 'zh');
});

test('controller: 复述成功后练习阶段回到对话', () => {
  const state = { ...createState('hobbies', 'B1', 'guided'), practice: { stage: 'scaffold', target: 'I play twice a week.', topic: 'hobbies' } };
  const turn = validateTurn(raw({ corrections: [], practice: { stage: 'scaffold', target: 'I play twice a week.', topic: 'hobbies' } }), 'i play twice a week');
  const next = applyTurn(state, turn, 'I play twice a week.');
  assert.equal(next.practice.stage, 'conversation');
  assert.equal(next.practice.target, '');
});

test('controller: 停止纠错状态在命中后保持', () => {
  const state = { ...createState('hobbies', 'B1', 'guided') };
  const stop = applyTurn(state, validateTurn(raw({ corrections: [] }), '先别纠错'), '先别纠错');
  assert.equal(stop.stopCorrections, true);
  assert.equal(planTurn(stop, 'I like it').options.stopCorrections, true);
  const resume = applyTurn(stop, validateTurn(raw({ corrections: [] }), '可以继续纠错了'), '可以继续纠错了');
  assert.equal(resume.stopCorrections, false);
});

test('archive: 结构化回合导出 speech/纠错/跟读', async () => {
  const { markdown } = await import('../dist-core/archive.js');
  const turn = validateTurn(raw(), transcript);
  const md = markdown({
    id: 's1', topic: '兴趣爱好', topicId: 'hobbies', level: 'B1', mode: 'guided', goal: 'g',
    providerName: 'DeepSeek', model: 'deepseek-flash',
    startedAt: '2026-12-13T10:00:00.000Z', endedAt: '2026-12-13T10:20:00.000Z',
    turns: [
      { id: 'u1', role: 'user', text: transcript, lang: 'en', createdAt: '2026-12-13T10:01:00.000Z' },
      { id: 'a1', role: 'assistant', text: 'I really like basketball. Who do you play with?', lang: 'en', translation: '你和谁打球？', tutor: turn, createdAt: '2026-12-13T10:01:05.000Z' },
    ],
  });
  assert.ok(md.includes('I really like basketball. Who do you play with?'));
  assert.ok(md.includes(turn.assistantZh));
  assert.ok(md.includes(turn.corrections[0].improved));
});

test('turn: speech 去掉 IPA 音标，保留单词', () => {
  const turn = validateTurn(raw({ speech: [{ lang: 'en', text: 'Try comfortable /ˈkʌmftəbl/ again.' }] }), transcript);
  assert.equal(turn.speech[0].text, 'Try comfortable again.');
});

test('turn: speech 只有音标时拒绝', () => {
  assert.throws(() => validateTurn(raw({ speech: [{ lang: 'en', text: '/ˈkʌmftəbl/' }] }), transcript), /speech only ipa/);
});

test('turn: 数值日期不当作音标删除', () => {
  const turn = validateTurn(raw({ speech: [{ lang: 'en', text: 'It costs 12/25 dollars.' }] }), transcript);
  assert.equal(turn.speech[0].text, 'It costs 12/25 dollars.');
});

test('turn: acoustic 观察以 system 消息注入提示词', () => {
  const messages = buildTurnMessages({
    topic: 'hobbies', level: 'B1', practiceType: 'guided', langMode: 'auto',
    transcript: 'I berry like it',
    acoustic: {
      engine: 'qwen3', durationSec: 3.2, wordsPerMinute: 110, voicedRatio: 0.8, longPauses: 0,
      altEngine: 'parakeet', altText: 'I very like it', diffs: [{ primary: 'berry', alternative: 'very' }],
    },
  });
  const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  assert.ok(sys.includes('asrObservation'));
  assert.ok(sys.includes('berry'));
  assert.equal(messages.at(-1).role, 'user');
});

test('turn: analysisZh / upgrades / expressions 被接受并过滤编造原文', () => {
  const turn = validateTurn(raw({
    analysisZh: '句子整体自然，但 very like 可以更地道。',
    upgrades: [
      { original: 'very like', better: 'really like', whyZh: '程度副词用 really' },
      { original: 'invented phrase', better: 'x', whyZh: 'y' },
      { original: '', better: 'I am really into basketball.', whyZh: '更口语' },
    ],
    expressions: [{ phrase: 'be into sth', meaningZh: '非常喜欢', example: 'I am really into basketball.' }],
  }), transcript);
  assert.equal(turn.analysisZh, '句子整体自然，但 very like 可以更地道。');
  assert.equal(turn.upgrades.length, 2);
  assert.equal(turn.upgrades[0].better, 'really like');
  assert.equal(turn.upgrades[1].original, '');
  assert.equal(turn.expressions[0].phrase, 'be into sth');
});

test('turn: 教学强度 rich/light 注入不同教学计划', () => {
  const base = { topic: 'hobbies', level: 'B1', practiceType: 'guided', langMode: 'auto', transcript: 'I like basketball.' };
  const rich = buildTurnMessages({ ...base, teachingIntensity: 'rich' });
  const light = buildTurnMessages({ ...base, teachingIntensity: 'light' });
  const richText = rich.map((m) => m.content).join('\n');
  const lightText = light.map((m) => m.content).join('\n');
  assert.match(richText, /Teaching plan: RICH/);
  assert.match(lightText, /Teaching plan: LIGHT/);
  assert.match(richText, /analysisZh/);
});

test('archive: 包含更地道说法 / 句子分析 / 词搭拓展', async () => {
  const { markdown } = await import('../dist-core/archive.js');
  const turn = validateTurn(raw({
    analysisZh: '整体清楚，可以更自然。',
    upgrades: [{ original: 'very like', better: 'really like', whyZh: '更自然' }],
    expressions: [{ phrase: 'be into sth', meaningZh: '喜欢', example: 'Im into basketball.' }],
  }), transcript);
  const md = markdown({
    id: 's2', topic: 'h', topicId: 'hobbies', level: 'B1', mode: 'guided', goal: 'g',
    providerName: 'p', model: 'm', startedAt: '2026-12-19T10:00:00.000Z',
    turns: [
      { id: 'u', role: 'user', text: transcript, lang: 'en', createdAt: '2026-12-19T10:00:01.000Z' },
      { id: 'a', role: 'assistant', text: 'ok', lang: 'en', tutor: turn, createdAt: '2026-12-19T10:00:02.000Z' },
    ],
  });
  assert.match(md, /更地道的说法/);
  assert.match(md, /really like/);
  assert.match(md, /be into sth/);
  assert.match(md, /整体清楚/);
});