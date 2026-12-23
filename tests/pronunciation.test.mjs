import test from 'node:test';
import assert from 'node:assert/strict';
import {
  logSoftmax, greedyPhones, editDistance, alignPhones, pcmQuality, assessPronunciation,
  buildReference, evidenceMessage, verifiedEvidenceRefs, renderEvidence,
} from '../dist-core/pronunciation.js';
import { stripSpokenIpa, sanitizePronunciationTip } from '../dist-core/turn.js';

// 这些是确定性算法夹具，不是学习者真实录音或模型性能。
const logits = [[5, 0, 0], [0, 6, 0], [0, 6, 0], [5, 0, 0], [0, 0, 6], [5, 0, 0]];
const opt = { blank: 0, competitors: [1, 2], frameSec: 0.02, centerSec: 0.01, audioSec: 0.12 };

test('pron: logSoftmax 归一化', () => {
  const row = logSoftmax([[1, 2, 3]])[0];
  assert.ok(Math.abs(row.reduce((a, b) => a + Math.exp(b), 0) - 1) < 1e-9);
});

test('pron: CTC 对齐保持顺序与时间区间', () => {
  const a = alignPhones(logits, [1, 2], opt);
  assert.deepEqual(a.phones.map((x) => x.expected), [1, 2]);
  assert.equal(a.phoneEditRate, 0);
  assert.ok(a.phones[0].endSec <= a.phones[1].startSec);
  assert.ok(a.phones[0].margin > 0);
});

test('pron: 重复音素必须经过 blank', () => {
  assert.throws(() => alignPhones([[0, 5, 0], [0, 5, 0]], [1, 1], opt));
  const a = alignPhones([[0, 5, 0], [5, 0, 0], [0, 5, 0]], [1, 1], opt);
  assert.deepEqual(a.greedy, [1, 1]);
});

test('pron: 竞争音素表非法时报错', () => {
  assert.throws(() => alignPhones(logits, [1, 2], { ...opt, competitors: [0, 1, 2] }));
});

test('pron: 编辑距离', () => assert.equal(editDistance([1, 2, 3], [1, 4, 3]), 1));

test('pron: PCM 质量检查时长与采样率', () => {
  assert.equal(pcmQuality(new Float32Array(16000).fill(0.1), 16000).seconds, 1);
  assert.throws(() => pcmQuality(new Float32Array(20), 22050));
});

const req = {
  logits,
  reference: [{ id: 1, word: 'example' }, { id: 2, word: 'example' }],
  manifest: { modelSha256: 'test', blank: 0, competitors: [1, 2], frameSec: 0.02, centerSec: 0.01, tokens: ['blank', 'v', 'b'] },
  quality: { seconds: 0.12, rms: 0.1, clippedRatio: 0 },
  audioHash: 'fixture',
  turnId: 't1',
  contentsConfirmed: true,
};

test('pron: 无校准只返回 research_only，不发布证据', () => {
  const a = assessPronunciation(req);
  assert.equal(a.status, 'research_only');
  assert.equal(a.evidence.length, 0);
  assert.ok(a.features);
});

test('pron: 参考未确认或削波时 abstain', () => {
  assert.equal(assessPronunciation({ ...req, contentsConfirmed: false }).status, 'unavailable');
  assert.equal(assessPronunciation({ ...req, quality: { ...req.quality, clippedRatio: 0.03 } }).status, 'unavailable');
});

test('pron: 校准模型 hash 不一致仍只 research_only', () => {
  const a = assessPronunciation({ ...req, calibration: { modelHash: 'other', approved: true, version: 'x' } });
  assert.equal(a.status, 'research_only');
});

test('pron: 对齐门控不确定时 unavailable', () => {
  const cal = { modelHash: 'test', version: 'fixture', approved: true, gates: { maxEditRate: 0, minMeanPathLogp: 0, minFrames: 1 }, thresholds: {} };
  assert.equal(assessPronunciation({ ...req, calibration: cal }).status, 'unavailable');
});

test('pron: 校准后负 margin 产生一条有界证据', () => {
  const r = {
    ...req,
    logits: [[4, 0, 0], [0, 1, 6], [4, 0, 0]],
    reference: [{ id: 1, word: 'very' }],
    calibration: { modelHash: 'test', version: 'fixture', approved: true, gates: { maxEditRate: 1, minMeanPathLogp: -100, minFrames: 1 }, thresholds: { v: { approved: true, marginMax: -1 } } },
  };
  const result = assessPronunciation(r);
  assert.equal(result.status, 'evaluated');
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].competingPhone, 'b');
  assert.equal(result.evidence[0].expectedPhone, 'v');
});

test('pron: 跟读词典构建参考与未覆盖词', () => {
  const lex = { modelSha256: 'x', words: { very: { phones: [25, 14, 27, 10], tokens: ['v', 'ɛ', 'ɹ', 'i'] }, berry: { phones: [26, 14, 27, 10], tokens: ['b', 'ɛ', 'ɹ', 'i'] } } };
  const ok = buildReference('very berry', lex);
  assert.equal(ok.contentsConfirmed, true);
  assert.equal(ok.phones.length, 8);
  assert.equal(ok.phones[0].word, 'very');
  const bad = buildReference('very banana', lex);
  assert.equal(bad.contentsConfirmed, false);
  assert.deepEqual(bad.missing, ['banana']);
});

test('pron: 只接受本轮校验过的 evidence id', () => {
  const result = { turnId: 't', status: 'evaluated', evidence: [{ id: 'a', turnId: 't', status: 'possible_difference', word: 'very', expectedPhone: 'v', competingPhone: 'b' }] };
  assert.equal(verifiedEvidenceRefs(['a', 'a', 'bad'], result, 't').length, 1);
  assert.equal(verifiedEvidenceRefs(['a'], result, 'old').length, 0);
  assert.match(evidenceMessage(result, 'old').content, /"pronunciationEvidence":\[\]/);
  assert.match(renderEvidence(result.evidence[0]), /very.*v.*b/);
});

test('pron: IPA 剔除后不留下空标签残句，提示断言被过滤', () => {
  assert.equal(stripSpokenIpa('Read this: /ˈkʌmftəbl/.'), 'Read this.');
  assert.match(sanitizePronunciationTip('你发错了，得分 30'), /^参考练习/);
  assert.equal(sanitizePronunciationTip('注意重音在第一个音节'), '注意重音在第一个音节');
});

test('pron: 解码过冲/NaN 的 PCM 被 clamp 后不再 bad PCM', async () => {
  const { clampPcm } = await import('../dist-core/pronunciation.js');
  const raw = new Float32Array(16000 * 2).fill(0.1);
  raw[0] = 1.0133; raw[1] = -1.0088; raw[2] = NaN; raw[3] = Infinity;
  const pcm = clampPcm(raw);
  assert.equal(pcm[0], 1); assert.equal(pcm[1], -1); assert.equal(pcm[2], 0); assert.equal(pcm[3], 0);
  const q = pcmQuality(pcm, 16000);
  assert.ok(q.seconds === 2 && q.clippedRatio < 0.01);
  assert.throws(() => pcmQuality(raw, 16000), /bad PCM/);
});

test('pron: 内容检查（exact/lenient/translit/mismatch）', async () => {
  const { checkContent } = await import('../dist-core/pronunciation.js');
  assert.equal(checkContent('very berry', ['very', 'berry']), 'exact');
  assert.equal(checkContent('I say very berry', ['very', 'berry']), 'exact');
  assert.equal(checkContent('West Burst', ['vest', 'best']), 'lenient');
  assert.equal(checkContent('威利·贝瑞。', ['very', 'berry']), 'translit');
  assert.equal(checkContent('今天天气非常好我们一起去公园玩吧', ['very', 'berry']), 'mismatch');
  assert.equal(checkContent('', ['very']), 'mismatch');
  assert.equal(checkContent('berry', ['very']), 'lenient');
  // 词序颠倒 / 漏词：不确认（candidate 或直接 retry）
  assert.equal(checkContent('berry very', ['very', 'berry']), 'mismatch');
  assert.equal(checkContent('very', ['very', 'berry']), 'lenient');
  assert.equal(checkContent('he is', ['the', 'island']), 'lenient');
  assert.equal(checkContent('very berry extra', ['very', 'berry']), 'exact');
  assert.equal(checkContent('a b c d very berry', ['very', 'berry']), 'exact');
  assert.equal(checkContent('completely unrelated words here', ['very', 'berry']), 'mismatch');
});

test('pron: 质量门槛（rms≥0.003、削波<2%）', async () => {
  const { assessPronunciation } = await import('../dist-core/pronunciation.js');
  assert.equal(assessPronunciation({ ...req, quality: { ...req.quality, rms: 0.002 } }).status, 'unavailable');
  assert.equal(assessPronunciation({ ...req, quality: { ...req.quality, clippedRatio: 0.019 } }).status, 'research_only');
  assert.equal(assessPronunciation({ ...req, quality: { ...req.quality, clippedRatio: 0.021 } }).status, 'unavailable');
});

test('asrlang: 中英混说的原识别只给候选，不丢汉字', () => {
  const r = chooseRelanged('我用 Python 做数据处理。', 'en', 'I use Python for data processing.');
  assert.equal(r.relanged, false);
  assert.equal(r.text, '我用 Python 做数据处理。');
  assert.equal(r.candidate, 'I use Python for data processing.');
  assert.equal(r.needsConfirm, true);
});
import { hanCount, latinCount, lidToHint, chooseRelanged } from '../dist-core/asrlang.js';

test('asrlang: LID 纯英文纠正中文误识别', () => {
  assert.equal(hanCount('我工作在数据处理。'), 8);
  assert.equal(latinCount('I work in data processing.'), 21);
  assert.equal(lidToHint('en'), 'English');
  assert.equal(lidToHint('zh'), 'Chinese');
  const r = chooseRelanged('我工作在数据处理。', 'en', 'I work in data processing.');
  assert.equal(r.relanged, true);
  assert.equal(r.text, 'I work in data processing.');
});

test('asrlang: 中文话不因 LID=zh 被改成英文', () => {
  const r = chooseRelanged('我今天很开心。', 'zh', 'I am very happy today.');
  assert.equal(r.relanged, false);
  assert.equal(r.text, '我今天很开心。');
});

test('asrlang: 无 LID 或空重跑结果时保持原样', () => {
  assert.equal(chooseRelanged('我工作在数据处理。', '', 'I work in data processing.').relanged, false);
  assert.equal(chooseRelanged('我工作在数据处理。', 'en', '').relanged, false);
  assert.equal(chooseRelanged('I work in data processing.', 'zh', 'x').relanged, false);
});

test('asrlang: 非 en 的 LID 只给候选，不自动替换', () => {
  const r = chooseRelanged('我工作在数据处理。', 'ja', 'I work in data processing.');
  assert.equal(r.relanged, false);
  assert.equal(r.text, '我工作在数据处理。');
  assert.equal(r.candidate, 'I work in data processing.');
  assert.equal(r.needsConfirm, true);
  assert.equal(chooseRelanged('我工作在数据处理。', 'en', 'I work in data processing.').candidate, 'I work in data processing.');
  assert.equal(chooseRelanged('我今天很开心。', 'zh', 'I am happy.').needsConfirm, false);
});

test('pron: 内容确认状态（confirmed / candidate / retry）', async () => {
  const { contentVerdict } = await import('../dist-core/pronunciation.js');
  assert.deepEqual(contentVerdict('very berry', ['very', 'berry']), { state: 'confirmed', mode: 'exact' });
  assert.deepEqual(contentVerdict('West Burst', ['vest', 'best']), { state: 'candidate', mode: 'lenient' });
  assert.deepEqual(contentVerdict('威利·贝瑞。', ['very', 'berry']), { state: 'candidate', mode: 'translit' });
  assert.deepEqual(contentVerdict('今天天气非常好我们一起去公园玩吧', ['very', 'berry']), { state: 'retry', mode: 'mismatch' });
});

test('pron: CTC forward 与穷举所有路径一致（含重复 token）', async () => {
  const { ctcForward } = await import('../dist-core/pronunciation.js');
  const raw = [[0, 1, 2], [1, 2, 0], [0, 2, 1], [1, 2, 1]];
  const p = logSoftmax(raw);
  for (const ids of [[1], [1, 1], [2, 1], [2, 1, 2]]) {
    let sum = 0;
    for (let n = 0; n < 81; n += 1) {
      const path = raw.map((_, i) => Math.floor(n / 3 ** i) % 3);
      const seq = path.filter((k, i) => k && k !== path[i - 1]);
      if (seq.join() === ids.join()) sum += Math.exp(path.reduce((s, k, i) => s + p[i][k], 0));
    }
    assert.ok(Math.abs(Math.exp(ctcForward(p, ids, 0)) - sum) < 1e-9);
  }
});

test('pron: CTC 序列对比方向与非法替换', async () => {
  const { ctcContrast, contrastMargin } = await import('../dist-core/pronunciation.js');
  assert.ok(contrastMargin([[0, 3, 1]], [1], 0, 2, 0).margin > 0);
  assert.throws(() => ctcContrast([[1, 2, 3]].map((r) => logSoftmax([r])[0]), [1], 0, 0, 0));
  assert.throws(() => ctcContrast([[1, 2, 3]].map((r) => logSoftmax([r])[0]), [1], 1, 2, 0));
});

test('pron: zscore 归一化（均值0方差1，常量拒绝）', async () => {
  const { zscorePcm } = await import('../dist-core/pronunciation.js');
  const pcm = Float32Array.from([0.1, 0.2, 0.3, 0.4]);
  const z = zscorePcm(pcm);
  const mean = z.reduce((a, b) => a + b, 0) / z.length;
  const varr = z.reduce((a, b) => a + (b - mean) ** 2, 0) / z.length;
  assert.ok(Math.abs(mean) < 1e-5);
  assert.ok(Math.abs(varr - 1) < 1e-2);
  assert.throws(() => zscorePcm(new Float32Array(10)), /constant audio/);
});

test('pron: 证据白名单按绑定字段放行', async () => {
  const { approveEvidence } = await import('../dist-core/pronunciation.js');
  const binding = { sessionId: 's', turnId: 't', targetId: 'very_v_b', audioHash: 'a', pipelineHash: 'p', modelHash: 'm', calibrationVersion: 'c1' };
  const policy = { enabled: true, validatedPipeline: 'p', calibrationVersion: 'c1', minConfidence: 0.8 };
  const ev = { id: 't:0', turnId: 't', audioHash: 'a', word: 'very', expectedPhone: 'v', competingPhone: 'b', startSec: 0.1, endSec: 0.2, margin: -1.2, status: 'possible_difference', modelHash: 'm', calibrationVersion: 'c1', sessionId: 's', targetId: 'very_v_b', pipelineHash: 'p', confidence: 0.9, qualityPassed: true, contentConfirmed: true };
  assert.equal(approveEvidence([ev], binding, policy).length, 1);
  assert.equal(approveEvidence([ev], { ...binding, pipelineHash: 'other' }, policy).length, 0);
  assert.equal(approveEvidence([ev], binding, { ...policy, enabled: false }).length, 0);
  assert.equal(approveEvidence([ev], binding, { ...policy, minConfidence: 0.95 }).length, 0);
  assert.equal(approveEvidence([{ ...ev, contentConfirmed: false }], binding, policy).length, 0);
  assert.equal(approveEvidence([{ ...ev, sessionId: 'other' }], binding, policy).length, 0);
  assert.equal(approveEvidence([{ ...ev, competingPhone: 'v' }], binding, policy).length, 0);
});
