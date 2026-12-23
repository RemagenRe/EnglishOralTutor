/**
 * 音素级发音证据（研究/校准门控版）：
 * - 从 16k PCM 计算质量；用音素 CTC 模型 logits 与参考音素序列做强制对齐（Viterbi，starter/ctc.mjs 移植）。
 * - 只有通过人工标注校准（approved=true 且 modelHash 一致）的阈值才产出 evidence；否则 research_only，不给对错判断。
 * - LP 文本 LLM 永远不直接读取音频；只接收经过校验的 evidence ID。
 */
export interface QualityInfo {
  seconds: number;
  rms: number;
  clippedRatio: number;
}

export interface ManifestInfo {
  modelSha256: string;
  sampleRate: number;
  normalization: 'none' | 'zscore';
  inputName: string;
  outputName: string;
  blank: number;
  frameSec: number;
  centerSec: number;
  tokens: string[];
  competitors: number[];
}

export interface ReferencePhone {
  id: number;
  word: string;
}

export interface AlignedPhone {
  index: number;
  expected: number;
  alternative: number;
  frames: number;
  startSec: number;
  endSec: number;
  meanLogPosterior: number;
  margin: number;
}

export interface AlignmentResult {
  phones: AlignedPhone[];
  greedy: number[];
  phoneEditRate: number;
  meanPathLogp: number;
}

export interface PronunciationEvidence {
  id: string;
  turnId: string;
  audioHash: string;
  word: string;
  expectedPhone: string;
  competingPhone: string;
  startSec: number;
  endSec: number;
  margin: number;
  status: 'possible_difference';
  modelHash: string;
  calibrationVersion: string;
  /** 证据放行（approveEvidence）用的绑定字段：只有本轮、已校准、字段一致的证据才能进对话。 */
  sessionId?: string;
  targetId?: string;
  pipelineHash?: string;
  confidence?: number;
  qualityPassed?: boolean;
  contentConfirmed?: boolean;
}

/** 证据放行的绑定上下文（本轮 session/turn/target/audio/pipeline/model/calibration）。 */
export interface EvidenceBinding {
  sessionId: string;
  turnId: string;
  targetId: string;
  audioHash: string;
  pipelineHash: string;
  modelHash: string;
  calibrationVersion: string;
}

export interface EvidencePolicy {
  enabled: boolean;
  validatedPipeline: string;
  calibrationVersion: string;
  minConfidence: number;
}

/**
 * 证据白名单（移植自升级包 framework/acoustics.mjs 的 approveEvidence）：
 * 策略未启用 / 管道或校准版本不一致 / 缺少绑定字段 / 置信度不足 / 字段不全 → 返回空数组。
 * 没有通过校准与绑定时，任何“发音错误”都不能进入 LLM 或界面。
 */
export function approveEvidence(evidence: PronunciationEvidence[], binding: EvidenceBinding, policy: EvidencePolicy): PronunciationEvidence[] {
  if (!policy || policy.enabled !== true || typeof policy.validatedPipeline !== 'string' || !policy.validatedPipeline
    || typeof policy.calibrationVersion !== 'string' || !policy.calibrationVersion
    || !Number.isFinite(policy.minConfidence) || policy.minConfidence < 0 || policy.minConfidence > 1) return [];
  if (binding.pipelineHash !== policy.validatedPipeline || binding.calibrationVersion !== policy.calibrationVersion) return [];
  const fields: (keyof EvidenceBinding)[] = ['sessionId', 'turnId', 'targetId', 'audioHash', 'pipelineHash', 'modelHash', 'calibrationVersion'];
  if (fields.some((k) => typeof binding[k] !== 'string' || !binding[k])) return [];
  return (evidence || []).filter((e) => e.status === 'possible_difference' && e.qualityPassed === true && e.contentConfirmed === true
    && fields.every((k) => (e as unknown as Record<string, unknown>)[k] === binding[k])
    && typeof e.id === 'string' && e.id !== ''
    && typeof e.expectedPhone === 'string' && e.expectedPhone !== ''
    && typeof e.competingPhone === 'string' && e.competingPhone !== '' && e.competingPhone !== e.expectedPhone
    && Number.isFinite(e.startSec) && Number.isFinite(e.endSec) && e.startSec >= 0 && e.endSec > e.startSec
    && Number.isFinite(e.confidence) && (e.confidence as number) >= policy.minConfidence && (e.confidence as number) <= 1);
}

export interface CalibrationThreshold {
  approved?: boolean;
  marginMax?: number;
}

export interface CalibrationInfo {
  modelHash: string;
  version: string;
  approved: boolean;
  gates?: { maxEditRate: number; minMeanPathLogp: number; minFrames: number };
  thresholds?: Record<string, CalibrationThreshold>;
}

export interface AssessResult {
  status: 'evaluated' | 'research_only' | 'unavailable';
  reason?: string;
  turnId: string;
  evidence: PronunciationEvidence[];
  features?: AlignmentResult;
}

export interface AssessInput {
  logits: ArrayLike<number>[];
  reference: ReferencePhone[];
  manifest: ManifestInfo;
  quality: QualityInfo;
  calibration?: CalibrationInfo | null;
  audioHash: string;
  turnId: string;
  contentsConfirmed?: boolean;
}

/** 解码得到的 PCM 可能因 opus 过冲出现 1.000x 或极少数 NaN：评估前统一夹到 [-1,1]。 */
export function clampPcm(samples: ArrayLike<number>): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const x = Number(samples[i]);
    out[i] = Number.isFinite(x) ? Math.max(-1, Math.min(1, x)) : 0;
  }
  return out;
}

/** z-score 归一化（acoustics 规范）：均值 0、方差 1；常量音频直接拒绝。 */
export function zscorePcm(pcm: Float32Array): Float32Array {
  if (!(pcm instanceof Float32Array) || !pcm.length) throw new Error('bad PCM');
  let mean = 0;
  for (let i = 0; i < pcm.length; i += 1) mean += pcm[i];
  mean /= pcm.length;
  let variance = 0;
  for (let i = 0; i < pcm.length; i += 1) { const d = pcm[i] - mean; variance += d * d; }
  variance /= pcm.length;
  if (!(variance >= 1e-10)) throw new Error('constant audio');
  const scale = Math.sqrt(variance + 1e-7);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) out[i] = (pcm[i] - mean) / scale;
  return out;
}

export function pcmQuality(pcm: Float32Array, rate: number): QualityInfo {
  if (rate !== 16000 || !(pcm instanceof Float32Array) || !pcm.length) throw new Error('bad PCM');
  let sum = 0;
  let clip = 0;
  for (const x of pcm) {
    if (!Number.isFinite(x) || Math.abs(x) > 1.0001) throw new Error('bad PCM');
    sum += x * x;
    if (Math.abs(x) >= 0.999) clip += 1;
  }
  return { seconds: pcm.length / rate, rms: Math.sqrt(sum / pcm.length), clippedRatio: clip / pcm.length };
}

export function logSoftmax(rows: ArrayLike<number>[]): Float64Array[] {
  if (!rows.length || !rows[0].length) throw new Error('empty logits');
  const V = rows[0].length;
  return rows.map((r) => {
    if (r.length !== V) throw new Error('invalid logits');
    let max = -Infinity;
    for (let k = 0; k < V; k += 1) {
      const x = r[k];
      if (!Number.isFinite(x)) throw new Error('invalid logits');
      if (x > max) max = x;
    }
    let sum = 0;
    for (let k = 0; k < V; k += 1) sum += Math.exp(r[k] - max);
    const z = max + Math.log(sum);
    const out = new Float64Array(V);
    for (let k = 0; k < V; k += 1) out[k] = r[k] - z;
    return out;
  });
}

export function greedyPhones(logp: ArrayLike<number>[], blank: number): number[] {
  const out: number[] = [];
  let prev = -1;
  for (const r of logp) {
    let best = 0;
    for (let k = 1; k < r.length; k += 1) if (r[k] > r[best]) best = k;
    if (best !== prev && best !== blank) out.push(best);
    prev = best;
  }
  return out;
}

export function editDistance(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(prev[j] + 1, next[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = next;
  }
  return prev[b.length];
}

export interface AlignOptions {
  blank: number;
  competitors: number[];
  frameSec: number;
  centerSec?: number;
  audioSec: number;
}

export function alignPhones(logits: ArrayLike<number>[], phones: number[], options: AlignOptions): AlignmentResult {
  const { blank, competitors, frameSec, audioSec } = options;
  const centerSec = options.centerSec ?? 0;
  if (!Number.isFinite(frameSec) || frameSec <= 0 || !Number.isFinite(centerSec) || centerSec < 0 || !Number.isFinite(audioSec) || audioSec <= 0) {
    throw new Error('timing metadata required');
  }
  const p = logSoftmax(logits);
  const T = p.length;
  const V = p[0].length;
  const valid = (k: number) => Number.isInteger(k) && k >= 0 && k < V;
  if (!valid(blank) || !Array.isArray(phones) || !phones.length || phones.some((k) => !valid(k) || k === blank)) {
    throw new Error('invalid reference token');
  }
  const c = [...new Set(competitors ?? [])];
  if (c.length < 2 || c.some((k) => !valid(k) || k === blank) || phones.some((k) => !c.includes(k))) {
    throw new Error('invalid phone inventory');
  }
  const minT = phones.length + phones.slice(1).filter((k, i) => k === phones[i]).length;
  if (T < minT || T * (2 * phones.length + 1) > 2e7) throw new Error('impossible or too large alignment');
  const states = [blank];
  for (const k of phones) states.push(k, blank);
  const S = states.length;
  const back = new Int8Array(T * S).fill(-1);
  let prev = new Float64Array(S).fill(-Infinity);
  prev[0] = p[0][blank];
  prev[1] = p[0][phones[0]];
  for (let t = 1; t < T; t += 1) {
    const next = new Float64Array(S).fill(-Infinity);
    for (let s = 0; s < S; s += 1) {
      let best = prev[s];
      let step = 0;
      if (s >= 1 && prev[s - 1] > best) { best = prev[s - 1]; step = 1; }
      if (s >= 2 && states[s] !== blank && states[s] !== states[s - 2] && prev[s - 2] > best) { best = prev[s - 2]; step = 2; }
      if (Number.isFinite(best)) { next[s] = best + p[t][states[s]]; back[t * S + s] = step; }
    }
    prev = next;
  }
  let s = prev[S - 1] >= prev[S - 2] ? S - 1 : S - 2;
  const pathScore = prev[s];
  if (!Number.isFinite(pathScore)) throw new Error('no CTC path');
  const frames: number[][] = phones.map(() => []);
  for (let t = T - 1; t >= 0; t -= 1) {
    if (s % 2 === 1) frames[(s - 1) / 2].push(t);
    if (t) {
      const d = back[t * S + s];
      if (d < 0) throw new Error('broken path');
      s -= d;
    }
  }
  const items = frames.map((fs, i) => {
    if (!fs.length) throw new Error('empty phone interval');
    const expected = phones[i];
    const N = fs.length;
    const average = (k: number) => fs.reduce((acc, t) => acc + p[t][k], 0) / N;
    let alt = -1;
    let best = -Infinity;
    for (const k of c) {
      if (k === expected) continue;
      const a = average(k);
      if (a > best) { best = a; alt = k; }
    }
    const mean = average(expected);
    const lo = fs[fs.length - 1];
    const hi = fs[0];
    return {
      index: i,
      expected,
      alternative: alt,
      frames: N,
      startSec: Math.min(audioSec, Math.max(0, lo * frameSec + centerSec - frameSec / 2)),
      endSec: Math.min(audioSec, (hi + 0.5) * frameSec + centerSec),
      meanLogPosterior: mean,
      margin: mean - best,
    };
  });
  const greedy = greedyPhones(p, blank);
  return { phones: items, greedy, phoneEditRate: editDistance(greedy, phones) / phones.length, meanPathLogp: pathScore / T };
}

const CTC_NEG = -Infinity;

function logAdd(a: number, b: number): number {
  if (a === CTC_NEG) return b;
  if (b === CTC_NEG) return a;
  return Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b)));
}

/**
 * CTC 前缀概率（移植自指南 src/speech.mjs 的 forward）：把所有合法 blank/重复路径的概率相加。
 * 输入是逐帧对数概率（logSoftmax 的输出），ids 为目标 token 序列（不含 blank）。
 */
export function ctcForward(logp: ArrayLike<number>[], ids: number[], blank: number): number {
  const V = logp[0]?.length ?? 0;
  const ok = (k: number) => Number.isInteger(k) && k >= 0 && k < V;
  if (!ok(blank) || !ids.length || ids.some((i) => !ok(i) || i === blank)) throw new Error('token map');
  const states = [blank];
  for (const i of ids) states.push(i, blank);
  let a: number[] = states.map(() => CTC_NEG);
  a[0] = 0;
  for (const r of logp) {
    const next = states.map((k, i) => {
      let s = logAdd(a[i], i > 0 ? a[i - 1] : CTC_NEG);
      if (i >= 2 && k !== blank && k !== states[i - 2]) s = logAdd(s, a[i - 2]);
      return s + r[k];
    });
    a = next;
  }
  return logAdd(a[a.length - 1], a[a.length - 2]);
}

/**
 * 序列级对比（docs/03 §12）：在完整短句里只替换一个 token（pos 为参考序列里的零基位置），
 * 用同一份 logits 比较目标序列与替换序列的 CTC 总对数概率。
 * margin = logP(目标) − logP(替换)；数值没有百分制含义，且只能与同一名单、同一拒评规则配对校准。
 */
export function ctcContrast(logp: ArrayLike<number>[], ids: number[], pos: number, alt: number, blank: number): { target: number; competitor: number; margin: number } {
  if (!Number.isInteger(pos) || pos < 0 || pos >= ids.length || alt === ids[pos]) throw new Error('invalid substitution');
  const other = ids.slice();
  other[pos] = alt;
  const target = ctcForward(logp, ids, blank);
  const competitor = ctcForward(logp, other, blank);
  if (!Number.isFinite(target) || !Number.isFinite(competitor)) throw new Error('alignment impossible');
  return { target, competitor, margin: target - competitor };
}

/** 便捷入口：直接接 worker 返回的原始 logits 行（未归一化）。 */
export function contrastMargin(logits: ArrayLike<number>[], ids: number[], pos: number, alt: number, blank: number): { target: number; competitor: number; margin: number } {
  return ctcContrast(logSoftmax(logits), ids, pos, alt, blank);
}

export function assessPronunciation(input: AssessInput): AssessResult {
  const unavailable = (reason: string): AssessResult => ({ status: 'unavailable', reason, evidence: [], turnId: input.turnId });
  const { manifest, quality, reference, calibration, audioHash, turnId, contentsConfirmed } = input;
  if (!contentsConfirmed) return unavailable('reference not confirmed');
  if (!quality || !Number.isFinite(quality.seconds) || quality.seconds <= 0 || quality.seconds > 10
    || !Number.isFinite(quality.rms) || quality.rms < 0.003
    || !Number.isFinite(quality.clippedRatio) || quality.clippedRatio < 0 || quality.clippedRatio > 0.02) {
    return unavailable('recording quality insufficient');
  }
  if (!audioHash || !turnId || !manifest.modelSha256 || !Array.isArray(reference) || !reference.length) return unavailable('missing provenance');
  let aligned: AlignmentResult;
  try {
    aligned = alignPhones(input.logits, reference.map((r) => r.id), {
      blank: manifest.blank,
      competitors: manifest.competitors,
      frameSec: manifest.frameSec,
      centerSec: manifest.centerSec,
      audioSec: quality.seconds,
    });
  } catch (error) {
    return unavailable(String((error as Error)?.message || error));
  }
  if (!calibration || calibration.modelHash !== manifest.modelSha256 || !calibration.version || calibration.approved !== true) {
    return { status: 'research_only', reason: 'calibration required', turnId, evidence: [], features: aligned };
  }
  const gates = calibration.gates;
  if (!gates || !Number.isFinite(gates.maxEditRate) || !Number.isFinite(gates.minMeanPathLogp) || !Number.isInteger(gates.minFrames) || gates.minFrames < 1) {
    return unavailable('missing alignment gates');
  }
  if (aligned.phoneEditRate > gates.maxEditRate || aligned.meanPathLogp < gates.minMeanPathLogp) return unavailable('alignment uncertain');
  const evidence: PronunciationEvidence[] = [];
  for (const x of aligned.phones) {
    const ref = reference[x.index];
    const k = manifest.tokens[x.expected];
    const alt = manifest.tokens[x.alternative];
    const threshold = calibration.thresholds?.[k];
    if (!ref?.word || typeof k !== 'string' || typeof alt !== 'string' || x.frames < gates.minFrames || x.endSec <= x.startSec) continue;
    if (!threshold || threshold.approved !== true) continue;
    const marginMax = threshold.marginMax;
    if (typeof marginMax !== 'number' || !Number.isFinite(marginMax) || x.margin > marginMax) continue;
    evidence.push({
      id: `${turnId}:${x.index}`,
      turnId,
      audioHash,
      word: ref.word,
      expectedPhone: k,
      competingPhone: alt,
      startSec: x.startSec,
      endSec: x.endSec,
      margin: x.margin,
      status: 'possible_difference',
      modelHash: manifest.modelSha256,
      calibrationVersion: calibration.version,
    });
  }
  return { status: 'evaluated', turnId, evidence, features: aligned };
}

export interface LexiconFile {
  modelSha256: string;
  words: Record<string, { phones: number[]; tokens: string[] }>;
}

/**
 * 跟读内容检查：整词边界 + 顺序匹配（只用于避免把无关句子或错序内容硬对齐）。
 * - exact：参考词按顺序出现在 ASR 词序列里（整词，非子串）；
 * - lenient：参考词未全部出现，但英文词数与参考词数差 ≤1（如 vest best 被识别成 West Burst）→ 只给候选；
 * - translit：ASR 把英文读法转写成了中文（very berry → 威利·贝瑞），汉字数不超过参考词数×3 → 只给候选；
 * - mismatch：完全不相关、词序颠倒（berry very vs very berry）或漏词后空着 → 拒评/请重读。
 */
export function checkContent(asrText: string, refWords: string[]): 'exact' | 'lenient' | 'translit' | 'mismatch' {
  const text = String(asrText || '');
  const ref = [...new Set((refWords || []).map((w) => String(w).toLowerCase()).filter(Boolean))];
  if (!ref.length) return 'mismatch';
  const asr = text.toLowerCase().match(/[a-z]+(?:'[a-z]+)*/g) || [];
  if (!asr.length) {
    const han = (text.match(/\p{Script=Han}/gu) || []).length;
    return han >= 1 && han <= ref.length * 3 ? 'translit' : 'mismatch';
  }
  // 顺序匹配：整词相等才计一个；参考词必须按顺序出现。
  let at = 0;
  for (const w of asr) if (at < ref.length && w === ref[at]) at += 1;
  if (at === ref.length) return 'exact';
  // 参考词都在但顺序不对（berry very vs very berry）：不通过。
  const set = new Set(asr);
  if (ref.every((w) => set.has(w))) return 'mismatch';
  if (Math.abs(asr.length - ref.length) <= 1) return 'lenient';
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  if (han >= 1 && han <= ref.length * 3) return 'translit';
  return 'mismatch';
}

/**
 * 内容确认结论（指南 docs/03 §3）：把「语种/内容检查」与「声学诊断」分开。
 * - confirmed：ASR 听到了参考词（exact），才允许进入声学诊断/（将来）证据；
 * - candidate：词数近似或短汉字音译（lenient/translit）只给候选资格，不算确认；
 * - retry：完全不相关（mismatch），直接请重读，不传对齐结果。
 */
export interface ContentVerdict {
  state: 'confirmed' | 'candidate' | 'retry';
  mode: 'exact' | 'lenient' | 'translit' | 'mismatch';
}

export function contentVerdict(asrText: string, refWords: string[]): ContentVerdict {
  const mode = checkContent(asrText, refWords);
  if (mode === 'exact') return { state: 'confirmed', mode };
  if (mode === 'mismatch') return { state: 'retry', mode };
  return { state: 'candidate', mode };
}

/** 跟读词典构建参考与未覆盖词 */
export function buildReference(text: string, lexicon: LexiconFile): { referenceText: string; contentsConfirmed: boolean; phones: ReferencePhone[]; missing: string[] } {
  const words = String(text || '').toLowerCase().match(/[a-z']+/g) || [];
  const phones: ReferencePhone[] = [];
  const missing: string[] = [];
  for (const w of words) {
    const entry = lexicon.words[w];
    if (!entry) { missing.push(w); continue; }
    for (const id of entry.phones) phones.push({ id, word: w });
  }
  return { referenceText: words.join(' '), contentsConfirmed: words.length > 0 && missing.length === 0 && phones.length > 0, phones, missing };
}

/** 只把通过校验的 evidence 转成 system 消息；LLM 只能引用 id。 */
export function evidenceMessage(result: AssessResult | null, turnId: string): { role: 'system'; content: string } {
  const rows = (result && result.turnId === turnId && result.status === 'evaluated' ? result.evidence : [])
    .filter((e) => e.turnId === turnId && e.status === 'possible_difference');
  return {
    role: 'system',
    content: JSON.stringify({
      pronunciationEvidence: rows.map((e) => ({ id: e.id, word: e.word, expected: e.expectedPhone, alternative: e.competingPhone })),
      rule: '仅给练习建议。只允许引用存在的 evidence id；不自创发音错误、准确率、分数、时间或音素。无证据只作发音参考。IPA 不进入 speech。',
    }),
  };
}

export function verifiedEvidenceRefs(ids: string[] | undefined, result: AssessResult | null, turnId: string): PronunciationEvidence[] {
  const map = new Map<string, PronunciationEvidence>();
  if (result && result.turnId === turnId && result.status === 'evaluated') {
    for (const e of result.evidence) if (e.turnId === turnId && e.status === 'possible_difference') map.set(e.id, e);
  }
  return [...new Set(ids ?? [])].flatMap((id) => (map.has(id) ? [map.get(id)!] : []));
}

/** 程序确定性渲染客观证据文本（不由 LLM 生成）。 */
export function renderEvidence(e: PronunciationEvidence): string {
  return `建议复核 ${e.word} 的 /${e.expectedPhone}/ 与 /${e.competingPhone}/ 区分。`;
}
