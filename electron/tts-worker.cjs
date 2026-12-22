// TTS 工作进程：必须用真正的 node.exe 运行（Electron 运行时禁止 native 外部缓冲，sherpa 生成音频会报
// "External buffers are not allowed"）。stdin 收 JSONL 请求，stdout 回 JSONL 响应。
//
// 模型常驻：进程生命周期内只构造一次 OfflineTts；sid / speed / 文本都是请求参数，
// 不触发重新加载。线程数由启动参数决定（默认 2），低配机器可用 1。
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const modelDir = process.argv[3] || path.dirname(process.argv[2]);
const onnxPath = process.argv[2];
const engine = String(process.argv[4] || 'piper');
const threads = Math.max(1, Math.min(8, Number(process.argv[5]) || 2));
let tts = null;
let loadMs = 0;

function load() {
  if (tts) return tts;
  const started = Date.now();
  const { OfflineTts } = require('sherpa-onnx-node');
  const file = (name) => path.join(modelDir, name);
  if (engine === 'melotts' || engine === 'zhvits') {
    const ruleFsts = ['phone.fst', 'number.fst', 'date.fst', 'new_heteronym.fst']
      .map((n) => file(n))
      .filter((p) => fs.existsSync(p))
      .join(',');
    const vitsCfg = {
      model: onnxPath,
      lexicon: file('lexicon.txt'),
      tokens: file('tokens.txt'),
    };
    if (fs.existsSync(file('dict'))) vitsCfg.dictDir = file('dict');
    tts = new OfflineTts({
      model: {
        vits: vitsCfg,
        numThreads: threads,
        debug: 0,
        provider: 'cpu',
      },
      ruleFsts,
      maxNumSentences: 1,
    });
    loadMs = Date.now() - started;
    return tts;
  }
  if (engine === 'matcha') {
    // Matcha-icefall-zh-en：统一双语（同一个说话人整句读中英混排），需要 16k vocoder。
    const ruleFsts = ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst']
      .map((n) => file(n))
      .filter((p) => fs.existsSync(p))
      .join(',');
    tts = new OfflineTts({
      model: {
        matcha: {
          acousticModel: onnxPath,
          vocoder: file('vocos-16khz-univ.onnx'),
          lexicon: file('lexicon.txt'),
          tokens: file('tokens.txt'),
          dataDir: file('espeak-ng-data'),
        },
        numThreads: threads,
        debug: 0,
        provider: 'cpu',
      },
      ruleFsts,
      maxNumSentences: 1,
    });
    loadMs = Date.now() - started;
    return tts;
  }
  if (engine === 'kokoro') {
    // 中文需要 lexicon-zh.txt；sherpa 支持逗号分隔的多个词典。
    const lexicon = ['lexicon-us-en.txt', 'lexicon-zh.txt']
      .map((name) => file(name))
      .filter((f) => fs.existsSync(f))
      .join(',');
    tts = new OfflineTts({
      model: {
        kokoro: {
          model: onnxPath,
          voices: file('voices.bin'),
          tokens: file('tokens.txt'),
          dataDir: file('espeak-ng-data'),
          dictDir: file('dict'),
          lexicon,
        },
        numThreads: threads,
        debug: 0,
        provider: 'cpu',
      },
      maxNumSentences: 1,
    });
    loadMs = Date.now() - started;
    return tts;
  }
  tts = new OfflineTts({
    model: {
      vits: {
        model: onnxPath,
        tokens: file('tokens.txt'),
        dataDir: file('espeak-ng-data'),
      },
      numThreads: threads,
      debug: 0,
      provider: 'cpu',
    },
    maxNumSentences: 1,
  });
  loadMs = Date.now() - started;
  return tts;
}

function wavBase64(samples, sampleRate) {
  const pcm = samples instanceof Float32Array ? samples : Float32Array.from(samples);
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
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]).toString('base64');
}

function reply(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let request;
  try {
    request = JSON.parse(text);
  } catch {
    reply({ error: 'bad json' });
    return;
  }
  const id = request.id;
  try {
    if (request.action === 'warmup') {
      // 真正跑一次极短合成：构造模型 + 音素化器 + 声码器全部热起来，而不是只 new 一下。
      const started = Date.now();
      const engineInstance = load();
      const warmText = engine === 'kokoro' || engine === 'piper' ? 'Hello.' : '你好。';
      engineInstance.generate({ text: warmText, sid: 0, speed: 1 });
      reply({ id, ready: true, ms: Date.now() - started, loadMs, threads, engine });
      return;
    }
    const started = Date.now();
    const engineInstance = load();
    const loadedAt = Date.now();
    const speed = Math.max(0.5, Math.min(1.6, Number(request.speed) || 1));
    const sid = Number.isFinite(Number(request.sid)) ? Number(request.sid) : 0;
    const audio = engineInstance.generate({ text: String(request.text || ''), sid, speed });
    if (!audio || !audio.samples || !audio.samples.length) throw new Error('合成结果为空');
    reply({
      id,
      wav: wavBase64(audio.samples, audio.sampleRate),
      sampleRate: audio.sampleRate,
      seconds: +(audio.samples.length / audio.sampleRate).toFixed(2),
      ms: Date.now() - started,
      loadMs,
      inferMs: Date.now() - loadedAt,
      threads,
      engine,
      pid: process.pid,
    });
  } catch (error) {
    reply({ id, error: error && error.message ? error.message : String(error) });
  }
});

process.on('SIGTERM', () => process.exit(0));
// 让主进程知道已经就绪（模型在第一次请求时懒加载）。
reply({ ready: true, pid: process.pid });
