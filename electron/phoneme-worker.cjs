// 音素 CTC 模型推理 worker（node.exe 子进程，onnxruntime-node CPU）。
// 只做推理：输入 16k 单声道 float32 PCM（base64），输出 logits（Float32LE base64 + dims）与耗时。
// 对齐、质量门控与校准判断在主进程的 dist-core/pronunciation 里做。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

const modelPath = process.argv[2];
const manifestPath = process.argv[3];
const threads = Math.max(1, Math.min(4, Number(process.argv[4]) || 2));
let session = null;
let ort = null;
let manifest = null;
let loadMs = 0;
let readyResolve = null;
const ready = new Promise((resolve) => { readyResolve = resolve; });

function reply(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function load() {
  if (session) return;
  const started = Date.now();
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const bytes = fs.readFileSync(modelPath);
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actual !== manifest.modelSha256) throw new Error('model hash mismatch');
  ort = require('onnxruntime-node');
  session = await ort.InferenceSession.create(bytes, {
    executionProviders: ['cpu'],
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
  });
  if (session.inputNames.length !== 1 || session.inputNames[0] !== manifest.inputName) throw new Error('unsupported model input');
  if (!session.outputNames.includes(manifest.outputName)) throw new Error('unsupported model output');
  loadMs = Date.now() - started;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const text = line.trim();
  if (!text) return;
  let request;
  try { request = JSON.parse(text); } catch { reply({ error: 'bad json' }); return; }
  const id = request.id;
  try {
    await ready;
    if (request.action === 'warmup') {
      if (!session) await load();
      const n = 16000;
      const zeros = new Float32Array(n);
      const t0 = Date.now();
      await session.run({ [manifest.inputName]: new ort.Tensor('float32', zeros, [1, n]) });
      reply({ id, ready: true, ms: Date.now() - t0, loadMs, modelSha256: manifest.modelSha256, threads });
      return;
    }
    if (request.action === 'infer') {
      const pcm = Buffer.from(String(request.pcm || ''), 'base64');
      if (pcm.length % 4) throw new Error('bad pcm bytes');
      const f32 = new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
      if (f32.length < 8000 || f32.length > 160000) throw new Error('expected 0.5-10s audio');
      const t0 = Date.now();
      const out = await session.run({ [manifest.inputName]: new ort.Tensor('float32', f32, [1, f32.length]) });
      const y = out[manifest.outputName];
      if (!y || y.dims.length !== 3 || y.dims[0] !== 1) throw new Error('unexpected output shape');
      const data = y.data instanceof Float32Array ? y.data : Float32Array.from(y.data);
      reply({
        id,
        dims: [...y.dims],
        logits: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
        inferMs: Date.now() - t0,
        loadMs,
        modelSha256: manifest.modelSha256,
      });
      return;
    }
    if (request.action === 'info') {
      reply({ id, modelSha256: manifest?.modelSha256 || '', loadMs, threads });
      return;
    }
    reply({ id, error: 'unknown action' });
  } catch (error) {
    reply({ id, error: error && error.message ? error.message : String(error) });
  }
});

load().then(() => {
  reply({ ready: true, pid: process.pid, modelSha256: manifest.modelSha256, loadMs });
  readyResolve();
}).catch((error) => {
  reply({ ready: false, error: error && error.message ? error.message : String(error) });
  readyResolve();
  process.exit(1);
});

process.on('SIGTERM', () => process.exit(0));
