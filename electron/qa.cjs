// QA 跑批：--qa-text / --qa-tts。全部在本机执行，不联网（除用户配置的 LLM 档位）。
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const CORE = (appDir, name) => import(pathToFileURL(path.join(appDir, 'dist-core', `${name}.js`)).href);

function readCsv(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  const lines = text.split(/\r?\n/);
  const header = lines.shift().split(',');
  return lines.map((line) => {
    const cells = [];
    let cur = '';
    let quoted = false;
    for (const ch of line) {
      if (ch === '"') { quoted = !quoted; continue; }
      if (ch === ',' && !quoted) { cells.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur);
    const row = {};
    header.forEach((key, i) => { row[key.trim()] = (cells[i] ?? '').trim(); });
    return row;
  });
}

function csvEscape(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function writeCsv(file, header, rows) {
  const lines = [header.join(',')];
  for (const row of rows) lines.push(header.map((key) => csvEscape(row[key])).join(','));
  fs.writeFileSync(file, `\uFEFF${lines.join('\n')}\n`, 'utf8');
}

async function runTextScenarios({ appDir, qaDir, callTurn, profile, log }) {
  const { buildTurnMessages, validateTurn, repairCorrections, isCorrectionError, speechText } = await CORE(appDir, 'turn');
  const { createState, planTurn, applyTurn } = await CORE(appDir, 'controller');
  const scenarios = readCsv(path.join(qaDir, 'scenarios.csv'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outFile = path.join(qaDir, `results-text-${stamp}.csv`);
  const rows = [];

  for (const scenario of scenarios) {
    const state0 = createState(scenario.topic, 'B1', 'guided');
    const history = [];
    let state = state0;
    // 每个场景跑 3 轮：首轮用场景输入，后两轮用中性追问，观察上下文是否延续
    const learnerTurns = [scenario.input, 'Yes, and I also do it on weekends.', 'What should I improve?'];

    for (let round = 0; round < learnerTurns.length; round += 1) {
      const transcript = learnerTurns[round];
      const planned = planTurn(state, transcript, { opening: false });
      const messages = buildTurnMessages({ ...planned.options, history });
      const started = Date.now();
      let record = {
        case_id: `${scenario.id}-r${round + 1}`,
        version: '0.6.1-rebuild',
        hardware: 'Windows CPU',
        provider_or_model: profile,
        actual: transcript.slice(0, 60),
        metric: 'turn',
        value: '',
        status: 'FAIL',
        evidence_path: outFile,
        reviewer: 'automation',
        notes: '',
      };
      try {
        const res = await callTurn({ messages, budget: 2200 });
        const ms = Date.now() - started;
        if (!res.ok) throw new Error(res.message || 'request failed');
        let turn;
        try {
          turn = validateTurn(res.content, transcript, false);
        } catch (error) {
          if (!isCorrectionError(error)) throw error;
          const repaired = repairCorrections(res.content, transcript, false);
          turn = repaired.turn;
          record.notes = `repaired_dropped=${repaired.dropped}`;
        }
        state = applyTurn(state, turn, transcript);
        history.push({ transcript, turn });
        record.status = 'PASS';
        record.value = `intent=${turn.intent};mode=${turn.nextMode};blocks=${turn.speech.length};corr=${turn.corrections.length};up=${(turn.upgrades || []).length};ex=${(turn.expressions || []).length};ana=${turn.analysisZh ? 1 : 0};words=${turn.speech.map((b) => b.text).join(' ').split(/\s+/).filter(Boolean).length};finish=${res.finishReason || ''};ms=${ms}`;
        record.notes = speechText(turn).slice(0, 80);
        log(`QA_TEXT ${record.case_id} OK ${record.value}`);
      } catch (error) {
        record.notes = String(error && error.message ? error.message : error).slice(0, 160);
        log(`QA_TEXT ${record.case_id} FAIL ${record.notes}`);
      }
      rows.push(record);
    }
  }

  writeCsv(outFile, ['case_id', 'version', 'hardware', 'provider_or_model', 'actual', 'metric', 'value', 'status', 'evidence_path', 'reviewer', 'notes'], rows);
  const pass = rows.filter((r) => r.status === 'PASS').length;
  log(`QA_TEXT_DONE pass=${pass}/${rows.length} file=${outFile}`);
  return { file: outFile, pass, total: rows.length };
}

async function runTtsTexts({ appDir, qaDir, say, log }) {
  const texts = readCsv(path.join(qaDir, 'tts_texts.csv'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.join(qaDir, `tts-${stamp}`);
  fs.mkdirSync(outDir, { recursive: true });
  const rows = [];

  for (const row of texts) {
    const text = row.text;
    const lang = /[\p{Script=Han}]/u.test(text) ? (/[A-Za-z]/.test(text) ? 'mixed' : 'zh') : 'en';
    const started = Date.now();
    const res = await say({ text, lang, speed: 1 });
    const ms = Date.now() - started;
    const record = {
      case_id: `tts-${row.id}`,
      version: '0.6.1-rebuild',
      hardware: 'Windows CPU',
      provider_or_model: res.engine || 'unknown',
      actual: text.slice(0, 40),
      metric: 'rtf',
      value: '',
      status: 'FAIL',
      evidence_path: outDir,
      reviewer: 'automation',
      notes: '',
    };
    if (res.ok && res.wav) {
      const file = path.join(outDir, `tts-${row.id}.wav`);
      fs.writeFileSync(file, Buffer.from(res.wav, 'base64'));
      const audioSeconds = res.seconds || (res.bytes ? (res.bytes - 44) / 2 / (res.sampleRate || 24000) : 0);
      const rtf = audioSeconds > 0 ? ms / 1000 / audioSeconds : NaN;
      record.value = Number.isFinite(rtf) ? rtf.toFixed(3) : 'n/a';
      record.status = 'PASS';
      record.notes = `audio=${audioSeconds.toFixed(2)}s voice=${res.voice || ''} route=${res.route || (res.mixedBlocks ? 'split' : 'classic')}${res.degraded ? ` degraded=${res.degraded}` : ''}${res.mixedBlocks ? ` blocks=${res.mixedBlocks}` : ''}`;
      record.evidence_path = file;
      log(`QA_TTS tts-${row.id} OK rtf=${record.value} audio=${record.notes}`);
    } else {
      record.notes = String(res.message || 'failed').slice(0, 120);
      log(`QA_TTS tts-${row.id} FAIL ${record.notes}`);
    }
    rows.push(record);
  }

  const outFile = path.join(qaDir, `results-tts-${stamp}.csv`);
  writeCsv(outFile, ['case_id', 'version', 'hardware', 'provider_or_model', 'actual', 'metric', 'value', 'status', 'evidence_path', 'reviewer', 'notes'], rows);
  const pass = rows.filter((r) => r.status === 'PASS').length;
  log(`QA_TTS_DONE pass=${pass}/${rows.length} dir=${outDir} file=${outFile}`);
  return { file: outFile, dir: outDir, pass, total: rows.length };
}

function detectLang(text) {
  return /[\p{Script=Han}]/u.test(text) ? (/[A-Za-z]/.test(text) ? 'mixed' : 'zh') : 'en';
}

/**
 * 性能对照：每个配置 3 次冷启动（重启 worker 后合成首句）+ 30 条暖启动（缓存关闭）。
 * 指标是合成墙钟 / 音频时长（RTF）；不等同于声卡 loopback 首音或听感。
 */
async function runPerf({ qaDir, device, configs, setConfig, resetWorkers, say, log }) {
  const cases = readCsv(path.join(qaDir, 'tts_cases.csv'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.join(qaDir, `perf-${stamp}`);
  fs.mkdirSync(outDir, { recursive: true });
  const rows = [];
  const summary = [];

  for (const cfg of configs) {
    await setConfig(cfg.patch);
    // 冷启动 3 次：每次杀掉 worker，再合成第一条。
    for (let run = 1; run <= 3; run += 1) {
      resetWorkers();
      const text = cases[(run - 1) % cases.length].text;
      const lang = detectLang(text);
      const t0 = Date.now();
      const res = await say({ text, lang, speed: 1, noCache: true });
      const wall = Date.now() - t0;
      const audioSec = res.seconds || 0;
      rows.push({
        device: device.label, version: '1.4.0', engine: res.engine || '', model_hash: cfg.label, voice: res.voice || '',
        threads: res.threads || cfg.patch.ttsThreads || '', case_id: `cold-${run}`, run, cold: 1,
        load_ms: res.loadMs ?? '', infer_ms: res.inferMs ?? '', audio_seconds: +audioSec.toFixed(2),
        rtf: audioSec > 0 ? +(wall / 1000 / audioSec).toFixed(3) : '', first_audio_ms: wall,
        expected_pause_ms: '', underrun_ms: '', rss_mb: Math.round(process.memoryUsage().rss / 1048576), cpu_pct: '', status: res.ok ? 'OK' : `FAIL:${(res.message || '').slice(0, 60)}`, notes: `wall=${wall}ms; cache=off`,
      });
      log(`QA_PERF ${cfg.label} cold-${run} ${res.ok ? 'OK' : 'FAIL'} rtf=${audioSec > 0 ? (wall / 1000 / audioSec).toFixed(2) : 'n/a'} ms=${wall}`);
    }
    // 暖启动 30 条：固定顺序，缓存关闭（每句唯一文本，无重复命中）。
    const order = cases.map((c, i) => ({ ...c, i }));
    for (let k = order.length - 1; k > 0; k -= 1) {
      const j = (k * 7 + 3) % (k + 1);
      [order[k], order[j]] = [order[j], order[k]];
    }
    let okCount = 0;
    for (const c of order) {
      const lang = detectLang(c.text);
      const t0 = Date.now();
      const res = await say({ text: c.text, lang, speed: 1, noCache: true });
      const wall = Date.now() - t0;
      const audioSec = res.seconds || 0;
      const rtf = audioSec > 0 ? +(wall / 1000 / audioSec).toFixed(3) : '' ;
      if (res.ok) okCount += 1;
      rows.push({
        device: device.label, version: '1.4.0', engine: res.engine || '', model_hash: cfg.label, voice: res.voice || '',
        threads: res.threads || cfg.patch.ttsThreads || '', case_id: c.id, run: 1, cold: 0,
        load_ms: res.loadMs ?? '', infer_ms: res.inferMs ?? '', audio_seconds: +audioSec.toFixed(2), rtf,
        first_audio_ms: wall, expected_pause_ms: '', underrun_ms: '',
        rss_mb: Math.round(process.memoryUsage().rss / 1048576), cpu_pct: '', status: res.ok ? 'OK' : `FAIL:${(res.message || '').slice(0, 60)}`,
        notes: `${lang}; wall=${wall}ms; cache=off`,
      });
      if (res.ok && (c.id === 'T01' || c.id === 'T02' || c.id === 'T03' || c.id === 'T07' || c.id === 'T09')) {
        const base = path.join(outDir, `${cfg.label}_${c.id}`);
        fs.writeFileSync(`${base}.wav`, Buffer.from(res.wav, 'base64'));
      }
    }
    const rtfs = rows.filter((r) => r.model_hash === cfg.label && r.cold === 0 && typeof r.rtf === 'number').map((r) => r.rtf).sort((a, b) => a - b);
    const p = (q) => (rtfs.length ? rtfs[Math.max(0, Math.ceil(q * rtfs.length) - 1)] : 0);
    summary.push(`${cfg.label}: n=${rtfs.length} ok=${okCount}/${order.length} rtfP50=${p(0.5).toFixed(2)} rtfP90=${p(0.9).toFixed(2)}`);
    log(`QA_PERF ${cfg.label} DONE ${summary[summary.length - 1]}`);
  }

  const outFile = path.join(qaDir, `perf-${stamp}.csv`);
  const header = ['device', 'version', 'engine', 'model_hash', 'voice', 'threads', 'case_id', 'run', 'cold', 'load_ms', 'infer_ms', 'audio_seconds', 'rtf', 'first_audio_ms', 'expected_pause_ms', 'underrun_ms', 'rss_mb', 'cpu_pct', 'status', 'notes'];
  writeCsv(outFile, header, rows);
  log(`QA_PERF_DONE file=${outFile} dir=${outDir} summary=${summary.join(' | ')}`);
  return { file: outFile, dir: outDir, summary };
}

module.exports = { runTextScenarios, runTtsTexts, runPerf, readCsv };

