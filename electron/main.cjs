const { app, BrowserWindow, ipcMain, dialog, safeStorage, session, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { spawn, execFileSync } = require('node:child_process');
const os = require('node:os');

const APP_DIR = path.join(__dirname, '..');

function windowIcon() {
  const file = app.isPackaged ? path.join(process.resourcesPath, 'icon.png') : path.join(APP_DIR, 'build', 'icon.png');
  return fs.existsSync(file) ? file : undefined;
}
let win = null;
let activeRequest = null;

const core = (name) => import(pathToFileURL(path.join(APP_DIR, 'dist-core', `${name}.js`)).href);

const userPath = (...parts) => path.join(app.getPath('userData'), ...parts);
const configPath = () => userPath('config.json');
const secretsPath = () => userPath('secrets.bin');
const sessionsPath = () => userPath('sessions');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

function defaultConfig() {
  return {
    activeProfileId: '',
    profiles: [],
    settings: {
      sttEngine: 'auto',
      ttsEngine: 'auto',
      replyLang: 'en',
      ttsVoice: '',
      ttsHttpUrl: '',
      ttsHttpMode: 'gsv',
      ttsHttpVoice: '',
      ttsHttpRefAudio: '',
      ttsHttpPromptText: '',
      // 参考音频语言单独配置（不再跟随朗读文本）；朗读文本语言 auto 时按文本判断。
      ttsHttpPromptLang: 'zh',
      ttsHttpTextLang: 'auto',
      kokoroDir: '',
      kokoroModel: 'v1_0',
      matchaDir: '',
      zhVoice: 'theresa',
      zhSid: 0,
      zhWarm: true,
      autoScroll: true,
      teachingIntensity: 'rich',
      recordLimitSec: 90,
      diagnosticSecondAsr: false,
      theme: 'dark',
      ttsRateZh: 0.85,
      interLangPauseMs: 180,
      // CPU 性能：默认 2 线程常驻模型 + 1 秒预缓冲；低配模式由 perfMode 自动放大预缓冲。
      ttsThreads: 2,
      perfMode: 'standard',
      prebufferSec: 1,
      ttsCacheMb: 96,
      kokoroSid: 3,
      kokoroSidZh: 47,
      gsvHome: '',
      gsvPython: '',
      gsvPort: 9880,
      micDeviceId: '',
      keepRecordings: false,
      maxCorrections: 2,
      ttsRate: 0.95,
      archiveDir: '',
      asrModelDir: '',
      ttsModelDir: '',
    },
  };
}

function loadConfig() {
  const loaded = readJson(configPath(), null);
  const base = defaultConfig();
  if (!loaded) return base;
  return {
    ...base,
    ...loaded,
    settings: { ...base.settings, ...(loaded.settings || {}) },
    profiles: Array.isArray(loaded.profiles) ? loaded.profiles : [],
  };
}

function loadSecrets() {
  try {
    const raw = fs.readFileSync(secretsPath(), 'utf8');
    if (!raw || !safeStorage.isEncryptionAvailable()) return {};
    const json = safeStorage.decryptString(Buffer.from(raw, 'base64'));
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveSecrets(map) {
  if (!safeStorage.isEncryptionAvailable()) return false;
  const encrypted = safeStorage.encryptString(JSON.stringify(map)).toString('base64');
  fs.mkdirSync(path.dirname(secretsPath()), { recursive: true });
  const temp = `${secretsPath()}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, encrypted, 'utf8');
  fs.renameSync(temp, secretsPath());
  return true;
}

function sanitize(message) {
  return String(message ?? 'Unknown error')
    .replace(/https?:\/\/\S+/g, '[endpoint]')
    .replace(/sk-[A-Za-z0-9._-]+/g, '[key]')
    .slice(0, 400);
}

function profileById(id) {
  const config = loadConfig();
  const profile = config.profiles.find((p) => p.id === id) || config.profiles[0];
  if (!profile) throw new Error('尚未配置 API 档位');
  const secrets = loadSecrets();
  const key = secrets[profile.id];
  if (!key) throw new Error('该档位没有可用的 API Key');
  return { profile, key };
}

/** 档位可选的额外请求体/请求头：让不同中转和私有网关的参数都能兼容。 */
function extraParts(profile) {
  const body = profile && profile.extraBody && typeof profile.extraBody === 'object' && !Array.isArray(profile.extraBody) ? profile.extraBody : {};
  const headers = profile && profile.extraHeaders && typeof profile.extraHeaders === 'object' && !Array.isArray(profile.extraHeaders) ? profile.extraHeaders : {};
  const cleanHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!k || typeof v !== 'string' && typeof v !== 'number') continue;
    cleanHeaders[String(k)] = String(v);
  }
  return { body, headers: cleanHeaders };
}

function requestHeaders(profile, key) {
  return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...extraParts(profile).headers };
}

/** /models 地址：base 模式在 Base URL 后补 /models；full 模式把 /chat/completions 换成 /models。 */
function modelsEndpoint(profile) {
  const u = new URL(String(profile?.baseUrl || '').trim());
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) {
    throw new Error('Use HTTPS or explicit local HTTP');
  }
  if (u.username || u.password || u.search || u.hash) throw new Error('URL cannot contain credentials, query or fragment');
  u.pathname = u.pathname.replace(/\/+$/, '');
  if (profile.endpointMode === 'full' && u.pathname.endsWith('/chat/completions')) {
    u.pathname = u.pathname.slice(0, -'/chat/completions'.length);
  }
  u.pathname += '/models';
  return u.toString();
}

function parseModelList(data) {
  const raw = Array.isArray(data) ? data : (data?.data || data?.models || []);
  const ids = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') ids.push(item);
      else if (item && typeof item === 'object') {
        const id = item.id || item.name || item.model || item.slug;
        if (typeof id === 'string' && id) ids.push(id);
      }
    }
  } else if (raw && typeof raw === 'object') {
    ids.push(...Object.keys(raw));
  }
  return [...new Set(ids.filter((x) => typeof x === 'string' && x.trim()))].sort((a, b) => a.localeCompare(b));
}

async function streamChat({ profile, key, messages, onDelta, signal, maxTokens }) {
  const { chatEndpoint } = await core('endpoint');
  const { chatDeltas } = await core('sse');
  const endpoint = chatEndpoint({ baseUrl: profile.baseUrl, endpointMode: profile.endpointMode });

  const run = async (limit) => {
    const body = { model: profile.model, messages, stream: true, ...extraParts(profile).body };
    if (limit) body.max_tokens = limit;
    const started = Date.now();
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: requestHeaders(profile, key),
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) throw new Error(`服务返回 HTTP ${response.status}`);
    const type = response.headers.get('content-type') || '';
    let text = '';
    if (type.includes('text/event-stream') && response.body) {
      for await (const delta of chatDeltas(response.body)) {
        text += delta;
        onDelta?.(delta);
      }
      return { text, ms: Date.now() - started };
    }
    const data = await response.json();
    text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) return { text: '', ms: Date.now() - started, empty: true };
    onDelta?.(text);
    return { text, ms: Date.now() - started };
  };

  if (!maxTokens) {
    const result = await run(0);
    if (!result.text.trim()) throw new Error('服务没有返回可朗读的正文');
    return result;
  }

  let result;
  try {
    result = await run(maxTokens);
  } catch (error) {
    // max_tokens 被推理内容吃掉时会没有正文：不限长度重试一次。
    if (!/no spoken content|没有返回/i.test(String(error?.message))) throw error;
    result = await run(0);
  }
  if (!result.text.trim()) {
    result = await run(0);
  }
  if (!result.text.trim()) throw new Error('服务没有返回可朗读的正文（可能是模型只给了思考过程）');
  return result;
}

async function chatOnce({ profile, key, messages, maxTokens = 800, signal }) {
  const { chatEndpoint } = await core('endpoint');
  const endpoint = chatEndpoint({ baseUrl: profile.baseUrl, endpointMode: profile.endpointMode });
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: requestHeaders(profile, key),
    body: JSON.stringify({ model: profile.model, messages, stream: false, max_tokens: maxTokens, ...extraParts(profile).body }),
    signal,
  });
  if (!response.ok) throw new Error(`服务返回 HTTP ${response.status}`);
  const data = await response.json();
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('服务没有返回内容');
  return text;
}

const PARAKEET_FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'];
const QWEN3_FILES = ['conv_frontend.onnx', 'encoder.int8.onnx', 'decoder.int8.onnx'];
const QWEN3_TOKENIZER_FILES = ['vocab.json', 'merges.txt'];

const appDataDir = () => process.env.APPDATA || app.getPath('appData');

function engineDirs(engine) {
  const config = loadConfig();
  const custom = String(config.settings.asrModelDir || '');
  const looksQwen3 = /qwen/i.test(custom);
  if (engine === 'qwen3') {
    return [looksQwen3 ? custom : '', userPath('models', 'qwen3-asr-0.6b-int8'), path.join(APP_DIR, 'models', 'qwen3-asr-0.6b-int8')]
      .filter(Boolean);
  }
  return [
    custom && !looksQwen3 ? custom : '',
    userPath('models', 'parakeet-tdt-0.6b-v3'),
    path.join(APP_DIR, 'models', 'parakeet-tdt-0.6b-v3'),
    path.join(appDataDir(), 'com.langagent.app', 'models', 'parakeet-tdt-0.6b-v3'),
  ].filter(Boolean);
}

const hasParakeet = (dir) =>
  PARAKEET_FILES.every((f) => fs.existsSync(path.join(dir, f)));

const hasQwen3 = (dir) =>
  QWEN3_FILES.every((f) => fs.existsSync(path.join(dir, f))) &&
  QWEN3_TOKENIZER_FILES.every((f) => fs.existsSync(path.join(dir, 'tokenizer', f)));

function findModel(engine) {
  const check = engine === 'qwen3' ? hasQwen3 : hasParakeet;
  return engineDirs(engine).find((dir) => check(dir)) || '';
}

const engines = {
  parakeet: { rec: null, dir: '', loadMs: 0, pending: null },
  qwen3: { rec: null, dir: '', loadMs: 0, pending: null },
};

/** auto：优先 qwen3（中英混说），缺模型时退回 parakeet（纯英语）。 */
function preferredEngine() {
  const want = String(loadConfig().settings.sttEngine || 'auto');
  if (want === 'qwen3' || want === 'parakeet') return want;
  if (findModel('qwen3')) return 'qwen3';
  if (findModel('parakeet')) return 'parakeet';
  return '';
}

function engineSummary() {
  const out = {};
  for (const name of ['parakeet', 'qwen3']) {
    const dir = findModel(name);
    out[name] = { ready: Boolean(dir), dir, loaded: Boolean(engines[name].rec) };
  }
  return out;
}

async function loadEngine(engine) {
  const wanted = engine && engine !== 'auto' ? engine : '';
  const name = wanted || preferredEngine();
  if (!name) throw new Error('未找到本地语音识别模型：请把模型放进 %APPDATA%\\english-oral-tutor\\models\\ 或在设置里指定目录');
  if (!engines[name]) throw new Error(`不支持的识别引擎：${wanted || name}`);
  const slot = engines[name];
  if (slot.rec) return { engine: name, ...slot };
  if (slot.pending) return slot.pending;
  slot.pending = (async () => {
    const dir = findModel(name);
    if (!dir) throw new Error(`未找到 ${name} 语音识别模型文件（目录不完整）`);
    // ASR/LID 用 2.0.4 别名（支持 per-stream language 选项）；TTS 仍用 1.13.4（2.0.x 弃用了 Kokoro dataDir，会丢数字/缩写）。
    const mod = await import('sherpa-onnx-node2').then((m) => (m.OfflineRecognizer ? m : m.default));
    const file = (f) => path.join(dir, f);
    const started = Date.now();
    const modelConfig =
      name === 'qwen3'
        ? {
            qwen3Asr: {
              convFrontend: file('conv_frontend.onnx'),
              encoder: file('encoder.int8.onnx'),
              decoder: file('decoder.int8.onnx'),
              tokenizer: path.join(dir, 'tokenizer'),
            },
            numThreads: 2,
          }
        : {
            transducer: {
              encoder: file('encoder.int8.onnx'),
              decoder: file('decoder.int8.onnx'),
              joiner: file('joiner.int8.onnx'),
            },
            tokens: file('tokens.txt'),
            numThreads: 2,
          };
    slot.rec = await mod.OfflineRecognizer.createAsync({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig,
    });
    slot.dir = dir;
    slot.loadMs = Date.now() - started;
    return { engine: name, ...slot };
  })().finally(() => { slot.pending = null; });
  return slot.pending;
}

/** 本地音色发现：每个 `models\vits-piper-*` 目录放一个 piper 声音（onnx + tokens + espeak-ng-data）。 */
const VOICE_NAME_HINTS = {
  'en_US-lessac-medium': 'Lessac · 美音女声（默认）',
  'en_US-amy-medium': 'Amy · 美音女声（清晰）',
  'en_GB-alba-medium': 'Alba · 英音女声',
  'en_US-ryan-medium': 'Ryan · 美音男声',
};

const DEFAULT_VOICE_ID = 'vits-piper-en_US-lessac-medium';

function ttsVoices() {
  const root = userPath('models');
  const dirs = [];
  try {
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith('vits-piper-')) continue;
      const dir = path.join(root, name);
      const onnx = fs.readdirSync(dir).find((f) => f.endsWith('.onnx'));
      if (!onnx) continue;
      if (!fs.existsSync(path.join(dir, 'tokens.txt'))) continue;
      // 音色目录可能正在被拷贝；espeak 的 phontab 是最能判定「完整」的文件。
      if (!fs.existsSync(path.join(dir, 'espeak-ng-data', 'phontab'))) continue;
      const voice = name.replace(/^vits-piper-/, '');
      dirs.push({
        id: name,
        voice,
        label: VOICE_NAME_HINTS[voice] || voice,
        dir,
        onnx: path.join(dir, onnx),
      });
    }
  } catch {
    /* 没有 models 目录就是没音色 */
  }
  dirs.sort((a, b) => {
    if (a.id === DEFAULT_VOICE_ID) return -1;
    if (b.id === DEFAULT_VOICE_ID) return 1;
    return a.voice.localeCompare(b.voice);
  });
  return dirs;
}

function resolveVoice() {
  const wanted = String(loadConfig().settings.ttsVoice || '');
  const list = ttsVoices();
  if (!list.length) return null;
  const custom = String(loadConfig().settings.ttsModelDir || '');
  if (custom) {
    const onnx = fs.existsSync(custom) && custom.endsWith('.onnx')
      ? custom
      : (fs.existsSync(custom) ? fs.readdirSync(custom).find((f) => f.endsWith('.onnx')) : '');
    if (onnx) {
      const dir = fs.existsSync(custom) && custom.endsWith('.onnx') ? path.dirname(custom) : custom;
      const file = path.join(dir, onnx);
      if (fs.existsSync(file)) return { id: 'custom', voice: 'custom', label: '自定义音色', dir, onnx: file };
    }
  }
  return list.find((v) => v.id === wanted) || list[0];
}

function ttsModelDir() {
  const voice = resolveVoice();
  return voice ? voice.dir : '';
}

/** Kokoro（82M，Apache-2.0 权重）多语言版：CPU 可跑，音质明显好于 piper。 */
const KOKORO_DIR_NAME = 'kokoro-multi-lang-v1_0';
const KOKORO_DIRS = { v1_0: 'kokoro-multi-lang-v1_0', v1_1: 'kokoro-multi-lang-v1_1' };

function kokoroDirFor(version) {
  const root = userPath('models', KOKORO_DIRS[version] || KOKORO_DIRS.v1_0);
  const required = ['model.onnx', 'voices.bin', 'tokens.txt'];
  const ok = (dir) => dir
    && required.every((f) => fs.existsSync(path.join(dir, f)))
    && fs.existsSync(path.join(dir, 'espeak-ng-data'));
  if (ok(root)) return root;
  const alt = path.join(APP_DIR, 'models', KOKORO_DIRS[version] || KOKORO_DIRS.v1_0);
  return ok(alt) ? alt : '';
}

function kokoroVersions() {
  return Object.keys(KOKORO_DIRS).filter((key) => Boolean(kokoroDirFor(key)));
}

function kokoroDir() {
  const custom = String(loadConfig().settings.kokoroDir || '');
  if (custom && fs.existsSync(path.join(custom, 'model.onnx'))) return custom;
  const wanted = String(loadConfig().settings.kokoroModel || 'v1_0');
  return kokoroDirFor(wanted) || kokoroDirFor('v1_0') || kokoroDirFor('v1_1');
}

function nodeBinary() {
  const candidates = [
    process.env.ENGLISH_TUTOR_NODE || '',
    path.join(process.resourcesPath || '', 'node', 'node.exe'),
    'C:\\Program Files\\nodejs\\node.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe'),
  ].filter(Boolean);
  return candidates.find((file) => fs.existsSync(file)) || '';
}

const MELO_DIR_NAME = 'vits-melo-tts-zh_en';
function meloDir() {
  const custom = String(loadConfig().settings.meloDir || '');
  const cands = [custom, userPath('models', MELO_DIR_NAME), path.join(APP_DIR, 'models', MELO_DIR_NAME)].filter(Boolean);
  return cands.find((d) => fs.existsSync(path.join(d, 'model.int8.onnx')) && fs.existsSync(path.join(d, 'tokens.txt')) && fs.existsSync(path.join(d, 'lexicon.txt'))) || '';
}

const MATCHA_DIR_NAME = 'matcha-icefall-zh-en';
function matchaDir() {
  const custom = String(loadConfig().settings.matchaDir || '');
  const cands = [custom, userPath('models', MATCHA_DIR_NAME), path.join(APP_DIR, 'models', MATCHA_DIR_NAME)].filter(Boolean);
  return cands.find((d) => fs.existsSync(path.join(d, 'model-steps-3.onnx'))
    && fs.existsSync(path.join(d, 'vocos-16khz-univ.onnx'))
    && fs.existsSync(path.join(d, 'lexicon.txt'))
    && fs.existsSync(path.join(d, 'tokens.txt'))) || '';
}

function preferredTts() {
  const settings = loadConfig().settings;
  const want = String(settings.ttsEngine || 'auto');
  if (want === 'system') return 'system';
  if (want === 'http') return String(settings.ttsHttpUrl || '').trim() ? 'http' : 'piper';
  const hasKokoro = Boolean(kokoroDir() && nodeBinary());
  const hasPiper = Boolean(resolveVoice() && nodeBinary());
  const hasMelo = Boolean(meloDir() && nodeBinary());
  const hasMatcha = Boolean(matchaDir() && nodeBinary());
  if (want === 'matcha') return hasMatcha ? 'matcha' : hasKokoro ? 'kokoro' : hasPiper ? 'piper' : 'system';
  if (want === 'melotts') return hasMelo ? 'melotts' : hasKokoro ? 'kokoro' : hasPiper ? 'piper' : 'system';
  if (want === 'kokoro') return hasKokoro ? 'kokoro' : hasPiper ? 'piper' : 'system';
  if (want === 'piper') return hasPiper ? 'piper' : hasKokoro ? 'kokoro' : 'system';
  if (hasKokoro) return 'kokoro';
  return hasPiper ? 'piper' : 'system';
}

/**
 * Electron 运行时禁止 native 外部缓冲，sherpa 生成音频会抛 "External buffers are not allowed"，
 * 所以朗读放到真正的 node.exe 子进程里跑，主进程只做 JSONL 收发。换音色时重启该进程。
 */
/** 每种引擎一个常驻 worker，互不干扰（中英双语切换不需要反复重启）。 */
const ttsPool = new Map();

/** 结构化 TTS 指标（内存环 + debug.log 一行 TTS_METRIC），用于性能页与验收 CSV。 */
const ttsMetrics = [];
const ttsCacheStats = { hits: 0, misses: 0, bytes: 0, limitBytes: 0 };

function logTtsSync(message) {
  try { fs.appendFileSync(userPath('debug.log'), `${new Date().toISOString()} ${message}\n`); } catch { /* 日志失败不影响主流程 */ }
}

function recordTtsMetric(entry) {
  ttsMetrics.push(entry);
  if (ttsMetrics.length > 200) ttsMetrics.shift();
  logTtsSync(`TTS_METRIC ${JSON.stringify(entry)}`);
}

function percentileOf(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function ttsWorkerPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'tts-worker.cjs')
    : path.join(__dirname, 'tts-worker.cjs');
}

/** 中文专用 VITS 声库（sherpa 格式：onnx + tokens.txt + lexicon.txt，可选 rule fsts）。 */
const ZH_VITS_VOICES = {
  theresa: { dirName: 'vits-zh-hf-theresa', label: 'Theresa · 女声', multi: false, maxSid: 0 },
  aishell3: { dirName: 'vits-zh-aishell3', label: 'AISHELL3 · 多说话人', multi: true, maxSid: 174 },
  chaowen: { dirName: 'vits-zh-chaowen', label: 'Chaowen · 男声', multi: false, maxSid: 0 },
};

function modelOnnxIn(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.onnx'));
  return files.find((f) => !f.includes('.int8.')) || files[0] || '';
}

function zhVitsDirFor(voice) {
  const info = ZH_VITS_VOICES[voice];
  if (!info) return '';
  const dir = userPath('models', info.dirName);
  if (!fs.existsSync(dir)) return '';
  const onnx = modelOnnxIn(dir);
  return onnx && fs.existsSync(path.join(dir, 'tokens.txt')) && fs.existsSync(path.join(dir, 'lexicon.txt')) ? dir : '';
}

function currentZhVoice() {
  const v = String(loadConfig().settings.zhVoice || 'theresa');
  if (v === 'kokoro') return 'kokoro';
  return ZH_VITS_VOICES[v] ? v : 'theresa';
}

function zhVitsDir() {
  const v = currentZhVoice();
  return v === 'kokoro' ? zhVitsDirFor('theresa') : zhVitsDirFor(v);
}

function zhVoiceOptions() {
  return Object.entries(ZH_VITS_VOICES).map(([id, info]) => ({
    id, label: info.label, multi: info.multi, maxSid: info.maxSid, ready: Boolean(zhVitsDirFor(id) && nodeBinary()),
  }));
}

function ttsTarget(kind) {
  if (kind === 'kokoro') {
    const dir = kokoroDir();
    if (!dir) throw new Error('未找到 Kokoro 模型目录');
    return { id: `kokoro:${dir}`, dir, onnx: path.join(dir, 'model.onnx') };
  }
  if (kind === 'melotts') {
    const dir = meloDir();
    if (!dir) throw new Error('未找到 MeloTTS 模型目录');
    return { id: `melo:${dir}`, dir, onnx: path.join(dir, 'model.int8.onnx') };
  }
  if (kind === 'matcha') {
    const dir = matchaDir();
    if (!dir) throw new Error('未找到 Matcha 双语模型目录');
    return { id: `matcha:${dir}`, dir, onnx: path.join(dir, 'model-steps-3.onnx') };
  }
  if (kind === 'zhvits') {
    const dir = zhVitsDir();
    if (!dir) throw new Error('未找到中文专用语音模型目录');
    const onnx = modelOnnxIn(dir);
    return { id: `zhvits:${dir}`, dir, onnx: path.join(dir, onnx) };
  }
  const voice = resolveVoice();
  if (!voice) throw new Error('未找到本地朗读音色（模型目录里没有 vits-piper-* 目录）');
  return { id: `piper:${voice.id}`, dir: voice.dir, onnx: voice.onnx };
}

function ensureTtsWorker(kind = 'piper') {
  const target = ttsTarget(kind);
  const configured = Number(loadConfig().settings.ttsThreads) || 2;
  const threads = Math.max(1, Math.min(4, configured));
  let slot = ttsPool.get(kind);
  // 只在目标模型变化、线程数变化或进程已退出时重启；换音色/换语速/换语言都不重启模型。
  const sameSlot = slot && slot.worker && !slot.worker.killed && slot.targetId === target.id && slot.threads === threads;
  if (sameSlot) return slot;
  if (slot && slot.worker && !slot.worker.killed) {
    try { slot.worker.kill(); } catch { /* 忽略 */ }
    logTtsSync(`TTS_WORKER restart kind=${kind} from=${slot.targetId}/${slot.threads} to=${target.id}/${threads}`);
  }
  const node = nodeBinary();
  if (!node) throw new Error('未找到 node.exe，无法启动本地朗读进程');
  const child = spawn(node, [ttsWorkerPath(), target.onnx, target.dir, kind, String(threads)], {
    cwd: app.isPackaged ? process.resourcesPath : APP_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  slot = { worker: child, targetId: target.id, threads, dir: target.dir, seq: 0, waiters: new Map(), ready: false, pid: child.pid, engine: kind };
  ttsPool.set(kind, slot);

  const handle = (line) => {
    const text = line.trim();
    if (!text) return;
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    if (payload.id === undefined) {
      if (payload.ready) slot.ready = true;
      return;
    }
    const waiter = slot.waiters.get(payload.id);
    if (!waiter) return;
    slot.waiters.delete(payload.id);
    clearTimeout(waiter.timer);
    if (payload.error) waiter.reject(new Error(payload.error));
    else waiter.resolve(payload);
  };

  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) handle(line);
  });
  child.stderr.on('data', (chunk) => {
    try { fs.appendFileSync(userPath('debug.log'), `${new Date().toISOString()} TTS_WORKER ${String(chunk).trim().slice(0, 300)}\n`); } catch {}
  });
  const failAll = (reason) => {
    for (const [, waiter] of slot.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    slot.waiters.clear();
    slot.worker = null;
    slot.ready = false;
  };
  child.on('exit', (code) => failAll(`朗读进程退出（code ${code}）`));
  child.on('error', (error) => failAll(`朗读进程启动失败：${error.message}`));
  return slot;
}

function ttsRequest(kind, payload, timeoutMs = 25000) {
  const slot = ensureTtsWorker(kind);
  const id = (slot.seq += 1);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      slot.waiters.delete(id);
      reject(new Error('朗读超时'));
    }, timeoutMs);
    slot.waiters.set(id, { resolve, reject, timer });
    slot.worker.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
  });
}

/** 内存朗读缓存：只存在本进程内存里，不落盘、不写私人文本；上限默认 96MB（可配）。 */
class ByteLRU {
  constructor(limit) { this.limit = limit; this.bytes = 0; this.map = new Map(); }
  setLimit(limit) {
    this.limit = limit;
    ttsCacheStats.limitBytes = limit;
    while (this.bytes > this.limit && this.map.size) {
      const first = this.map.keys().next().value;
      this.bytes -= this.map.get(first).n;
      this.map.delete(first);
    }
  }
  get(key) {
    const item = this.map.get(key);
    if (!item) return null;
    this.map.delete(key);
    this.map.set(key, item);
    return item;
  }
  set(key, value) {
    const n = value.n;
    if (!Number.isFinite(n) || n > this.limit) return false;
    const old = this.map.get(key);
    if (old) { this.bytes -= old.n; this.map.delete(key); }
    while (this.bytes + n > this.limit && this.map.size) {
      const first = this.map.keys().next().value;
      this.bytes -= this.map.get(first).n;
      this.map.delete(first);
    }
    this.map.set(key, value);
    this.bytes += n;
    ttsCacheStats.bytes = this.bytes;
    return true;
  }
  clear() { this.map.clear(); this.bytes = 0; ttsCacheStats.bytes = 0; }
  get size() { return this.map.size; }
}

const ttsCache = new ByteLRU(96 * 1024 * 1024);
const NORMALIZER_VERSION = 'speech-v2';

function modelFingerprint(kind) {
  try {
    const target = ttsTarget(kind);
    const st = fs.statSync(target.onnx);
    return `${kind}:${path.basename(target.dir)}:${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return `${kind}:missing`;
  }
}

function ttsCacheKey(fingerprint, lang, sid, speed, text) {
  return crypto.createHash('sha256').update(JSON.stringify([
    fingerprint, lang, sid, speed.toFixed(2), NORMALIZER_VERSION, text,
  ])).digest('hex');
}

/** 朗读进程意外退出（或切换引擎被我们杀掉）时重启一次再试，不把内部错误抛给用户。 */
async function ttsRequestWithRetry(kind, payload) {
  try {
    return await ttsRequest(kind, payload);
  } catch (error) {
    const message = String(error?.message || error);
    if (/朗读进程退出|朗读进程启动失败|朗读超时/.test(message)) {
      const slot = ttsPool.get(kind);
      try { slot?.worker?.kill(); } catch { /* 忽略 */ }
      if (slot) { slot.worker = null; slot.ready = false; }
      return await ttsRequest(kind, payload);
    }
    throw error;
  }
}

/**
 * 保守的脚本路由：英文短语（含缩写、邮箱、3.5、C++）整体留给英语引擎，
 * 中文（连同中文标点和数字）留给中文引擎；歧义片段保持原顺序，字幕永远用原文。
 */
function splitScriptRuns(text, preferred = 'zh') {
  const source = String(text || '');
  const chunks = source.match(/[A-Za-z][A-Za-z0-9]*(?:[.'’+\-][A-Za-z0-9]+|\+\+)*(?:[ \t]+[A-Za-z][A-Za-z0-9]*(?:[.'’+\-][A-Za-z0-9]+|\+\+)*)*|[^A-Za-z]+|[A-Za-z]/gu) || [];
  const out = [];
  let pending = '';
  for (const chunk of chunks) {
    const lang = /\p{Script=Han}/u.test(chunk) ? 'zh' : /[A-Za-z]/.test(chunk) ? 'en' : null;
    if (!lang) {
      if (out.length) out[out.length - 1].text += chunk;
      else pending += chunk;
      continue;
    }
    const last = out[out.length - 1];
    if (last && last.lang === lang) last.text += pending + chunk;
    else out.push({ lang, text: pending + chunk });
    pending = '';
  }
  if (pending) out.push({ lang: preferred, text: pending });
  const merged = [];
  for (const run of out) {
    const last = merged[merged.length - 1];
    if (last && last.lang === run.lang) last.text += run.text;
    else merged.push({ ...run });
  }
  return merged;
}

/**
 * 去掉首尾静音 + 统一响度；可选一阶低通（lowpassHz）柔化高频，减少 Theresa 的尖锐感。
 */
function polishWav(base64, options = {}) {
  const { padMs = 25, targetRms = 0.09, maxGain = 3.5, threshold = 0.008, lowpassHz = 0 } = options;
  const buf = Buffer.from(base64, 'base64');
  if (buf.length < 44) return { wav: base64, seconds: 0 };
  const rate = buf.readUInt32LE(24);
  const channels = buf.readUInt16LE(22);
  const bits = buf.readUInt16LE(34);
  if (bits !== 16 || channels !== 1) return { wav: base64, seconds: (buf.length - 44) / 2 / (rate || 24000) };
  const offset = buf.indexOf('data') + 8;
  const total = (buf.length - offset) / 2;
  if (total <= 0) return { wav: base64, seconds: 0 };

  let first = -1;
  let last = -1;
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < total; i += 1) {
    const v = buf.readInt16LE(offset + i * 2) / 32768;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sum += v * v;
    if (a > threshold) { if (first < 0) first = i; last = i; }
  }
  if (first < 0) return { wav: base64, seconds: total / rate };
  const pad = Math.round((padMs / 1000) * rate);
  const from = Math.max(0, first - pad);
  const to = Math.min(total - 1, last + pad);
  const len = to - from + 1;
  const rms = Math.sqrt(sum / total) || 0.0001;
  let gain = Math.min(maxGain, Math.max(0.6, targetRms / rms));
  if (peak * gain > 0.95) gain = 0.95 / peak;

  const out = Buffer.alloc(44 + len * 2);
  buf.copy(out, 0, 0, 44);
  out.writeUInt32LE(36 + len * 2, 4);
  out.writeUInt32LE(len * 2, 40);
  // 二阶 Butterworth 低通（RBJ biquad）：比一阶更明显削掉 5–10 kHz 的尖锐感，同时保留语音主体。
  let b0 = 1; let b1 = 0; let b2 = 0; let a1 = 0; let a2 = 0;
  if (lowpassHz > 0) {
    const w0 = (2 * Math.PI * Math.min(lowpassHz, rate * 0.45)) / rate;
    const cos = Math.cos(w0);
    const qAlpha = Math.sin(w0) / (2 * 0.7071);
    const a0 = 1 + qAlpha;
    b0 = ((1 - cos) / 2) / a0;
    b1 = (1 - cos) / a0;
    b2 = ((1 - cos) / 2) / a0;
    a1 = (-2 * cos) / a0;
    a2 = (1 - qAlpha) / a0;
  }
  let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
  for (let i = 0; i < len; i += 1) {
    let v = (buf.readInt16LE(offset + (from + i) * 2) / 32768) * gain;
    if (lowpassHz > 0) {
      const y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = y; v = y;
    }
    out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2);
  }
  return { wav: out.toString('base64'), seconds: len / rate, trimLeadMs: Math.round((first - from) / rate * 1000), trimTailMs: Math.round((to - last) / rate * 1000) };
}

/**
 * 去首尾静音 + 4 ms 边缘淡入淡出（只用于不同引擎拼接的经典档，docs/02 §4）：
 * 阈值 0.006，单端最多裁 80 ms（且不超过片长 25%），避免切到辅音起音/尾音；统一音色整句不走这里。
 */
function trimJoinEdge(chunk, sampleRate) {
  const n = Math.floor(chunk.length / 2);
  if (process.env.TUTOR_JOIN_TRIM === '0' || n < Math.floor(sampleRate * 0.05)) return chunk;
  const maxTrim = Math.min(Math.floor(sampleRate * 0.08), Math.floor(n * 0.25));
  const thr = Math.round(0.006 * 32768);
  let start = 0;
  while (start < maxTrim && Math.abs(chunk.readInt16LE(start * 2)) < thr) start += 1;
  let end = n;
  while (n - end < maxTrim && Math.abs(chunk.readInt16LE((end - 1) * 2)) < thr) end -= 1;
  if (end <= start) return chunk;
  const out = Buffer.from(chunk.subarray(start * 2, end * 2));
  const fade = Math.min(Math.floor(out.length / 4), Math.floor(sampleRate * 0.004));
  const samples = Math.floor(out.length / 2);
  for (let i = 0; i < fade; i += 1) {
    const k = i / fade;
    out.writeInt16LE(Math.round(out.readInt16LE(i * 2) * k), i * 2);
    const j = samples - 1 - i;
    out.writeInt16LE(Math.round(out.readInt16LE(j * 2) * k), j * 2);
  }
  return out;
}

/** 合并多段 WAV（16-bit 单声道，同采样率）：解析 PCM 后拼接，片段间留 gapMs 静音。 */
function concatWavs(parts, gapMs = 180) {
  const pcmChunks = [];
  let sampleRate = 24000;
  for (const part of parts) {
    const buf = part.pcm;
    if (!buf || buf.length < 44) continue;
    sampleRate = part.sampleRate || sampleRate;
    pcmChunks.push(trimJoinEdge(buf.subarray(44), sampleRate));
  }
  const gap = Buffer.alloc(Math.round(sampleRate * (gapMs / 1000)) * 2);
  const body = [];
  pcmChunks.forEach((chunk, index) => {
    if (index > 0) body.push(gap);
    body.push(chunk);
  });
  const data = Buffer.concat(body);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return {
    wav: Buffer.concat([header, data]).toString('base64'),
    sampleRate,
    seconds: +(data.length / 2 / sampleRate).toFixed(2),
  };
}

/** 音标专用字符（用于把 IPA 从「要朗读的文本」里剔除，避免 TTS 把 /ˈkɒmftəbl/ 当字读出来）。 */
const IPA_CHAR = /[ɪʊɛɔɑɒʌɜəʃʒθðŋɐɹɾʔɟɡʍɥɯɰχʁħʕʉɨɘɵɞɤɶæøœɚɝˈˌː]/;

function stripIpaForSpeech(text) {
  return String(text || '')
    .replace(/\s*\/[^/\n]{1,80}\/\s*/g, (m) => (IPA_CHAR.test(m) ? ' ' : m))
    .replace(/\s*\[[^\]\n]{1,80}\]\s*/g, (m) => (IPA_CHAR.test(m) ? ' ' : m))
    .replace(/[^\s\u4e00-\u9fff]+/g, (token) => (IPA_CHAR.test(token) ? ' ' : token))
    .replace(/\bIPA\b\s*[:：]?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 朗读前清理模型输出里的标记，避免念出星号、引号、括号注记或音标。 */
function forSpeech(text) {
  const cleaned = stripIpaForSpeech(String(text || ''))
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[*_#>`]/g, ' ')
    .replace(/[\\/|~^]/g, ' ')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1200);
  return cleaned;
}

function createWindow() {
  win = new BrowserWindow({
    width: Number(process.env.TUTOR_WIN_W) || 1280,
    height: Number(process.env.TUTOR_WIN_H) || 860,
    minWidth: 800,
    minHeight: 600,
    backgroundColor: '#ffffff',
    icon: windowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  const e2e = process.argv.includes('--e2e') || process.env.E2E === '1';
  const e2eLong = process.argv.includes('--e2e-long') || process.env.E2E_LONG === '1';
  const probe = process.argv.includes('--mic-probe') || process.env.MIC_PROBE === '1';
  const shot = process.argv.includes('--shot') || process.env.SHOT === '1';
  const hash = shot ? 'shot-settings' : probe ? 'mic-probe' : e2e ? 'e2e' : e2eLong ? 'e2e-long' : '';
  win.loadFile(path.join(APP_DIR, 'dist-ui', 'index.html'), hash ? { hash } : undefined);
  if (process.env.TUTOR_ZOOM) {
    win.webContents.once('did-finish-load', () => {
      try { win.webContents.setZoomFactor(Number(process.env.TUTOR_ZOOM) || 1); } catch { /* ignore */ }
    });
  }
}

function trusted(event) {
  if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
    throw new Error('Invalid IPC sender');
  }
}

ipcMain.handle('debug:log', (event, message) => {
  try {
    trusted(event);
    const stamp = new Date().toISOString();
    fs.appendFileSync(userPath('debug.log'), `${stamp} ${String(message)}\n`, 'utf8');
  } catch {}
  return { ok: true };
});

/** 端到端测试用：截当前窗口存 PNG，便于核对界面真实渲染结果。 */
ipcMain.handle('debug:capture', async (event, name) => {
  trusted(event);
  const dir = userPath('debug');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${String(name || 'shot').replace(/[^a-z0-9_-]/gi, '_')}.png`);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (!win.isVisible()) win.show();
      win.webContents.invalidate();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await win.webContents.executeJavaScript('document.body.offsetHeight').catch(() => {});
      const image = await win.webContents.capturePage();
      const png = image.toPNG();
      if (!png.length) throw new Error('empty png');
      fs.writeFileSync(file, png);
      return { ok: true, path: file };
    } catch (error) {
      if (attempt === 2) return { ok: false, message: sanitize(error?.message || error) };
    }
  }
  return { ok: false };
});

app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('app.englishtutor');
  // 本地密钥写入工具（仅命令行显式 --set-key + 环境变量时生效，不写日志、不暴露给渲染层）。
  if (process.argv.includes('--set-key')) {
    try {
      const id = String(process.env.TUTOR_PROFILE_ID || 'p_relay');
      const key = String(process.env.TUTOR_KEY || '');
      if (!key) throw new Error('TUTOR_KEY 未设置');
      const secrets = loadSecrets();
      secrets[id] = key;
      if (!saveSecrets(secrets)) throw new Error('safeStorage 不可用');
      console.log(`SET_KEY_OK profile=${id} total=${Object.keys(secrets).length}`);
      app.exit(0);
    } catch (error) {
      console.log(`SET_KEY_FAIL ${sanitize(error?.message || error)}`);
      app.exit(1);
    }
    return;
  }
  // QA 跑批模式：不建窗口，跑完直接退出。
  const qaMode = process.argv.find((arg) => arg === '--qa-text' || arg === '--qa-tts' || arg === '--qa-perf' || arg === '--qa-asr' || arg === '--qa-ipa' || arg === '--qa-phoneme' || arg === '--qa-lang');
  if (qaMode) {
    const log = (message) => {
      try { fs.appendFileSync(userPath('debug.log'), `${new Date().toISOString()} ${message}\n`); } catch {}
    };
    try {
      const dir = userPath('qa');
      fs.mkdirSync(dir, { recursive: true });
      for (const name of ['scenarios.csv', 'tts_texts.csv', 'tts_cases.csv']) {
        const from = path.join(APP_DIR, 'qa', name);
        if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, name));
      }
      const { runTextScenarios, runTtsTexts, runPerf } = require(path.join(__dirname, 'qa.cjs'));
      const config = loadConfig();
      const profile = config.profiles.find((p) => p.id === config.activeProfileId) || config.profiles[0];
      if (qaMode === '--qa-text' && !profile) throw new Error('没有可用的 API 档位，无法跑 QA');
      if (qaMode === '--qa-text') {
        await runTextScenarios({
          appDir: APP_DIR,
          qaDir: dir,
          callTurn: (payload) => turnCall({ ...payload, profileId: profile.id }),
          profile: `${profile.name}/${profile.model}`,
          log,
        });
      } else if (qaMode === '--qa-tts') {
        await runTtsTexts({ appDir: APP_DIR, qaDir: dir, say: ttsSay, log });
      } else if (qaMode === '--qa-ipa') {
        // 朗读前音标清理回归：IPA 必须从 speech 文本中剔除，普通单词/日期保留。
        const samples = [
          'Try comfortable /ˈkʌmftəbl/ again.',
          'It costs 12/25 dollars.',
          'Read this: /ˌɪntəˈnæʃənəl/.',
          'I say /wɔːtə/ for water, and /ˈkɒmftəbl/ for comfortable.',
          '发音是 /ˈvedʒtəbl/，试着读一遍。',
        ];
        for (const s of samples) log(`QA_IPA in=${s} out=${forSpeech(s)}`);
        log(`QA_DIFF ${JSON.stringify(wordDiff('I berry like it very much', 'I very like it very much'))}`);
        const res = await ttsSay({ text: samples[0], lang: 'en', speed: 1, noCache: true });
        log(`QA_IPA_TTS ok=${res.ok} seconds=${res.seconds || 0} voice=${res.voice || ''} msg=${res.message || ''}`);
        // 跟读示范：逐词 0.7x + 词间 1000ms 静音（与 tts:pairDemo 同一逻辑）。
        const parts = [];
        for (const word of ['very', 'berry']) {
          const r = await ttsSay({ text: word, lang: 'en', speed: 0.7, noCache: true });
          parts.push({ pcm: Buffer.from(r.wav, 'base64'), sampleRate: r.sampleRate || 24000, seconds: r.seconds || 0 });
          log(`QA_PAIR word=${word} sec=${Number(r.seconds || 0).toFixed(2)} rate=${r.sampleRate || 0}`);
        }
        const mergedPair = concatWavs(parts, 700);
        log(`QA_PAIR merged seconds=${mergedPair.seconds} sampleRate=${mergedPair.sampleRate} expected=${(parts.reduce((a, p) => a + Number(p.seconds || 0), 0) + 0.7).toFixed(2)}`);
      } else if (qaMode === '--qa-phoneme') {
        // 音素评估端到端（合成语音 + 测试音频；不是真人录音，不用于发布校准结论）。
        const wavToPcm = (b64) => {
          const buf = Buffer.from(b64, 'base64');
          const rate = buf.readUInt32LE(24);
          const ch = buf.readUInt16LE(22);
          const data = buf.subarray(44);
          const n = Math.floor(data.length / 2 / ch);
          const f = new Float32Array(n);
          for (let i = 0; i < n; i += 1) f[i] = data.readInt16LE(i * 2 * ch) / 32768;
          if (Math.round(rate) === 16000) return f;
          const ratio = rate / 16000;
          const outLen = Math.floor(n / ratio);
          const out = new Float32Array(outLen);
          for (let i = 0; i < outLen; i += 1) {
            const s = Math.floor(i * ratio); const e = Math.min(n, Math.floor((i + 1) * ratio));
            let sum = 0; for (let j = s; j < e; j += 1) sum += f[j];
            out[i] = sum / Math.max(1, e - s);
          }
          return out;
        };
        const status = phonemeStatusInfo();
        log(`QA_PHONEME status available=${status.available} calibration=${status.calibration ? JSON.stringify(status.calibration) : 'none'}`);
        // 16 组最小对立词：TTS 合成 → 音素对齐（合成语音只测管线，不代表真人或听感）。
        const pairs = readJson(path.join(APP_DIR, 'pronunciation', 'pairs.json'), []);
        const stat = { total: 0, research: 0, unavailable: 0, other: 0, editRates: [], inferMs: [], fails: [] };
        for (const pair of pairs) {
          const text = `${pair.a} ${pair.b}`;
          const demo = await ttsSay({ text: `${pair.a}. ${pair.b}.`, lang: 'en', speed: 1, noCache: true });
          stat.total += 1;
          if (!demo.ok || !demo.wav) { stat.other += 1; stat.fails.push(`${pair.id}:TTS_FAIL`); log(`QA_PHONEME pair=${pair.id} TTS_FAIL ${demo.message || ''}`); continue; }
          const pcm = wavToPcm(demo.wav);
          const r = await phonemeAssessInternal({ samples: pcm, referenceText: text, asrText: text, turnId: `qa-${pair.id}` });
          if (r.status === 'research_only') stat.research += 1;
          else if (r.status === 'unavailable') { stat.unavailable += 1; stat.fails.push(`${pair.id}:${String(r.reason || '').slice(0, 30)}`); }
          else stat.other += 1;
          if (r.diagnostics) stat.editRates.push(r.diagnostics.phoneEditRate);
          if (r.inferMs) stat.inferMs.push(r.inferMs);
          log(`QA_PHONEME pair=${pair.id} words=${pair.a}/${pair.b} dur=${Number(r.quality?.seconds || 0).toFixed(2)}s status=${r.status} reason=${r.reason || ''} editRate=${r.diagnostics ? r.diagnostics.phoneEditRate.toFixed(2) : ''} inferMs=${r.inferMs || 0}`);
        }
        const avg = (a) => (a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : 0);
        log(`QA_PHONEME_DONE total=${stat.total} research=${stat.research} unavailable=${stat.unavailable} other=${stat.other} avgEdit=${avg(stat.editRates)} avgInferMs=${avg(stat.inferMs)} fails=${stat.fails.join('|')}`);
        // 负例：词典未覆盖 / 内容不匹配 / 太短
        const neg1 = await phonemeAssessInternal({ samples: new Float32Array(16000 * 2), referenceText: 'very banana', asrText: 'very banana', turnId: 'qa-neg-dict' });
        log(`QA_PHONEME neg-dict status=${neg1.status} reason=${neg1.reason || ''}`);
        const neg2 = await phonemeAssessInternal({ samples: new Float32Array(16000 * 2), referenceText: 'very berry', asrText: 'completely unrelated sentence here', turnId: 'qa-neg-content' });
        log(`QA_PHONEME neg-content status=${neg2.status} reason=${neg2.reason || ''}`);
        const neg3 = await phonemeAssessInternal({ samples: new Float32Array(3200), referenceText: 'very berry', asrText: 'very berry', turnId: 'qa-neg-short' });
        log(`QA_PHONEME neg-short status=${neg3.status} reason=${neg3.reason || ''}`);
        const demo = await ttsSay({ text: 'very berry', lang: 'en', speed: 1, noCache: true });
        if (demo.ok && demo.wav) {
          const pcm = wavToPcm(demo.wav);
          const r = await phonemeAssessInternal({ samples: pcm, referenceText: 'very berry', asrText: 'very berry', turnId: 'qa-tts' });
          log(`QA_PHONEME tts-synth status=${r.status} reason=${r.reason || ''} evidence=${r.evidence?.length ?? 0} diag=${r.diagnostics ? JSON.stringify(r.diagnostics) : ''} inferMs=${r.inferMs || 0}`);
          // 真实录音经 opus 解码常有 1.002–1.013 峰值：验证不再误报 bad PCM。
          const over = Float32Array.from(pcm, (x) => x * 1.06);
          const ro = await phonemeAssessInternal({ samples: over, referenceText: 'very berry', asrText: 'West Burst', turnId: 'qa-overshoot' });
          log(`QA_PHONEME overshoot status=${ro.status} reason=${ro.reason || ''} q= ${ro.quality ? JSON.stringify(ro.quality) : ''}`);
          // 真实日志里 ASR 会把用户的 very berry 转写成中文「威利·贝瑞。」：按新状态应为 candidate（只给候选资格、不确认）。
          const rt = await phonemeAssessInternal({ samples: pcm, referenceText: 'very berry', asrText: '威利·贝瑞。', turnId: 'qa-translit' });
          log(`QA_PHONEME translit status=${rt.status} content=${rt.content || ''} reason=${rt.reason || ''}`);
          // 长中文句子不应进入对齐（应为 retry）。
          const rm = await phonemeAssessInternal({ samples: pcm, referenceText: 'very berry', asrText: '今天天气非常好我们一起去公园玩吧', turnId: 'qa-mismatch-cn' });
          log(`QA_PHONEME mismatch-cn status=${rm.status} content=${rm.content || ''} reason=${rm.reason || ''}`);
          // 确认后的译名候选（very berry 读成 West Burst）只给候选，不出证据。
          const rc = await phonemeAssessInternal({ samples: pcm, referenceText: 'very berry', asrText: 'West Burst', turnId: 'qa-candidate' });
          log(`QA_PHONEME candidate status=${rc.status} content=${rc.content || ''} evidence=${rc.evidence?.length ?? 0} reason=${rc.reason || ''}`);
        } else {
          log(`QA_PHONEME tts-synth TTS_FAIL ${demo.message || ''}`);
        }
        const wavFile = path.join(APP_DIR, 'testdata', 'speech1.wav');
        if (fs.existsSync(wavFile)) {
          const raw = fs.readFileSync(wavFile);
          const rate = raw.readUInt32LE(24);
          const data = raw.subarray(44);
          const n = Math.floor(data.length / 2);
          const f0 = new Float32Array(n);
          for (let i = 0; i < n; i += 1) f0[i] = data.readInt16LE(i * 2) / 32768;
          const ratio = rate / 16000;
          const outLen = Math.floor(n / ratio);
          const pcm = new Float32Array(outLen);
          for (let i = 0; i < outLen; i += 1) {
            const s = Math.floor(i * ratio); const e = Math.min(n, Math.floor((i + 1) * ratio));
            let sum = 0; for (let j = s; j < e; j += 1) sum += f0[j];
            pcm[i] = sum / Math.max(1, e - s);
          }
          const r1 = await phonemeAssessInternal({ samples: pcm, referenceText: 'very like', asrText: 'I very like play basketball because it make me happy', turnId: 'qa-speech1' });
          log(`QA_PHONEME speech1 status=${r1.status} reason=${r1.reason || ''} evidence=${r1.evidence?.length ?? 0} diag=${r1.diagnostics ? JSON.stringify(r1.diagnostics) : ''} inferMs=${r1.inferMs || 0}`);
          const silent = new Float32Array(16000 * 2);
          const r2 = await phonemeAssessInternal({ samples: silent, referenceText: 'very berry', asrText: 'very berry', turnId: 'qa-silent' });
          log(`QA_PHONEME silent status=${r2.status} reason=${r2.reason || ''}`);
        }
      } else if (qaMode === '--qa-lang') {
        // 语言纠偏回归：模拟 qwen3 自动结果跑偏成中文，验证 LID + 强制 English 重跑能纠正回来。
        const slot = await loadEngine('qwen3');
        const coreLang = await core('asrlang');
        const cases = [
          { name: 'en1', lang: 'en', text: 'I work in data processing.' },
          { name: 'en2', lang: 'en', text: 'Can you ask me first?' },
          { name: 'en3', lang: 'en', text: 'Vest best.' },
          { name: 'zh1', lang: 'zh', text: '我工作在数据处理。' },
          { name: 'zh2', lang: 'zh', text: '我不知道怎么说，请给我一点提示。' },
          { name: 'mix1', lang: 'mixed', text: '我们学习 present perfect tense，也就是现在完成时。' },
        ];
        for (const c of cases) {
          const r = await ttsSay({ text: c.text, lang: c.lang, speed: 1, noCache: true });
          if (!r.ok || !r.wav) { log(`QA_LANG ${c.name} TTS_FAIL ${r.message || ''}`); continue; }
          const pcm = wavBase64To16kPcm(r.wav);
          const auto = transcribePcm(slot, pcm);
          const lidLang = await detectLanguage(pcm);
          const wrongHint = transcribePcm(slot, pcm, c.lang === 'en' ? 'Chinese' : 'English');
          const forced = transcribePcm(slot, pcm, coreLang.lidToHint(lidLang));
          const picked = c.lang === 'en'
            ? coreLang.chooseRelanged(wrongHint.text, lidLang, forced.text)
            : coreLang.chooseRelanged(auto.text, lidLang, wrongHint.text);
          const clean = (s) => String(s || '').replace(/\s+/g, ' ').slice(0, 70);
          log(`QA_LANG ${c.name} lid=${lidLang} relanged=${picked.relanged} needsConfirm=${picked.needsConfirm} auto="${clean(auto.text)}" wrongHint="${clean(wrongHint.text)}" forced="${clean(forced.text)}" picked="${clean(picked.text)}"`);
          if (c.name === 'en1' || c.name === 'zh1') {
            // 模拟自动识别跑偏成中文，走与 asr:transcribe 相同的 relanguageIfNeeded 分支。
            const sim = await relanguageIfNeeded(slot, pcm, '我工作在数据处理。');
            log(`QA_LANG handler-${c.name} lid=${sim.lid} relanged=${sim.relanged} text="${clean(sim.text)}"`);
            // 走真实的 asrTranscribe：核对 ms 含 LID/重跑（ms >= decodeMs）且返回字段齐。
            const ipc = await asrTranscribe({ samples: pcm, engine: 'qwen3' });
            log(`QA_LANG ipc-${c.name} ok=${ipc.ok} decodeMs=${ipc.decodeMs} totalMs=${ipc.ms} lidIncluded=${Number(ipc.ms) >= Number(ipc.decodeMs)} relanged=${ipc.relanged} needsConfirm=${ipc.needsConfirm} text="${clean(ipc.text)}"`);
          }
        }
        log(`QA_LANG_DONE lidLoadMs=${lidLoadMs}`);
      } else if (qaMode === '--qa-asr') {
        // 长录音识别回归：用 5.11 秒真实语音拼出 10/25/35/45/60 秒，走与界面相同的 transcribePcm。
        const wavFile = path.join(APP_DIR, 'testdata', 'speech1.wav');
        if (!fs.existsSync(wavFile)) throw new Error('缺少 testdata/speech1.wav');
        const raw = fs.readFileSync(wavFile);
        const rate = raw.readUInt32LE(24);
        const data = raw.subarray(44);
        const n = Math.floor(data.length / 2);
        const f = new Float32Array(n);
        for (let i = 0; i < n; i += 1) f[i] = data.readInt16LE(i * 2) / 32768;
        const ratio = rate / 16000;
        const baseLen = Math.floor(n / ratio);
        const base = new Float32Array(baseLen);
        for (let i = 0; i < baseLen; i += 1) {
          const s = Math.floor(i * ratio); const e = Math.min(n, Math.floor((i + 1) * ratio));
          let sum = 0; for (let j = s; j < e; j += 1) sum += f[j];
          base[i] = sum / Math.max(1, e - s);
        }
        const slot = await loadEngine('qwen3');
        for (const sec of [10, 25, 35, 45, 60]) {
          const need = Math.round(sec * 16000);
          const pcm = new Float32Array(need);
          for (let i = 0; i < need; i += 1) pcm[i] = base[i % base.length];
          const t0 = Date.now();
          const out = transcribePcm(slot, pcm);
          log(`QA_ASR sec=${sec} ms=${Date.now() - t0} chunks=${out.chunks} len=${out.text.length} text=${out.text.slice(0, 80)}`);
        }
      } else {
        const original = loadConfig();
        const cpus = os.cpus();
        const device = {
          label: `${cpus[0]?.model || 'CPU'} / ${cpus.length} threads / ${Math.round(os.totalmem() / 1073741824)}GB`,
          cores: cpus.length,
        };
        const configs = [
          { label: 'A0-kokoro-v1_0-t2', patch: { ttsEngine: 'kokoro', zhVoice: 'theresa', kokoroModel: 'v1_0', ttsThreads: 2 } },
          { label: 'A0-kokoro-v1_0-t1', patch: { ttsEngine: 'kokoro', zhVoice: 'theresa', kokoroModel: 'v1_0', ttsThreads: 1 } },
          { label: 'A0-kokoro-v1_0-t4', patch: { ttsEngine: 'kokoro', zhVoice: 'theresa', kokoroModel: 'v1_0', ttsThreads: 4 } },
          { label: 'A2-piper-lessac-t2', patch: { ttsEngine: 'piper', ttsVoice: 'vits-piper-en_US-lessac-medium', zhVoice: 'theresa', ttsThreads: 2 } },
          ...(matchaDir() ? [{ label: 'B1-matcha-zh-en-t2', patch: { ttsEngine: 'matcha', zhVoice: 'theresa', ttsThreads: 2 } }] : []),
        ];
        try {
          await runPerf({
            qaDir: dir,
            device,
            configs,
            setConfig: async (patch) => {
              const cur = loadConfig();
              cur.settings = { ...cur.settings, ...patch };
              writeJsonAtomic(configPath(), cur);
            },
            resetWorkers: () => {
              for (const slot of ttsPool.values()) { try { slot.worker?.kill(); } catch { /* ignore */ } }
              ttsPool.clear();
            },
            say: (payload) => ttsSay(payload),
            log,
          });
        } finally {
          writeJsonAtomic(configPath(), original);
        }
      }
      app.exit(0);
      return;
    } catch (error) {
      log(`QA_FAIL ${sanitize(error?.message || error)}`);
      app.exit(1);
      return;
    }
  }
  // 诊断日志超过 2 MB 就清空，避免无限增长。
  try {
    const logFile = userPath('debug.log');
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 2 * 1024 * 1024) fs.writeFileSync(logFile, '');
  } catch {}
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media');
  });
  // 离线要求：关掉拼写检查，避免 Chromium 按需下载词典。
  session.defaultSession.setSpellCheckerEnabled(false);
  createWindow();
  // 后台预热本地识别模型：首次加载 parakeet/qwen3 约 4–7 秒，预热后首句识别只花 1 秒左右。
  setTimeout(() => {
    loadEngine(preferredEngine())
      .then((slot) => fs.appendFileSync(userPath('debug.log'), `${new Date().toISOString()} WARMUP ${slot.engine} ms=${slot.loadMs}\n`))
      .catch((error) => fs.appendFileSync(userPath('debug.log'), `${new Date().toISOString()} WARMUP_FAIL ${sanitize(error?.message || error)}\n`));
    // 预热朗读模型：英文侧 + 中文 Theresa 顺序预热（各跑一次极短合成，把声码器也热起来）。
    (async () => {
      const settings = loadConfig().settings;
      const kinds = [];
      const engine = preferredTts();
      if (engine === 'kokoro' || engine === 'piper' || engine === 'melotts' || engine === 'matcha') kinds.push(engine);
      if (currentZhVoice() !== 'kokoro' && zhVitsDir()) kinds.push('zhvits');
      for (const kind of kinds) {
        try {
          const t0 = Date.now();
          const res = await ttsRequest(kind, { action: 'warmup' }, 90000);
          logTtsSync(`TTS_WARMUP kind=${kind} ms=${Date.now() - t0} loadMs=${res.loadMs || 0} threads=${res.threads || 0}`);
        } catch (error) {
          logTtsSync(`TTS_WARMUP_FAIL kind=${kind} ${sanitize(error?.message || error)}`);
        }
      }
    })();
  }, 1200);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => app.quit());

app.on('will-quit', () => {
  for (const slot of ttsPool.values()) { try { slot.worker?.kill(); } catch { /* ignore */ } }
  try { gsv.child?.kill(); } catch { /* ignore */ }
});

ipcMain.handle('app:info', (event) => {
  trusted(event);
  return {
    version: app.getVersion(),
    engines: engineSummary(),
    engine: preferredEngine(),
    asrModelDir: findModel(preferredEngine()),
    encryption: safeStorage.isEncryptionAvailable(),
    userData: app.getPath('userData'),
  };
});

ipcMain.handle('config:get', (event) => {
  trusted(event);
  const config = loadConfig();
  const secrets = loadSecrets();
  return {
    ...config,
    settings: { sttEngine: 'auto', micDeviceId: '', keepRecordings: false, ...config.settings },
    hasKey: Object.fromEntries(config.profiles.map((p) => [p.id, Boolean(secrets[p.id])])),
    asrModelDir: config.settings.asrModelDir || findModel(preferredEngine()) || '',
    engines: engineSummary(),
  };
});

ipcMain.handle('config:save', (event, payload) => {
  trusted(event);
  const config = loadConfig();
  const profiles = Array.isArray(payload?.profiles) ? payload.profiles : config.profiles;
  const next = {
    ...config,
    activeProfileId: typeof payload?.activeProfileId === 'string' ? payload.activeProfileId : config.activeProfileId,
    profiles,
    settings: { ...config.settings, ...(payload?.settings || {}) },
  };
  if (!next.profiles.some((p) => p.id === next.activeProfileId)) {
    next.activeProfileId = next.profiles[0]?.id || '';
  }
  writeJsonAtomic(configPath(), next);

  const secrets = loadSecrets();
  let secretsChanged = false;
  // 档位被删除时同步清掉它的密钥，避免残留。
  const alive = new Set(profiles.map((p) => p.id));
  for (const id of Object.keys(secrets)) {
    if (!alive.has(id)) { delete secrets[id]; secretsChanged = true; }
  }
  if (payload?.keys && typeof payload.keys === 'object') {
    for (const [id, key] of Object.entries(payload.keys)) {
      if (typeof key === 'string' && key.trim()) { secrets[id] = key.trim(); secretsChanged = true; }
    }
  }
  if (secretsChanged) saveSecrets(secrets);
  return { ok: true, activeProfileId: next.activeProfileId };
});

ipcMain.handle('config:deleteProfile', (event, payload) => {
  trusted(event);
  const id = String(payload?.id || '');
  if (!id) return { ok: false, message: '缺少档位 id' };
  const config = loadConfig();
  const profiles = config.profiles.filter((p) => p.id !== id);
  const activeProfileId = config.activeProfileId === id ? (profiles[0]?.id || '') : config.activeProfileId;
  writeJsonAtomic(configPath(), { ...config, profiles, activeProfileId });
  const secrets = loadSecrets();
  if (secrets[id]) { delete secrets[id]; saveSecrets(secrets); }
  return { ok: true, activeProfileId, profiles };
});

ipcMain.handle('config:test', async (event, payload) => {
  trusted(event);
  const started = Date.now();
  try {
    const profile = payload?.profile;
    const key = payload?.key || loadSecrets()[profile?.id] || '';
    if (!profile) throw new Error('缺少档位信息');
    if (!key) throw new Error('请先填写 API Key');
    const { chatEndpoint } = await core('endpoint');
    const endpoint = chatEndpoint({ baseUrl: profile.baseUrl, endpointMode: profile.endpointMode });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: requestHeaders(profile, key),
        body: JSON.stringify({
          model: profile.model,
          messages: [
            { role: 'system', content: 'Reply with the single word: OK' },
            { role: 'user', content: 'ping' },
          ],
          max_tokens: 8,
          stream: false,
          ...extraParts(profile).body,
        }),
        signal: controller.signal,
      });
      const ms = Date.now() - started;
      if (!response.ok) {
        return { ok: false, status: response.status, ms, message: `HTTP ${response.status}（鉴权/权限或模型不存在）` };
      }
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        return { ok: false, status: response.status, ms, message: '返回为空：可能是推理模型只给了 reasoning 字段' };
      }
      return { ok: true, status: response.status, ms, sample: content.trim().slice(0, 40) };
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return { ok: false, ms: Date.now() - started, message: sanitize(error?.message || error) };
  }
});

/** 获取 Base URL 下的模型列表：GET <base>/models，兼容 OpenAI/中转常见返回格式。 */
ipcMain.handle('llm:models', async (event, payload) => {
  trusted(event);
  const started = Date.now();
  try {
    const profile = payload?.profile || {};
    const key = payload?.key || (profile.id ? loadSecrets()[profile.id] : '') || '';
    if (!profile.baseUrl) throw new Error('缺少 Base URL');
    if (!key) throw new Error('请先填写 API Key');
    const url = modelsEndpoint(profile);
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers: requestHeaders(profile, key),
      signal: AbortSignal.timeout(15000),
    });
    const ms = Date.now() - started;
    if (!response.ok) {
      return { ok: false, status: response.status, ms, message: `HTTP ${response.status}：该服务可能不提供 /models，直接手填模型名即可` };
    }
    const data = await response.json();
    const models = parseModelList(data);
    return { ok: true, status: response.status, ms, models, count: models.length };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, message: sanitize(error?.message || error) };
  }
});

/** 打开 config.json 用系统默认编辑器打开，方便高级用户直接写自定义配置。 */
ipcMain.handle('config:openFile', async (event) => {
  trusted(event);
  try {
    if (!fs.existsSync(configPath())) writeJsonAtomic(configPath(), loadConfig());
    const error = await shell.openPath(configPath());
    return error ? { ok: false, path: configPath(), message: error } : { ok: true, path: configPath() };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error) };
  }
});

ipcMain.handle('config:path', (event) => {
  trusted(event);
  return { ok: true, path: configPath() };
});

ipcMain.handle('llm:stream', async (event, payload) => {
  trusted(event);
  if (activeRequest) throw new Error('已有请求在进行中');
  const controller = new AbortController();
  activeRequest = controller;
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const { profile, key } = profileById(payload?.profileId);
    const requestId = payload?.requestId || crypto.randomUUID();
    const result = await streamChat({
      profile,
      key,
      messages: payload.messages,
      maxTokens: payload.maxTokens,
      signal: controller.signal,
      onDelta: (text) => {
        if (!event.sender.isDestroyed()) event.sender.send('llm:delta', { requestId, text });
      },
    });
    return { ok: true, ...result };
  } catch (error) {
    const aborted = controller.signal.aborted;
    const raw = sanitize(error?.message || error);
    const friendly = /no spoken content|没有返回可朗读/i.test(raw)
      ? '模型这次只输出了思考过程、没有正文，请说一次"再说一遍"或直接打字重发'
      : raw;
    throw new Error(aborted ? '请求已取消或超时' : friendly);
  } finally {
    clearTimeout(timer);
    activeRequest = null;
  }
});

ipcMain.handle('llm:cancel', (event) => {
  trusted(event);
  activeRequest?.abort();
  return { ok: true };
});

ipcMain.handle('llm:json', async (event, payload) => {
  trusted(event);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const { profile, key } = profileById(payload?.profileId);
    const text = await chatOnce({ profile, key, messages: payload.messages, signal: controller.signal });
    return { ok: true, text };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error) };
  } finally {
    clearTimeout(timer);
  }
});

/**
 * 教学回合：一次请求拿到完整 TutorTurn JSON（非流式基线）。
 * 先试 response_format=json_object，提供商不支持时去掉该字段重试。
 */
async function turnCall(payload) {
  const { profile, key } = profileById(payload?.profileId);
  const { chatEndpoint } = await core('endpoint');
  const endpoint = chatEndpoint({ baseUrl: profile.baseUrl, endpointMode: profile.endpointMode });
  const budget = Math.max(600, Math.min(4000, Number(payload?.budget) || 1600));
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const started = Date.now();

  const call = async (useJsonMode) => {
    const body = {
      model: profile.model,
      messages,
      stream: false,
      temperature: 0.6,
      max_tokens: budget,
      ...extraParts(profile).body,
    };
    if (useJsonMode) body.response_format = { type: 'json_object' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: requestHeaders(profile, key),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const data = await response.json();
      const choice = data?.choices?.[0];
      const content = typeof choice?.message?.content === 'string' ? choice.message.content : '';
      return { content, finishReason: String(choice?.finish_reason || '') };
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let result;
    try {
      result = await call(true);
    } catch (error) {
      if (![400, 404, 422].includes(Number(error?.status))) throw error;
      result = await call(false);
    }
    if (!result.content.trim()) {
      return { ok: false, message: '模型没有返回正文（可能只给了 reasoning），请重试', ms: Date.now() - started };
    }
    return {
      ok: true,
      content: result.content,
      finishReason: result.finishReason,
      ms: Date.now() - started,
    };
  } catch (error) {
    const raw = sanitize(error?.message || error);
    const friendly = /no spoken content/.test(raw) ? '模型返回空正文，请重试' : raw;
    return { ok: false, message: friendly, ms: Date.now() - started };
  }
}

ipcMain.handle('llm:turn', (event, payload) => {
  trusted(event);
  return turnCall(payload);
});

/** ---------------- 音素级发音评估（研究/校准门控） ---------------- */
const PHONEME_DIR_NAME = 'phoneme-w2v2-espeak';
function phonemeDir() {
  const dir = userPath('models', PHONEME_DIR_NAME);
  const model = path.join(dir, 'model_q4.onnx');
  if (!fs.existsSync(model) || !fs.existsSync(path.join(dir, 'manifest.json'))) return '';
  if (!fs.existsSync(path.join(APP_DIR, 'pronunciation', 'lexicon.json'))) return '';
  return dir;
}

function phonemeWorkerPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'phoneme-worker.cjs')
    : path.join(__dirname, 'phoneme-worker.cjs');
}

let phonemeSlot = null;

function ensurePhonemeWorker() {
  const dir = phonemeDir();
  if (!dir) throw new Error('未安装音素模型');
  const threads = Math.max(1, Math.min(4, Number(loadConfig().settings.ttsThreads) || 2));
  if (phonemeSlot && phonemeSlot.worker && !phonemeSlot.worker.killed && phonemeSlot.dir === dir) return phonemeSlot;
  if (phonemeSlot && phonemeSlot.worker && !phonemeSlot.worker.killed) { try { phonemeSlot.worker.kill(); } catch {} }
  const node = nodeBinary();
  if (!node) throw new Error('未找到 node.exe，无法启动音素评估进程');
  const child = spawn(node, [phonemeWorkerPath(), path.join(dir, 'model_q4.onnx'), path.join(dir, 'manifest.json'), String(threads)], {
    cwd: app.isPackaged ? process.resourcesPath : APP_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const slot = { worker: child, dir, seq: 0, waiters: new Map(), ready: false, modelSha256: '' };
  phonemeSlot = slot;
  const failAll = (reason) => {
    for (const [, waiter] of slot.waiters) { clearTimeout(waiter.timer); waiter.reject(new Error(reason)); }
    slot.waiters.clear();
    slot.worker = null;
    slot.ready = false;
  };
  const handle = (line) => {
    const text = line.trim();
    if (!text) return;
    let payload;
    try { payload = JSON.parse(text); } catch { return; }
    if (payload.id === undefined) {
      if (payload.ready) { slot.ready = true; slot.modelSha256 = payload.modelSha256 || ''; }
      return;
    }
    const waiter = slot.waiters.get(payload.id);
    if (!waiter) return;
    slot.waiters.delete(payload.id);
    clearTimeout(waiter.timer);
    if (payload.error) waiter.reject(new Error(payload.error));
    else waiter.resolve(payload);
  };
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) handle(line);
  });
  child.stderr.on('data', (chunk) => logTtsSync(`PHONEME_WORKER ${String(chunk).trim().slice(0, 300)}`));
  child.on('exit', (code) => failAll(`音素进程退出（code ${code}）`));
  child.on('error', (error) => failAll(`音素进程启动失败：${error.message}`));
  return slot;
}

function phonemeRequest(payload, timeoutMs = 120000) {
  const slot = ensurePhonemeWorker();
  const id = (slot.seq += 1);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      slot.waiters.delete(id);
      reject(new Error('音素评估超时'));
    }, timeoutMs);
    slot.waiters.set(id, { resolve, reject, timer });
    slot.worker.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
  });
}

function loadLexicon() {
  return readJson(path.join(APP_DIR, 'pronunciation', 'lexicon.json'), { modelSha256: '', words: {} });
}

function loadPhonemeCalibration() {
  return readJson(userPath('phoneme-calibration.json'), null);
}

function phonemeStatusInfo() {
  const dir = phonemeDir();
  const manifest = dir ? readJson(path.join(dir, 'manifest.json'), null) : null;
  const calibration = loadPhonemeCalibration();
  return {
    available: Boolean(dir && nodeBinary()),
    dir,
    modelSha256: manifest?.modelSha256 || '',
    calibration: calibration ? { approved: Boolean(calibration.approved), version: calibration.version || '', modelHash: calibration.modelHash || '' } : null,
    message: dir ? '' : '发音评估模型未安装，当前只提供参考音素与示范朗读。',
  };
}

ipcMain.handle('phoneme:status', (event) => {
  trusted(event);
  return phonemeStatusInfo();
});

ipcMain.handle('phoneme:warmup', async (event) => {
  trusted(event);
  const started = Date.now();
  try {
    if (!phonemeDir()) throw new Error('未安装音素模型');
    const res = await phonemeRequest({ action: 'warmup' }, 180000);
    return { ok: true, ms: Date.now() - started, loadMs: res.loadMs, modelSha256: res.modelSha256 };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, message: sanitize(error?.message || error) };
  }
});

async function phonemeAssessInternal(payload) {
  const started = Date.now();
  const turnId = String(payload?.turnId || `t_${Date.now()}`);
  try {
    const samples = payload?.samples;
    if (!samples || typeof samples.length !== 'number' || samples.length < 8000) {
      return { status: 'unavailable', reason: '录音太短（需要 0.5–10 秒）', turnId, evidence: [] };
    }
    // 先夹到 [-1,1]：真实录音经 opus 解码后峰值常为 1.002–1.013，直接进 pcmQuality 会误报 bad PCM。
    const coreMod = await core('pronunciation');
    const pcm = coreMod.clampPcm(Float32Array.from(samples));
    if (pcm.length > 160000) return { status: 'unavailable', reason: '录音超过 10 秒，跟读评估只支持 0.5–10 秒', turnId, evidence: [] };
    const quality = coreMod.pcmQuality(pcm, 16000);
    const dir = phonemeDir();
    if (!dir) return { status: 'model_missing', reason: phonemeStatusInfo().message, turnId, evidence: [], quality };
    const manifest = readJson(path.join(dir, 'manifest.json'), null);
    if (!manifest) return { status: 'model_missing', reason: '缺少 manifest.json', turnId, evidence: [], quality };
    const lexicon = loadLexicon();
    const ref = coreMod.buildReference(String(payload?.referenceText || ''), lexicon);
    if (!ref.contentsConfirmed) {
      const reason = ref.missing.length ? `跟读词典暂未覆盖：${ref.missing.slice(0, 4).join(', ')}` : '没有可评估的参考文本';
      return { status: 'unavailable', reason, turnId, evidence: [], quality };
    }
    // 内容确认（指南 docs/03 §3）：把「语种/内容检查」与「声学诊断」分开。
    // exact → confirmed（可进入声学诊断）；lenient/translit → candidate（只给候选资格，不算确认）；mismatch → retry。
    // 规则在 src/core/pronunciation.ts 的 checkContent / contentVerdict 里，有单测。
    const asrWordList = String(payload?.asrText || '').toLowerCase().match(/[a-z']+/g) || [];
    const refWords = [...new Set(ref.phones.map((p) => p.word))];
    const content = coreMod.contentVerdict(String(payload?.asrText || ''), refWords);
    logTtsSync(`PHONEME_CONTENT mode=${content.mode} state=${content.state} ref=${refWords.join('/')} asr=${asrWordList.slice(0, 8).join(' ')}`);
    if (content.state === 'retry') {
      return { status: 'retry', reason: '没有听到目标词，请按示范再读一遍', turnId, evidence: [], quality, content: content.mode, reference: { text: ref.referenceText } };
    }
    const contentConfirmed = content.state === 'confirmed';
    // 模型输入归一化：按 manifest.normalization（当前 wav2vec2 CTC 为 zscore）；可用 TUTOR_PHONEME_NORM=none|zscore 做对照。
    const normMode = String(process.env.TUTOR_PHONEME_NORM || manifest.normalization || 'none');
    let inferPcm = pcm;
    if (normMode === 'zscore') {
      try { inferPcm = coreMod.zscorePcm(pcm); } catch (error) { return { status: 'unavailable', reason: 'constant audio', turnId, evidence: [], quality }; }
    }
    const b64 = Buffer.from(inferPcm.buffer, inferPcm.byteOffset, inferPcm.byteLength).toString('base64');
    const res = await phonemeRequest({ action: 'infer', pcm: b64 });
    const logitsBuf = Buffer.from(res.logits, 'base64');
    const flat = new Float32Array(logitsBuf.buffer.slice(logitsBuf.byteOffset, logitsBuf.byteOffset + logitsBuf.length));
    const [, T, V] = res.dims;
    const rows = [];
    for (let t = 0; t < T; t += 1) rows.push(flat.subarray(t * V, (t + 1) * V));
    const audioHash = crypto.createHash('sha256').update(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)).digest('hex');
    const calibration = loadPhonemeCalibration();
    const result = coreMod.assessPronunciation({
      logits: rows,
      reference: ref.phones,
      manifest,
      quality,
      // 候选（未确认）一律不给校准：即使以后有校准文件，也不会对未确认内容产出证据。
      calibration: contentConfirmed ? calibration : null,
      audioHash,
      turnId,
      contentsConfirmed: true,
    });
    if (!contentConfirmed && result.status === 'research_only') {
      result.status = 'candidate';
      result.reason = `识别文本与目标词不完全一致（${content.mode}，识别为「${String(payload?.asrText || '').slice(0, 30)}」）；请按示范再读一遍`;
    }
    // 序列级对比（docs/03 §12）：同一份 logits 上只替换一个 token，比较 CTC 总对数概率；
    // 与旧的帧级 pathMargin 配对记录，只作诊断/校准草稿，不进入用户可见结论。
    let contrast;
    if (result.features) {
      try {
        const logp = coreMod.logSoftmax(rows);
        const ids = ref.phones.map((p) => p.id);
        const notes = [];
        for (const ph of result.features.phones.slice(0, 8)) {
          const alt = ph.alternative;
          if (!(alt >= 0) || alt === ph.expected) continue;
          const c = coreMod.ctcContrast(logp, ids, ph.index, alt, manifest.blank);
          notes.push({
            index: ph.index,
            expected: manifest.tokens[ph.expected],
            alt: manifest.tokens[alt],
            frames: ph.frames,
            totalFrames: T,
            pathMargin: Number(ph.margin.toFixed(3)),
            seqMargin: Number(c.margin.toFixed(3)),
            // docs/03 §5：按同一段音频的总帧数归一化 M/T，便于跨录音比较（仍只是诊断量，不是概率）。
            seqMarginPerFrame: Number((c.margin / Math.max(1, T)).toFixed(4)),
          });
        }
        contrast = notes;
        logTtsSync(`PHONEME_CONTRAST ${notes.slice(0, 4).map((n) => `${n.expected}/${n.alt}:path=${n.pathMargin},seq=${n.seqMargin},seqPerFrame=${n.seqMarginPerFrame}`).join(' | ')}`);
      } catch (error) {
        logTtsSync(`PHONEME_CONTRAST_FAIL ${sanitize(error?.message || error)}`);
      }
    }
    const ms = Date.now() - started;
    logTtsSync(`PHONEME_ASSESS status=${result.status} reason=${result.reason || ''} content=${content.mode} words=${refWords.join('/')} dur=${quality.seconds.toFixed(1)}s inferMs=${res.inferMs} ms=${ms}`);
    return {
      ...result,
      quality,
      content: content.mode,
      inferMs: res.inferMs,
      loadMs: res.loadMs,
      modelSha256: manifest.modelSha256,
      calibration: calibration ? { approved: Boolean(calibration.approved), version: calibration.version || '' } : null,
      reference: { text: ref.referenceText, words: refWords, phones: ref.phones.map((p) => ({ word: p.word, token: manifest.tokens[p.id] })) },
      diagnostics: result.features ? { phoneEditRate: result.features.phoneEditRate, meanPathLogp: result.features.meanPathLogp, ...(contrast ? { contrast } : {}) } : undefined,
    };
  } catch (error) {
    return { status: 'unavailable', reason: sanitize(error?.message || error), turnId, evidence: [], ms: Date.now() - started };
  }
}

ipcMain.handle('phoneme:assess', (event, payload) => {
  trusted(event);
  return phonemeAssessInternal(payload);
});

ipcMain.handle('asr:status', (event) => {
  trusted(event);
  const engine = preferredEngine();
  return {
    ready: Boolean(engine),
    engine,
    dir: engine ? findModel(engine) : '',
    loaded: engine ? Boolean(engines[engine].rec) : false,
    engines: engineSummary(),
  };
});

ipcMain.handle('asr:warmup', async (event, payload) => {
  trusted(event);
  const started = Date.now();
  try {
    const slot = await loadEngine(payload?.engine);
    return { ok: true, engine: slot.engine, dir: slot.dir, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error), ms: Date.now() - started };
  }
});

/** 把长录音切成 <= maxSec 秒的片段，在切点前 2.5 秒里挑能量最低的 50ms 帧，避免把词切断。 */
function splitPcmForAsr(samples, sampleRate = 16000, maxSec = 20) {
  const maxLen = Math.max(sampleRate * 5, Math.floor(maxSec * sampleRate));
  if (samples.length <= maxLen) return [samples];
  const chunks = [];
  let pos = 0;
  while (pos < samples.length) {
    let end = Math.min(samples.length, pos + maxLen);
    if (end < samples.length) {
      const frame = Math.floor(0.05 * sampleRate);
      const searchStart = Math.max(pos + Math.floor(maxLen * 0.55), end - Math.floor(2.5 * sampleRate));
      let best = end;
      let bestEnergy = Infinity;
      for (let s = searchStart; s + frame <= end; s += frame) {
        let sum = 0;
        for (let i = s; i < s + frame; i += 1) sum += samples[i] * samples[i];
        const energy = sum / frame;
        if (energy < bestEnergy) { bestEnergy = energy; best = s + Math.floor(frame / 2); }
      }
      end = best;
    }
    if (end <= pos) end = Math.min(samples.length, pos + maxLen);
    chunks.push(samples.subarray(pos, end));
    pos = end;
  }
  return chunks;
}

/** 录音统计：时长、有声占比、长停顿（>=1s）、按英文词数的语速。只作为发音线索，不是评分。 */
function audioStats(pcm, text) {
  const sr = 16000;
  const durationSec = pcm.length / sr;
  const frame = Math.floor(0.02 * sr);
  let voiced = 0;
  let frames = 0;
  let longPauses = 0;
  let pauseRun = 0;
  for (let i = 0; i + frame <= pcm.length; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j += 1) sum += pcm[j] * pcm[j];
    const rms = Math.sqrt(sum / frame);
    frames += 1;
    if (rms > 0.01) { voiced += 1; pauseRun = 0; }
    else {
      pauseRun += 0.02;
      if (pauseRun >= 1) { longPauses += 1; pauseRun = 0; }
    }
  }
  const words = (String(text || '').match(/[A-Za-z']+/g) || []).length;
  return {
    durationSec: +durationSec.toFixed(1),
    voicedRatio: frames ? +(voiced / frames).toFixed(2) : 0,
    longPauses,
    wordsPerMinute: words ? Math.round(words / Math.max(0.05, durationSec / 60)) : 0,
  };
}

/** 词级对齐：找出两个识别引擎听到的不一致片段（可能提示发音问题，也可能只是模型误差）。 */
function wordDiff(primaryText, altText) {
  const A = (String(primaryText || '').toLowerCase().match(/[a-z']+/g) || []);
  const B = (String(altText || '').toLowerCase().match(/[a-z']+/g) || []);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length && out.length < 8) {
    if (A[i] === B[j]) { i += 1; j += 1; continue; }
    let found = false;
    for (let k = 1; k <= 3 && !found; k += 1) {
      for (let l = 1; l <= 3 && !found; l += 1) {
        if (A[i + k] === B[j + l]) {
          out.push({ primary: A.slice(i, i + k).join(' '), alternative: B.slice(j, j + l).join(' ') });
          i += k; j += l; found = true;
        }
      }
    }
    if (!found) { out.push({ primary: A[i], alternative: B[j] }); i += 1; j += 1; }
  }
  return out;
}

/** 第二个识别引擎（parakeet）的英文对照：qwen3 主识别与它不一致的词，可能是发音线索。 */
async function altAsrNote(primaryEngine, pcm, primaryText) {
  if (primaryEngine !== 'qwen3') return null;
  const latin = (String(primaryText || '').match(/[A-Za-z]/g) || []).length;
  const han = (String(primaryText || '').match(/\p{Script=Han}/gu) || []).length;
  if (latin < 2 || latin < han) return null;
  if (!findModel('parakeet')) return null;
  try {
    const slot = await loadEngine('parakeet');
    const out = transcribePcm(slot, pcm);
    if (!out.text) return null;
    const diffs = wordDiff(primaryText, out.text);
    return { altEngine: 'parakeet', altText: out.text, diffs };
  } catch {
    return null;
  }
}

/** 单段识别；长录音自动分块逐段识别再拼接（qwen3-ASR 有 max_total_len=512 的音频 token 上限，约 35 秒以上会截断/乱码）。 */
function transcribePcm(slot, pcm, languageHint = '') {
  const chunks = splitPcmForAsr(pcm, 16000, 20);
  const texts = [];
  for (const chunk of chunks) {
    const stream = slot.rec.createStream();
    if (languageHint && typeof stream.setOption === 'function') stream.setOption('language', languageHint);
    stream.acceptWaveform({ sampleRate: 16000, samples: Float32Array.from(chunk) });
    slot.rec.decode(stream);
    const text = String(slot.rec.getResult(stream)?.text || '').trim();
    if (text) texts.push(text);
  }
  return { text: texts.join(' ').replace(/\s+/g, ' ').trim(), chunks: chunks.length };
}

/** Whisper-tiny 语音语言识别（可选模型 models\\whisper-tiny-lid）：用于纠正 qwen3 把英文识别成中文的问题。 */
let lidSlot = null;
let lidLoadMs = 0;

function lidDir() {
  const dir = userPath('models', 'whisper-tiny-lid');
  return fs.existsSync(path.join(dir, 'tiny-encoder.int8.onnx')) && fs.existsSync(path.join(dir, 'tiny-decoder.int8.onnx')) ? dir : '';
}

async function ensureLid() {
  if (lidSlot) return lidSlot;
  const dir = lidDir();
  if (!dir) return null;
  const mod = await import('sherpa-onnx-node2').then((m) => (m.SpokenLanguageIdentification ? m : m.default));
  if (!mod.SpokenLanguageIdentification) return null;
  const started = Date.now();
  lidSlot = new mod.SpokenLanguageIdentification({
    whisper: { encoder: path.join(dir, 'tiny-encoder.int8.onnx'), decoder: path.join(dir, 'tiny-decoder.int8.onnx') },
    numThreads: 2,
    debug: 0,
    provider: 'cpu',
  });
  lidLoadMs = Date.now() - started;
  logTtsSync(`LID_LOAD ms=${lidLoadMs}`);
  return lidSlot;
}

async function detectLanguage(pcm) {
  try {
    const lid = await ensureLid();
    if (!lid) return '';
    const slice = pcm.length > 16000 * 22 ? pcm.subarray(0, 16000 * 22) : pcm;
    const stream = lid.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples: Float32Array.from(slice) });
    return String(lid.compute(stream) || '');
  } catch (error) {
    logTtsSync(`LID_FAIL ${sanitize(error?.message || error)}`);
    return '';
  }
}

/** base64 WAV → 16k 单声道 Float32 PCM（简单平均重采样，只用于 QA/合成音频）。 */
function wavBase64To16kPcm(b64) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  if (buf.length < 44) throw new Error('bad wav');
  let fmt = null;
  let data = null;
  for (let p = 12; p + 8 <= buf.length;) {
    const id = buf.toString('ascii', p, p + 4);
    const n = buf.readUInt32LE(p + 4);
    p += 8;
    if (id === 'fmt ') fmt = buf.subarray(p, p + n);
    if (id === 'data') data = buf.subarray(p, p + n);
    p += n + (n % 2);
  }
  if (!fmt || !data) throw new Error('bad wav');
  const rate = fmt.readUInt32LE(4);
  const ch = Math.max(1, fmt.readUInt16LE(2));
  const n = Math.floor(data.length / 2 / ch);
  const f = new Float32Array(n);
  for (let i = 0; i < n; i += 1) f[i] = data.readInt16LE(i * 2 * ch) / 32768;
  if (Math.round(rate) === 16000) return f;
  const ratio = rate / 16000;
  const outLen = Math.floor(n / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const s = Math.floor(i * ratio); const e = Math.min(n, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = s; j < e; j += 1) sum += f[j];
    out[i] = sum / Math.max(1, e - s);
  }
  return out;
}

/** 若自动识别文本含汉字但 LID 判为非中文，用 language="English" 重跑；只有 LID=en 才自动采用，其它语种只给候选。 */
async function relanguageIfNeeded(slot, pcm, autoText) {
  try {
    const coreLang = await core('asrlang');
    if (coreLang.hanCount(autoText) === 0) return { text: autoText, relanged: false, lid: '', candidate: '', needsConfirm: false };
    const lidLang = await detectLanguage(pcm);
    logTtsSync(`ASR_LID lang=${lidLang || 'none'} han=${coreLang.hanCount(autoText)} dur=${(pcm.length / 16000).toFixed(1)}s`);
    if (!lidLang || lidLang === 'zh') return { text: autoText, relanged: false, lid: lidLang, candidate: '', needsConfirm: false };
    const forced = transcribePcm(slot, pcm, 'English');
    const picked = coreLang.chooseRelanged(autoText, lidLang, forced.text);
    logTtsSync(`ASR_RELANG lid=${lidLang} relanged=${picked.relanged} needsConfirm=${picked.needsConfirm} before="${String(autoText).slice(0, 60)} forced="${String(forced.text).slice(0, 60)}"`);
    return { text: picked.text, relanged: picked.relanged, lid: lidLang, candidate: String(picked.candidate || ''), needsConfirm: Boolean(picked.needsConfirm), original: autoText };
  } catch (error) {
    logTtsSync(`ASR_RELANG_FAIL ${sanitize(error?.message || error)}`);
    return { text: autoText, relanged: false, lid: '', candidate: '', needsConfirm: false };
  }
}

async function asrTranscribe(payload) {
  const started = Date.now();
  try {
    const samples = payload?.samples;
    if (!samples || typeof samples.length !== 'number' || samples.length === 0) {
      throw new Error('录音数据为空');
    }
    const slot = await loadEngine(payload?.engine);
    const pcm = Float32Array.from(samples);
    const out = transcribePcm(slot, pcm);
    let text = out.text;
    // 识别耗时：decodeMs 只算首轮解码；ms 是包含 LID 判定/强制英文重跑的总耗时（从调用到返回）。
    const decodeMs = Date.now() - started;
    logTtsSync(`ASR_DECODE engine=${slot.engine} dur=${(pcm.length / 16000).toFixed(1)}s chunks=${out.chunks} ms=${decodeMs} len=${text.length}`);
    if (!text) {
      return { ok: false, empty: true, engine: slot.engine, ms: decodeMs, decodeMs, chunks: out.chunks, message: '没有识别到语音：请靠近麦克风、说完整句子后重试' };
    }
    // 语言纠偏：qwen3 自动模式偶尔把英文语音转成中文；用 LID 判语音语言，若判为非中文则强制 English 重跑。
    // 只有 LID=en 才自动采用；其它非中文语种只给候选（needsConfirm=true，界面让用户确认）。
    const relang = await relanguageIfNeeded(slot, pcm, text);
    text = relang.text;
    const relanged = relang.relanged;
    const totalMs = Date.now() - started;
    logTtsSync(`ASR_TOTAL engine=${slot.engine} decodeMs=${decodeMs} totalMs=${totalMs} lid=${relang.lid || ''} relanged=${relanged} needsConfirm=${Boolean(relang.needsConfirm)}`);
    const stats = audioStats(pcm, text);
    // 普通聊天默认只用单 ASR（qwen3）；第二识别引擎改为显式诊断开关，避免每轮 CPU 竞争。
    const alt = loadConfig().settings.diagnosticSecondAsr === true ? await altAsrNote(slot.engine, pcm, text) : null;
    const acoustic = { engine: slot.engine, ...stats, ...(alt || {}) };
    logTtsSync(`ASR_ACOUSTIC engine=${acoustic.engine} dur=${stats.durationSec}s wpm=${stats.wordsPerMinute} voiced=${stats.voicedRatio} pauses=${stats.longPauses}${alt ? ` altDiffs=${(alt.diffs || []).length}` : ''}`);
    return {
      ok: true, text, engine: slot.engine, ms: totalMs, decodeMs, chunks: out.chunks, relanged, acoustic, modelDir: slot.dir,
      candidate: relang.candidate || '', needsConfirm: Boolean(relang.needsConfirm), originalText: relang.relanged ? String(relang.original || '') : '',
    };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error), ms: Date.now() - started };
  }
}

ipcMain.handle('asr:transcribe', (event, payload) => {
  trusted(event);
  return asrTranscribe(payload);
});

/** 只在本机执行 nvidia-smi，判断「需要 GPU 的引擎」能不能启用。 */
function gpuInfo() {
  try {
    const raw = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader'], {
      timeout: 4000,
      windowsHide: true,
      encoding: 'utf8',
    });
    const line = String(raw).split(/\r?\n/).find((l) => l.trim());
    if (!line) return { cuda: false, reason: 'nvidia-smi 没有返回设备' };
    const [name, memory, driver] = line.split(',').map((s) => s.trim());
    return { cuda: true, name, memory, driver };
  } catch (error) {
    const code = error && error.code;
    return {
      cuda: false,
      reason: code === 'ENOENT' ? '未检测到 NVIDIA 显卡驱动（nvidia-smi 不存在）' : sanitize(error?.message || error),
    };
  }
}

/**
 * 内置神经语音引擎：直接托管 GPT-SoVITS 的 api_v2.py 子进程。
 * 需要 NVIDIA GPU 才实用，因此默认不启用；用户显式点「启动」才跑。
 */
const gsv = { child: null, port: 0, ready: false, log: [] };

function gsvPaths() {
  const s = loadConfig().settings;
  return {
    home: String(s.gsvHome || '').trim(),
    python: String(s.gsvPython || '').trim(),
    port: Number(s.gsvPort) || 9880,
  };
}

function gsvStatus() {
  const { home, python, port } = gsvPaths();
  const apiV2 = home ? path.join(home, 'api_v2.py') : '';
  return {
    gpu: gpuInfo(),
    home,
    python,
    port,
    apiV2,
    homeExists: Boolean(home) && fs.existsSync(home),
    pythonExists: Boolean(python) && fs.existsSync(python),
    apiV2Exists: Boolean(apiV2) && fs.existsSync(apiV2),
    running: Boolean(gsv.child && !gsv.child.killed),
    ready: gsv.ready,
    url: `http://127.0.0.1:${port}`,
    recentLog: gsv.log.slice(-5),
  };
}

async function waitForGsv(url, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return true;
    } catch {
      /* 服务还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return false;
}

ipcMain.handle('gsv:status', (event) => {
  trusted(event);
  return gsvStatus();
});

ipcMain.handle('gsv:start', async (event) => {
  trusted(event);
  const st = gsvStatus();
  if (!st.homeExists) return { ok: false, message: '请先指定 GPT-SoVITS 目录（含 api_v2.py 和 GPT_SoVITS/）' };
  if (!st.apiV2Exists) return { ok: false, message: '这个目录下没有 api_v2.py，请选 GPT-SoVITS 根目录' };
  if (!st.pythonExists) return { ok: false, message: '请指定用于运行 GPT-SoVITS 的 python.exe（通常是那个环境的 python.exe）' };
  if (st.running) return { ok: true, already: true, url: st.url };
  const logFile = userPath('debug.log');
  const child = spawn(
    st.python,
    ['api_v2.py', '-a', '127.0.0.1', '-p', String(st.port), '-c', 'GPT_SoVITS/configs/tts_infer.yaml'],
    { cwd: st.home, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  gsv.child = child;
  gsv.port = st.port;
  gsv.ready = false;
  const onLine = (chunk) => {
    const text = String(chunk).trim();
    if (!text) return;
    gsv.log.push(text.slice(0, 200));
    if (gsv.log.length > 40) gsv.log.shift();
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} GSV ${text.slice(0, 300)}\n`); } catch {}
  };
  child.stdout.on('data', onLine);
  child.stderr.on('data', onLine);
  child.on('exit', (code) => {
    gsv.ready = false;
    gsv.child = null;
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} GSV_EXIT code=${code}\n`); } catch {}
  });
  const ready = await waitForGsv(st.url);
  gsv.ready = ready;
  if (!ready) return { ok: false, message: '服务 90 秒内没有就绪，请看 debug.log 里的 GSV 日志' };
  return { ok: true, url: st.url, gpu: st.gpu };
});

ipcMain.handle('gsv:stop', (event) => {
  trusted(event);
  if (gsv.child) {
    try { gsv.child.kill(); } catch { /* 忽略 */ }
    gsv.child = null;
  }
  gsv.ready = false;
  return { ok: true };
});

ipcMain.handle('tts:status', (event) => {
  trusted(event);
  const voice = resolveVoice();
  return {
    engine: preferredTts(),
    dir: voice ? voice.dir : '',
    voice: voice ? voice.voice : '',
    ready: Boolean(voice && nodeBinary()),
    kokoro: { dir: kokoroDir(), ready: Boolean(kokoroDir() && nodeBinary()), versions: kokoroVersions(), model: String(loadConfig().settings.kokoroModel || 'v1_0') },
    melotts: { dir: meloDir(), ready: Boolean(meloDir() && nodeBinary()) },
    matcha: { dir: matchaDir(), ready: Boolean(matchaDir() && nodeBinary()) },
    zhVoices: zhVoiceOptions(),
    loaded: [...ttsPool.values()].some((s) => s.ready),
  };
});

ipcMain.handle('tts:voices', (event) => {
  trusted(event);
  const current = resolveVoice();
  return {
    ok: true,
    current: current ? current.id : '',
    voices: ttsVoices().map((v) => ({ id: v.id, voice: v.voice, label: v.label })),
  };
});

/** 性能页数据：本机 CPU / 内存 / 常驻 worker / 最近朗读指标 / 缓存。 */
ipcMain.handle('perf:info', (event) => {
  trusted(event);
  const settings = loadConfig().settings;
  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const fresh = ttsMetrics.filter((m) => !m.cached && m.rtf > 0);
  const rtfs = fresh.map((m) => m.rtf);
  const workers = [...ttsPool.entries()].map(([kind, slot]) => ({
    kind,
    pid: slot.pid || null,
    alive: Boolean(slot.worker && !slot.worker.killed),
    model: path.basename(slot.dir || ''),
    threads: slot.threads,
  }));
  return {
    cpu: cpus[0]?.model || '未知 CPU',
    cores: cpus.length,
    totalMemMb: Math.round(totalMem / 1024 / 1024),
    freeMemMb: Math.round(freeMem / 1024 / 1024),
    settings: {
      ttsThreads: settings.ttsThreads,
      perfMode: settings.perfMode,
      prebufferSec: settings.prebufferSec,
      ttsCacheMb: settings.ttsCacheMb,
      ttsEngine: preferredTts(),
      zhVoice: settings.zhVoice,
    },
    workers,
    cache: { ...ttsCacheStats, size: ttsCache.size },
    metrics: {
      count: fresh.length,
      rtfP50: percentileOf(rtfs, 0.5),
      rtfP90: percentileOf(rtfs, 0.9),
      p90Ms: percentileOf(fresh.map((m) => m.totalMs), 0.9),
      recent: fresh.slice(-12),
    },
    recommendation: rtfs.length >= 10 && (percentileOf(rtfs, 0.9) > 0.85)
      ? 'offer-low-power'
      : 'keep',
  };
});

ipcMain.handle('perf:clearCache', (event) => {
  trusted(event);
  ttsCache.clear();
  return { ok: true };
});

/** 手动预热门：设置里点「预热朗读模型」，把英文与中文模型都热起来。 */
ipcMain.handle('tts:warmup', async (event) => {
  trusted(event);
  const settings = loadConfig().settings;
  const engine = preferredTts();
  const kinds = new Set();
  kinds.add(engine === 'auto' ? (kokoroDir() ? 'kokoro' : 'piper') : engine === 'kokoro' || engine === 'piper' ? engine : 'piper');
  if (currentZhVoice() !== 'kokoro' && zhVitsDir()) kinds.add('zhvits');
  kinds.delete('system');
  kinds.delete('http');
  const out = [];
  for (const kind of kinds) {
    try {
      const t0 = Date.now();
      const res = await ttsRequest(kind, { action: 'warmup' }, 90000);
      out.push({ kind, ok: true, ms: Date.now() - t0, loadMs: res.loadMs || 0, threads: res.threads || 0 });
    } catch (error) {
      out.push({ kind, ok: false, message: sanitize(error?.message || error) });
    }
  }
  return { ok: out.every((x) => x.ok), results: out };
});

/** 模型清单与导入（全程离线：只读本地目录，不下载）。 */
const MODEL_SPECS = {
  qwen3: {
    kind: 'asr',
    target: 'qwen3-asr-0.6b-int8',
    label: 'qwen3 识别模型（中英混说）',
    files: ['conv_frontend.onnx', 'encoder.int8.onnx', 'decoder.int8.onnx', 'tokenizer/vocab.json', 'tokenizer/merges.txt'],
  },
  parakeet: {
    kind: 'asr',
    target: 'parakeet-tdt-0.6b-v3',
    label: 'parakeet 识别模型（纯英语）',
    files: ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'],
  },
};

function dirSizeMb(dir) {
  try {
    let total = 0;
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else total += fs.statSync(full).size;
      }
    };
    walk(dir);
    return Math.round(total / 1048576);
  } catch {
    return 0;
  }
}

function missingFiles(dir, files) {
  return files.filter((f) => !fs.existsSync(path.join(dir, ...f.split('/'))));
}

function inspectModel(id) {
  const spec = MODEL_SPECS[id];
  const dir = findModel(id);
  const missing = dir ? missingFiles(dir, spec.files) : spec.files;
  return {
    id,
    label: spec.label,
    kind: spec.kind,
    dir,
    target: spec.target,
    missing,
    ok: Boolean(dir) && missing.length === 0,
    mb: dir ? dirSizeMb(dir) : 0,
  };
}

function inspectVoiceDir(dir) {
  const onnx = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => f.endsWith('.onnx')) : '';
  const missing = ['tokens.txt', 'espeak-ng-data/phontab'].filter((f) => !fs.existsSync(path.join(dir, ...f.split('/'))));
  if (!onnx) missing.unshift('*.onnx');
  return missing;
}

ipcMain.handle('models:check', (event) => {
  trusted(event);
  const kdir = kokoroDir();
  return {
    ok: true,
    modelsRoot: userPath('models'),
    asr: Object.keys(MODEL_SPECS).map((id) => inspectModel(id)),
    kokoro: { dir: kdir, ok: Boolean(kdir), mb: kdir ? dirSizeMb(kdir) : 0 },
    voices: ttsVoices().map((v) => ({ id: v.id, voice: v.voice, label: v.label, dir: v.dir, mb: dirSizeMb(v.dir), ok: true })),
  };
});

ipcMain.handle('models:open', async (event, payload) => {
  trusted(event);
  const target = String(payload?.dir || userPath('models'));
  const dir = fs.existsSync(target) ? target : userPath('models');
  fs.mkdirSync(dir, { recursive: true });
  const error = await shell.openPath(dir);
  return { ok: !error, message: error || '' };
});

/** 选一个本地目录导入模型：支持选中模型目录本身，或它的上一层（自动往下找一层）。 */
ipcMain.handle('models:import', async (event, payload) => {
  trusted(event);
  const kind = String(payload?.kind || 'asr');
  let source = typeof payload?.source === 'string' && payload.source ? payload.source : '';
  if (!source) {
    const picked = await dialog.showOpenDialog(win, {
      title: '选择模型目录（本机已有文件，不会联网下载）',
      properties: ['openDirectory'],
    });
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };
    source = picked.filePaths[0];
  }
  if (!fs.existsSync(source)) return { ok: false, message: `目录不存在：${source}` };

  const score = (dir) => {
    if (kind === 'voice') return inspectVoiceDir(dir).length === 0;
    const spec = MODEL_SPECS[payload?.id];
    if (!spec) return false;
    return missingFiles(dir, spec.files).length === 0;
  };

  let src = score(source) ? source : '';
  if (!src) {
    try {
      for (const name of fs.readdirSync(source)) {
        const candidate = path.join(source, name);
        if (fs.statSync(candidate).isDirectory() && score(candidate)) { src = candidate; break; }
      }
    } catch { /* 忽略 */ }
  }
  if (!src) {
    return { ok: false, message: '这个目录里没有找到完整模型文件（缺必需文件），请选中含 onnx 与 tokens.txt 的目录。' };
  }

  let targetName = '';
  if (kind === 'voice') {
    const onnx = fs.readdirSync(src).find((f) => f.endsWith('.onnx'));
    targetName = `vits-piper-${onnx.replace(/\.onnx$/, '')}`;
  } else {
    targetName = MODEL_SPECS[payload?.id]?.target || path.basename(src);
  }
  const dest = userPath('models', targetName);
  try {
    if (path.resolve(src) !== path.resolve(dest)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await fsp.cp(src, dest, { recursive: true, force: true });
    }
    // 导入后立刻重建缓存，避免继续用旧句柄。
    engines.parakeet.rec = null;
    engines.qwen3.rec = null;
    for (const slot of ttsPool.values()) { try { slot.worker?.kill(); } catch {} slot.worker = null; } ttsPool.clear();
    return { ok: true, dest, name: targetName };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error) };
  }
});

/** 离线自检：本机有哪些模型、缺什么，全部只读本地磁盘。 */
ipcMain.handle('env:check', (event) => {
  trusted(event);
  const sizeOf = (dir) => {
    try {
      let total = 0;
      const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else total += fs.statSync(full).size;
        }
      };
      walk(dir);
      return total;
    } catch {
      return 0;
    }
  };
  const engineInfo = (name) => {
    const dir = findModel(name);
    return { ready: Boolean(dir), dir, mb: dir ? Math.round(sizeOf(dir) / 1048576) : 0 };
  };
  return {
    ok: true,
    modelsRoot: userPath('models'),
    node: nodeBinary(),
    asr: { qwen3: engineInfo('qwen3'), parakeet: engineInfo('parakeet') },
    tts: ttsVoices().map((v) => ({ id: v.id, label: v.label, mb: Math.round(sizeOf(v.dir) / 1048576) })),
    userData: app.getPath('userData'),
  };
});

/** 文本语种：zh / en / mixed（同时含汉字与拉丁字母）。 */
function textLangOf(text) {
  const han = /\p{Script=Han}/u.test(text);
  if (!han) return 'en';
  return /[A-Za-z]/.test(text) ? 'mixed' : 'zh';
}

/** 本地 HTTP TTS 只允许回环地址（literal 127.0.0.1 / localhost / ::1），不靠 DNS 判断。 */
function assertLoopbackUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('本地 TTS 地址无效'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('本地 TTS 地址只支持 http/https');
  const host = u.hostname.toLowerCase();
  if (!(host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]')) {
    throw new Error(`本地 TTS 只允许 127.0.0.1 / localhost / ::1，当前是 ${u.hostname}`);
  }
  return u;
}

/**
 * 本地 HTTP TTS：给「本机跑的 GPT-SoVITS / MamboTTS / 任意 OpenAI 兼容 TTS 服务」用。
 * 只连回环地址，禁止重定向；文本语言与参考音频语言分开配置（参考音频语言不再跟随朗读文本）。
 * 失败时上层回退到 CPU 走同一套路由（不会把混句整句塞给只支持英文的引擎）。
 */
async function httpTts(text, speed) {
  const s = loadConfig().settings;
  const base = String(s.ttsHttpUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未配置本地 TTS 地址');
  assertLoopbackUrl(base);
  const mode = String(s.ttsHttpMode || 'gsv');
  const textMode = textLangOf(text);
  const prefLang = String(s.ttsHttpTextLang || 'auto');
  const lang = prefLang === 'zh' || prefLang === 'en' ? prefLang : textMode;
  // api_v2 的 text_lang 没有 auto 的老版本：混句按 zh 发送（中文模型能读英文词）；需要时在设置里改 textLang。
  const textLangV2 = lang === 'mixed' ? 'zh' : lang;
  const textLangV1 = lang === 'mixed' ? 'auto' : lang;
  const promptLang = String(s.ttsHttpPromptLang || 'zh');
  const url = mode === 'openai' ? `${base}/audio/speech` : mode === 'gsv1' ? `${base}/` : `${base}/tts`;
  const body = mode === 'openai'
    ? {
        model: String(s.ttsHttpVoice || 'tts-1'),
        input: text,
        voice: String(s.ttsHttpVoice || 'alloy'),
        response_format: 'wav',
        speed: Number(speed) || 1,
      }
    : mode === 'gsv1'
      ? {
          // GPT-SoVITS api.py（v1），也是 MamboTTS 使用的本地网关协议
          refer_wav_path: String(s.ttsHttpRefAudio || ''),
          prompt_text: String(s.ttsHttpPromptText || ''),
          prompt_language: promptLang,
          text,
          text_language: textLangV1,
          cut_punc: '。！？；!?;,.',
          speed: Number(speed) || 1,
        }
      : {
          text,
          text_lang: textLangV2,
          ref_audio_path: String(s.ttsHttpRefAudio || ''),
          prompt_lang: promptLang,
          prompt_text: String(s.ttsHttpPromptText || ''),
          text_split_method: 'cut5',
          media_type: 'wav',
          streaming_mode: false,
          speed_factor: Number(speed) || 1,
        };
  const started = Date.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(90000),
  });
  if (!res.ok) throw new Error(`本地 TTS 返回 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 44) throw new Error('本地 TTS 没有返回有效音频');
  return { wav: buf.toString('base64'), bytes: buf.length, ms: Date.now() - started, engine: 'http', lang: textMode };
}

/** HTTP 引擎失败时的 CPU 回退：Kokoro → Piper → 系统语音（与 preferredTts 的 auto 分支一致）。 */
function cpuFallbackEngine() {
  const hasKokoro = Boolean(kokoroDir() && nodeBinary());
  const hasPiper = Boolean(resolveVoice() && nodeBinary());
  if (hasKokoro) return 'kokoro';
  if (hasPiper) return 'piper';
  return 'system';
}

async function ttsSay(payload) {
  const text = forSpeech(payload?.text);
  if (!text) return { ok: false, message: '没有可朗读的文本' };
  const speed = Number(payload?.speed) || 1;
  const zhSpeed = Number(payload?.zhSpeed) || speed;
  const settings = loadConfig().settings;
  // 内部回退时可显式指定 CPU 引擎（payload.forceEngine），用户配置里的引擎不动。
  const engine = String(payload?.forceEngine || '') || preferredTts();
  const cacheLimit = Math.max(0, Math.min(512, Number(settings.ttsCacheMb) || 96)) * 1024 * 1024;
  if (ttsCache.limit !== cacheLimit) ttsCache.setLimit(cacheLimit);

  const langHint = String(payload?.lang || '');
  const wantZh = langHint === 'zh' || langHint === 'mixed' || (!langHint && /\p{Script=Han}/u.test(text));

  // 中文专用语音（Theresa，sherpa VITS，CPU 约 2.8 倍实时）
  const zhVoicePref = currentZhVoice();
  const canZhVits = zhVoicePref !== 'kokoro' && Boolean(zhVitsDirFor(zhVoicePref)) && Boolean(nodeBinary());
  const zhEngine = canZhVits && (engine === 'kokoro' || engine === 'piper') ? 'zhvits' : engine;

  if (engine === 'piper' && wantZh && zhEngine === 'piper') {
    return { ok: false, code: 'zh-unsupported', message: 'piper 音色不支持中文，改用系统中文语音' };
  }

  if (engine === 'http') {
    try {
      const out = await httpTts(text, speed);
      return { ok: true, engine: 'http', route: 'http', voice: String(settings.ttsHttpUrl || ''), ms: out.ms, wav: out.wav, bytes: out.bytes };
    } catch (error) {
      const reason = sanitize(error?.message || error);
      const cpu = cpuFallbackEngine();
      if (!cpu || payload?._httpTried) return { ok: false, message: reason };
      // 回退到 CPU 走完整路由（含混句拆分的 zhvits/piper 组合），避免把整句混读塞给只支持英文的引擎。
      const fb = await ttsSay({ ...payload, forceEngine: cpu, _httpTried: true });
      if (!fb.ok) return fb;
      return { ...fb, degraded: reason, requestedEngine: 'http' };
    }
  }

  try {
    const started = Date.now();
    if (engine === 'melotts') {
      const res = await ttsRequestWithRetry('melotts', { text, speed, sid: 0 });
      return { ok: true, engine: 'melotts', voice: 'melo-zh_en', sampleRate: res.sampleRate, seconds: res.seconds, ms: res.ms, wav: res.wav };
    }

    const enSid = Math.max(0, Math.min(102, Number(settings.kokoroSid) || 0));
    const zhSid = Math.max(0, Math.min(102, Number(settings.kokoroSidZh) || 0));
    const kokoroVersion = String(settings.kokoroModel || 'v1_0');
    const maxSid = kokoroVersion === 'v1_1' ? 102 : 53;

    const kindFor = (runLang) => (runLang === 'zh' ? zhEngine : engine);
    const zhMulti = ZH_VITS_VOICES[zhVoicePref];
    const zhSidVits = zhMulti && zhMulti.multi ? Math.max(0, Math.min(zhMulti.maxSid, Number(settings.zhSid) || 0)) : 0;
    const sidFor = (kind, runLang) => {
      if (kind === 'kokoro') return Math.max(0, Math.min(maxSid, runLang === 'zh' ? zhSid : enSid));
      if (kind === 'zhvits') return zhSidVits;
      return 0;
    };

    const synthRun = async (run) => {
      const kind = kindFor(run.lang);
      if (kind === 'piper' && run.lang === 'zh') {
        return { failed: true, message: 'piper 音色不支持中文' };
      }
      const runSpeed = run.whole ? speed : (run.lang === 'zh' ? zhSpeed : speed);
      const piece = run.text.trim();
      const sid = sidFor(kind, run.lang);
      if (payload?.noCache) {
        // 性能测量 / 验收时关闭缓存，避免命中掩盖冷热差异。
        const res = await ttsRequestWithRetry(kind, { text: piece, speed: runSpeed, sid });
        const polished = (kind === 'kokoro' || kind === 'zhvits') ? polishWav(res.wav, { lowpassHz: kind === 'zhvits' && settings.zhWarm !== false ? 4200 : 0 }) : { wav: res.wav, seconds: res.seconds };
        const out = { kind, wav: polished.wav, seconds: polished.seconds || res.seconds, sampleRate: res.sampleRate || 24000, loadMs: res.loadMs ?? 0, inferMs: res.inferMs ?? res.ms };
        recordTtsMetric({ kind, lang: run.lang, sid, chars: piece.length, audioSec: Number(out.seconds) || 0, inferMs: out.inferMs, loadMs: out.loadMs, totalMs: res.ms, rtf: out.seconds > 0 ? +((res.ms / 1000) / out.seconds).toFixed(3) : 0, cached: false, threads: res.threads ?? Number(settings.ttsThreads) ?? 2 });
        return out;
      }
      const fingerprint = modelFingerprint(kind);
      const key = ttsCacheKey(fingerprint, run.lang, sid, runSpeed, piece);
      const hit = ttsCache.get(key);
      if (hit) {
        ttsCacheStats.hits += 1;
        recordTtsMetric({ kind, lang: run.lang, sid, chars: piece.length, audioSec: hit.seconds, totalMs: 0, rtf: 0, cached: true, threads: Number(settings.ttsThreads) || 2 });
        return { kind, wav: hit.wav, seconds: hit.seconds, sampleRate: hit.sampleRate, cached: true };
      }
      ttsCacheStats.misses += 1;
      const runStarted = Date.now();
      const res = await ttsRequestWithRetry(kind, { text: piece, speed: runSpeed, sid });
      const polished = (kind === 'kokoro' || kind === 'zhvits') ? polishWav(res.wav, { lowpassHz: kind === 'zhvits' && settings.zhWarm !== false ? 4200 : 0 }) : { wav: res.wav, seconds: res.seconds };
      const out = { kind, wav: polished.wav, seconds: polished.seconds || res.seconds, sampleRate: res.sampleRate || 24000, loadMs: res.loadMs ?? 0, inferMs: res.inferMs ?? res.ms };
      const totalMs = Date.now() - runStarted;
      const audioSec = Number(out.seconds) || 0;
      recordTtsMetric({
        kind, lang: run.lang, sid, chars: piece.length, audioSec,
        inferMs: res.inferMs ?? res.ms, loadMs: res.loadMs ?? 0, totalMs,
        rtf: audioSec > 0 ? +(totalMs / 1000 / audioSec).toFixed(3) : 0,
        cached: false, threads: res.threads ?? Number(settings.ttsThreads) ?? 2,
      });
      const n = Math.round(Buffer.byteLength(out.wav, 'base64'));
      ttsCache.set(key, { wav: out.wav, seconds: audioSec, sampleRate: out.sampleRate, n });
      return out;
    };

    // 需要按语言分开合成的情况：混排文本，或中英用了不同引擎
    const runs = splitScriptRuns(text);
    const hasZh = runs.some((r) => r.lang === 'zh');
    const hasEn = runs.some((r) => r.lang === 'en');
    const needSplit = (hasZh && hasEn) || (hasZh && zhEngine !== engine);

    // 统一音色档（Matcha）：整句只合成一次，不按字形拆中英，也不在句内加固定语种停顿；统一档只用英文语速一个速度。
    if (engine === 'matcha') {
      const out = await synthRun({ lang: textLangOf(text), text, whole: true });
      if (out.failed) return { ok: false, code: 'zh-unsupported', message: out.message };
      return {
        ok: true,
        engine: 'matcha',
        route: 'whole',
        voice: 'matcha-zh-en',
        sampleRate: out.sampleRate,
        seconds: out.seconds,
        ms: Date.now() - started,
        wav: out.wav,
        cached: Boolean(out.cached),
        loadMs: out.loadMs ?? 0,
        inferMs: out.inferMs ?? 0,
      };
    }

    if (needSplit) {
      const parts = [];
      const voices = new Set();
      for (const run of runs) {
        const piece = run.text.trim();
        if (!piece) continue;
        const out = await synthRun({ lang: run.lang, text: piece });
        if (out.failed) return { ok: false, code: 'zh-unsupported', message: out.message };
        voices.add(out.kind === 'kokoro' ? `kokoro#${sidFor('kokoro', run.lang)}` : out.kind);
        parts.push({ pcm: Buffer.from(out.wav, 'base64'), sampleRate: out.sampleRate, seconds: out.seconds, cached: Boolean(out.cached) });
      }
      const merged = concatWavs(parts, Math.max(40, Math.min(600, Number(settings.interLangPauseMs) || 180)));
      return {
        ok: true,
        engine: zhEngine !== engine ? `${engine}+${zhEngine}` : engine,
        voice: [...voices].join('+'),
        sampleRate: merged.sampleRate,
        seconds: merged.seconds,
        ms: Date.now() - started,
        wav: merged.wav,
        mixedBlocks: parts.length,
        cached: parts.length > 0 && parts.every((p) => p.cached),
      };
    }

    const kind = wantZh ? zhEngine : engine;
    if (kind === 'piper' && wantZh) {
      return { ok: false, code: 'zh-unsupported', message: 'piper 音色不支持中文，改用系统中文语音' };
    }
    const out = await synthRun({ lang: wantZh ? 'zh' : 'en', text });
    if (out.failed) return { ok: false, code: 'zh-unsupported', message: out.message };
    return {
      ok: true,
      engine: out.kind,
      voice: out.kind === 'kokoro' ? `kokoro#${sidFor('kokoro', wantZh ? 'zh' : 'en')}` : out.kind,
      sampleRate: out.sampleRate,
      seconds: out.seconds,
      ms: Date.now() - started,
      wav: out.wav,
      cached: Boolean(out.cached),
      loadMs: out.loadMs ?? 0,
      inferMs: out.inferMs ?? 0,
    };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error) };
  }
}

/** 发音练习示范：逐词合成，词间插入较长静音（默认 1000ms），语速默认 0.7x，便于听清每个音。 */
ipcMain.handle('tts:pairDemo', async (event, payload) => {
  trusted(event);
  const started = Date.now();
  try {
    const words = (Array.isArray(payload?.words) ? payload.words : [])
      .map((w) => String(w || '').trim())
      .filter((w) => /^[A-Za-z']{1,24}$/.test(w))
      .slice(0, 4);
    if (!words.length) throw new Error('没有可示范的单词');
    const speed = Math.max(0.5, Math.min(1.2, Number(payload?.speed) || 0.7));
    const gapMs = Math.max(200, Math.min(2500, Number(payload?.gapMs) || 1000));
    const parts = [];
    const engines = new Set();
    for (const word of words) {
      const r = await ttsSay({ text: word, lang: 'en', speed, noCache: true });
      if (!r.ok || !r.wav) throw new Error(r.message || '示范朗读失败');
      engines.add(`${r.engine || ''}${r.voice ? '#' + r.voice : ''}`);
      parts.push({ pcm: Buffer.from(r.wav, 'base64'), sampleRate: r.sampleRate || 24000, seconds: r.seconds || 0 });
    }
    const merged = concatWavs(parts, gapMs);
    return { ok: true, wav: merged.wav, seconds: merged.seconds, sampleRate: merged.sampleRate, voice: [...engines].join('+'), speed, gapMs, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error), ms: Date.now() - started };
  }
});

ipcMain.handle('tts:say', (event, payload) => {
  trusted(event);
  return ttsSay(payload);
});

/** 诊断用：把 16k 单声道 Float32 存成 WAV，只有设置里开启「保留录音」或显式 force 才落盘。 */
ipcMain.handle('diag:saveWav', (event, payload) => {
  trusted(event);
  try {
    const keep = Boolean(loadConfig().settings.keepRecordings);
    if (!keep && !payload?.force) return { ok: false, skipped: true };
    const samples = payload?.samples;
    if (!samples || !samples.length) return { ok: false, skipped: true };
    const dir = userPath('diag');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const tag = String(payload?.tag || 'clip').replace(/[^a-z0-9_-]/gi, '_').slice(0, 24);
    const file = path.join(dir, `${stamp}_${tag}.wav`);
    const pcm = Float32Array.from(samples);
    const data = Buffer.alloc(pcm.length * 2);
    for (let i = 0; i < pcm.length; i += 1) {
      const v = Math.max(-1, Math.min(1, pcm[i]));
      data.writeInt16LE(Math.round(v * 32767), i * 2);
    }
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(32000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(data.length, 40);
    fs.writeFileSync(file, Buffer.concat([header, data]));
    return { ok: true, path: file };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error) };
  }
});

ipcMain.handle('session:persist', (event, payload) => {
  trusted(event);
  const session = payload?.session;
  if (!session?.id) return { ok: false };
  writeJsonAtomic(path.join(sessionsPath(), `${session.id}.json`), session);
  return { ok: true, path: path.join(sessionsPath(), `${session.id}.json`) };
});

/** 首页「继续上次」用：最近会话摘要，按开始时间倒序。 */
ipcMain.handle('sessions:list', (event, payload) => {
  trusted(event);
  const limit = Math.max(1, Math.min(30, Number(payload?.limit) || 8));
  try {
    const dir = sessionsPath();
    if (!fs.existsSync(dir)) return { ok: true, sessions: [] };
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    const items = files
      .map((file) => {
        const full = path.join(dir, file);
        try {
          const data = JSON.parse(fs.readFileSync(full, 'utf8'));
          const turns = Array.isArray(data?.turns) ? data.turns.length : 0;
          if (!turns) return null;
          return {
            id: String(data.id || file.replace(/\.json$/, '')),
            topic: String(data.topic || ''),
            level: String(data.level || ''),
            mode: String(data.mode || ''),
            model: String(data.model || ''),
            startedAt: String(data.startedAt || ''),
            endedAt: data.endedAt ? String(data.endedAt) : '',
            turns,
            updatedAt: fs.statSync(full).mtimeMs,
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map(({ updatedAt, ...rest }) => rest);
    return { ok: true, sessions: items };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error), sessions: [] };
  }
});

ipcMain.handle('sessions:load', (event, payload) => {
  trusted(event);
  const id = String(payload?.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!id) return { ok: false, message: '缺少会话 id' };
  try {
    const file = path.join(sessionsPath(), `${id}.json`);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ok: true, session: data };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error) };
  }
});

ipcMain.handle('sessions:delete', (event, payload) => {
  trusted(event);
  const id = String(payload?.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!id) return { ok: false };
  try {
    fs.rmSync(path.join(sessionsPath(), `${id}.json`), { force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, message: sanitize(error?.message || error) };
  }
});

ipcMain.handle('archive:save', async (event, payload) => {
  trusted(event);
  const { markdown } = await core('archive');
  const session = payload?.session;
  if (!session) throw new Error('没有可保存的会话');
  const text = markdown(session);
  let target;
  if (payload?.chooseDir) {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const suggested = path.join(
      sessionArchiveDir(),
      `${stamp}_${String(session.topic || 'session').replace(/[\\/:*?"<>|]/g, '_')}.md`,
    );
    const picked = await dialog.showSaveDialog(win, {
      defaultPath: suggested,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, canceled: true };
    target = picked.filePath;
  } else {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    target = path.join(
      sessionArchiveDir(),
      `${stamp}_${String(session.topic || 'session').replace(/[\\/:*?"<>|]/g, '_')}.md`,
    );
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temp, text, 'utf8');
    await fsp.rename(temp, target);
  } finally {
    await fsp.rm(temp, { force: true }).catch(() => {});
  }
  return { ok: true, path: target };
});

function sessionArchiveDir() {
  const config = loadConfig();
  if (config.settings.archiveDir) return config.settings.archiveDir;
  return path.join(app.getPath('documents'), 'EnglishTutor', 'sessions');
}
