import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { AcousticNote, AppSettings, Level, Mode, Plan, Profile, SessionRecord, Turn } from '../core/contracts';
import { language, collapseRepeats } from '../core/dialogue';
import { buildTurnMessages, validateTurn, repairCorrections, isCorrectionError, speechText, type TutorTurn } from '../core/turn';
import { createState, planTurn, applyTurn, type PracticeType, type TutorState } from '../core/controller';
import { evidenceMessage } from '../core/pronunciation';
import pairsData from '../../pronunciation/pairs.json';
import { AudioQueue } from './audio-queue';
import { to16k, peak, normalize } from '../core/resample';
import topicsData from '../../topics/topics.json';
import './style.css';

interface Topic { id: string; name: string; goal: string; opening: string }
const TOPICS = topicsData as Topic[];

interface EngineState { ready: boolean; dir: string; loaded: boolean }

interface RecentSession {
  id: string;
  topic: string;
  level: string;
  mode: string;
  model: string;
  startedAt: string;
  endedAt: string;
  turns: number;
}

interface ConfigState {
  activeProfileId: string;
  profiles: Profile[];
  settings: AppSettings;
  hasKey: Record<string, boolean>;
  asrModelDir: string;
  engines: Record<string, EngineState>;
}

interface TutorApi {
  info(): Promise<{ version: string; engines: Record<string, EngineState>; engine: string; asrModelDir: string; encryption: boolean; userData: string }>;
  getConfig(): Promise<ConfigState>;
  saveConfig(payload: unknown): Promise<{ ok: boolean; activeProfileId?: string }>;
  deleteProfile(id: string): Promise<{ ok: boolean; activeProfileId?: string }>;
  testProfile(payload: unknown): Promise<{ ok: boolean; status?: number; ms: number; message?: string; sample?: string }>;
  listModels(payload: { profile?: Partial<Profile>; key?: string }): Promise<{ ok: boolean; status?: number; ms: number; models?: string[]; count?: number; message?: string }>;
  openConfig(): Promise<{ ok: boolean; path?: string; message?: string }>;
  configPath(): Promise<{ ok: boolean; path?: string }>;
  stream(payload: unknown): Promise<{ ok: boolean; text: string; ms: number }>;
  cancel(): Promise<unknown>;
  json(payload: unknown): Promise<{ ok: boolean; text?: string; message?: string }>;
  turn(payload: unknown): Promise<{ ok: boolean; content?: string; finishReason?: string; ms?: number; message?: string }>;
  asrStatus(): Promise<{ ready: boolean; engine: string; dir: string; loaded: boolean; engines: Record<string, EngineState> }>;
  ttsStatus(): Promise<{ engine: string; dir: string; voice?: string; ready: boolean; loaded: boolean; kokoro?: { versions?: string[]; model?: string; ready?: boolean }; matcha?: { dir?: string; ready?: boolean }; zhVoices?: { id: string; label: string; multi: boolean; maxSid: number; ready: boolean }[] }>;
  ttsVoices(): Promise<{ ok: boolean; current: string; voices: { id: string; voice: string; label: string }[] }>;
  ttsWarmup(): Promise<{ ok: boolean; results: { kind: string; ok: boolean; ms?: number; loadMs?: number; threads?: number; message?: string }[] }>;
  perfInfo(): Promise<{
    cpu: string; cores: number; totalMemMb: number; freeMemMb: number;
    settings: { ttsThreads: number; perfMode: string; prebufferSec: number; ttsCacheMb: number; ttsEngine: string; zhVoice: string };
    workers: { kind: string; pid: number | null; alive: boolean; model: string; threads: number }[];
    cache: { hits: number; misses: number; bytes: number; limitBytes: number; size: number };
    metrics: { count: number; rtfP50: number; rtfP90: number; p90Ms: number; recent: { kind: string; lang: string; audioSec: number; totalMs: number; rtf: number; threads: number }[] };
    recommendation: string;
  }>;
  perfClearCache(): Promise<{ ok: boolean }>;
  phonemeStatus(): Promise<{ available: boolean; dir: string; modelSha256: string; calibration: { approved: boolean; version: string; modelHash: string } | null; message: string }>;
  phonemeWarmup(): Promise<{ ok: boolean; ms: number; loadMs?: number; message?: string }>;
  phonemeAssess(payload: { samples: Float32Array; referenceText: string; asrText?: string; turnId: string }): Promise<{
    status: 'evaluated' | 'research_only' | 'candidate' | 'retry' | 'unavailable' | 'model_missing';
    reason?: string;
    content?: 'exact' | 'lenient' | 'translit' | 'mismatch';
    turnId: string;
    evidence: { id: string; word: string; expectedPhone: string; competingPhone: string; startSec: number; endSec: number; margin: number }[];
    quality?: { seconds: number; rms: number; clippedRatio: number };
    reference?: { text: string; words?: string[]; phones?: { word: string; token: string }[] };
    calibration?: { approved: boolean; version: string } | null;
    diagnostics?: { phoneEditRate: number; meanPathLogp: number; contrast?: { index: number; expected: string; alt: string; frames: number; pathMargin: number; seqMargin: number }[] };
    inferMs?: number;
    modelSha256?: string;
  }>;
  envCheck(): Promise<{
    ok: boolean;
    modelsRoot: string;
    node: string;
    asr: Record<string, { ready: boolean; dir: string; mb: number }>;
    tts: { id: string; label: string; mb: number }[];
    userData: string;
  }>;
  modelsCheck(): Promise<{
    ok: boolean;
    modelsRoot: string;
    asr: { id: string; label: string; dir: string; missing: string[]; ok: boolean; mb: number }[];
    kokoro: { dir: string; ok: boolean; mb: number };
    voices: { id: string; voice: string; label: string; dir: string; mb: number; ok: boolean }[];
  }>;
  modelsOpen(dir?: string): Promise<{ ok: boolean; message?: string }>;
  modelsImport(payload: { kind: 'asr' | 'voice'; id?: string; source?: string }): Promise<{ ok: boolean; canceled?: boolean; dest?: string; name?: string; message?: string }>;
  gsvStatus(): Promise<{
    gpu: { cuda: boolean; name?: string; memory?: string; driver?: string; reason?: string };
    home: string;
    python: string;
    port: number;
    apiV2: string;
    homeExists: boolean;
    pythonExists: boolean;
    apiV2Exists: boolean;
    running: boolean;
    ready: boolean;
    url: string;
    recentLog: string[];
  }>;
  gsvStart(): Promise<{ ok: boolean; already?: boolean; url?: string; message?: string }>;
  gsvStop(): Promise<{ ok: boolean }>;
  say(payload: { text: string; speed?: number; zhSpeed?: number; lang?: 'en' | 'zh' | 'mixed' }): Promise<{ ok: boolean; engine?: string; voice?: string; sampleRate?: number; ms?: number; seconds?: number; wav?: string; bytes?: number; degraded?: string; message?: string; code?: string; cached?: boolean }>;
  pairDemo(payload: { words: string[]; speed?: number; gapMs?: number }): Promise<{ ok: boolean; wav?: string; seconds?: number; sampleRate?: number; voice?: string; speed?: number; gapMs?: number; ms?: number; message?: string }>;
  warmup(engine?: string): Promise<{ ok: boolean; engine?: string; ms: number; message?: string }>;
  saveWav(payload: { samples: Float32Array; tag: string; force?: boolean }): Promise<{ ok: boolean; path?: string }>;
  transcribe(payload: { samples: Float32Array; engine?: string }): Promise<{ ok: boolean; text?: string; engine?: string; ms?: number; empty?: boolean; message?: string; chunks?: number; acoustic?: AcousticNote; relanged?: boolean; candidate?: string; needsConfirm?: boolean; originalText?: string }>;
  persist(session: SessionRecord): Promise<unknown>;
  listSessions(limit?: number): Promise<{ ok: boolean; sessions: RecentSession[] }>;
  loadSession(id: string): Promise<{ ok: boolean; session?: SessionRecord; message?: string }>;
  deleteSession(id: string): Promise<{ ok: boolean }>;
  archive(session: SessionRecord, chooseDir: boolean): Promise<{ ok: boolean; path?: string; canceled?: boolean }>;
  debug(message: string): Promise<{ ok: boolean }>;
  capture(name: string): Promise<{ ok: boolean; path?: string }>;
  onDelta(cb: (payload: { requestId: string; text: string }) => void): () => void;
}

declare global {
  interface Window { tutorApi: TutorApi }
}

const LEVELS: Level[] = ['A2', 'B1', 'B2', 'C1'];
interface PronPair { id: string; a: string; b: string; focus: string }
const PRON_PAIRS = pairsData as PronPair[];
type PhonemeResult = Awaited<ReturnType<Window['tutorApi']['phonemeAssess']>>;
const ZH_VOICE_NAMES: Record<string, string> = { theresa: 'Theresa · 女声', aishell3: 'AISHELL3 · 多说话人', chaowen: 'Chaowen · 男声', kokoro: 'Kokoro 中文音色' };
const zhVoiceLabel = (v: string) => ZH_VOICE_NAMES[v] || 'Theresa · 女声';
const MODES: { id: Mode; label: string }[] = [
  { id: 'guided', label: '主题教学' },
  { id: 'conversation', label: '自由对话' },
  { id: 'interview', label: '面试模拟' },
];

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

/** 去掉 Electron IPC 的错误前缀，只把可读原因显示给用户。 */
const cleanError = (err: unknown): string =>
  String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');

/** 录音格式优先级：Chromium 下 webm/opus 最稳，mp4 作为兜底。 */
const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

type Phase = 'idle' | 'recording' | 'transcribing' | 'thinking' | 'speaking';

function App() {
  const [config, setConfig] = useState<ConfigState | null>(null);
  const [info, setInfo] = useState<{ version: string; engines: Record<string, EngineState>; engine: string; asrModelDir: string; encryption: boolean; userData: string } | null>(null);
  const [topicId, setTopicId] = useState(TOPICS[0].id);
  /** 归档后仍可改话题/模式/难度（用于开启新的一段）。 */
  const [archived, setArchived] = useState(false);
  const [mode, setMode] = useState<Mode>('guided');
  const [level, setLevel] = useState<Level>('B1');
  const [interviewRole, setInterviewRole] = useState('产品经理岗位面试官');
  const [session, setSession] = useState<SessionRecord | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [streamText, setStreamText] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [recSeconds, setRecSeconds] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [micPeak, setMicPeak] = useState(0);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const [engineLabel, setEngineLabel] = useState('');
  const [asrMs, setAsrMs] = useState(0);
  const [canRetry, setCanRetry] = useState(false);
  const [recent, setRecent] = useState<RecentSession[]>([]);
  const [speaking, setSpeaking] = useState<{ turnId: string; index: number } | null>(null);
  /** 每条 AI 回复已经「念到」的 block 数：文本与语音同步显示。 */
  const [revealed, setRevealed] = useState<Record<string, number>>({});
  const [tutor, setTutor] = useState<TutorState | null>(null);
  /** 右侧学习反馈栏：默认展开，小窗可收起。 */
  const [showFeedback, setShowFeedback] = useState(true);
  // 发音跟读练习
  const [pairId, setPairId] = useState(PRON_PAIRS[0]?.id || 'P01');
  const [phonemeInfo, setPhonemeInfo] = useState<{ available: boolean; dir: string; modelSha256: string; calibration: { approved: boolean; version: string } | null; message: string } | null>(null);
  const [assessState, setAssessState] = useState<{ busy: boolean; result: PhonemeResult | null; message: string; audioUrl: string }>({ busy: false, result: null, message: '', audioUrl: '' });
  const assessRef = useRef<{ referenceText: string; words: string[] } | null>(null);
  const pendingAssessmentRef = useRef<{ turnId: string; result: PhonemeResult } | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef<number>(0);
  const timerRef = useRef<number | null>(null);
  const sessionRef = useRef<SessionRecord | null>(null);
  const phaseRef = useRef(phase);
  const turnsRef = useRef<Turn[]>([]);
  const errorRef = useRef('');
  const activeRequestRef = useRef('');
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const peakRef = useRef(0);
  const lastPcmRef = useRef<Float32Array | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const queueObjRef = useRef<AudioQueue | null>(null);
  const chatRef = useRef<HTMLElement | null>(null);
  const playCtxRef = useRef<AudioContext | null>(null);
  const tutorRef = useRef<TutorState | null>(null);
  const historyRef = useRef<{ transcript: string; turn: TutorTurn }[]>([]);
  const handleRecordingRef = useRef<((blob: Blob) => Promise<void>) | null>(null);
  const pendingAcousticRef = useRef<AcousticNote | null>(null);
  const autoStopRef = useRef<number | null>(null);
  const sendRef = useRef<(text: string, intent: 'start' | 'reply' | 'help' | 'continue') => Promise<void>>(async () => {});
  const startRef = useRef<() => Promise<void>>(async () => {});
  const stopRef = useRef<() => void>(() => {});
  const log = useCallback((message: string) => {
    void window.tutorApi.debug(message).catch(() => {});
  }, []);

  useEffect(() => { sessionRef.current = session; }, [session]);
  useEffect(() => { phaseRef.current = phase; }, [phase]);
  useEffect(() => { turnsRef.current = turns; }, [turns]);
  useEffect(() => { errorRef.current = error; }, [error]);

  const refreshDevices = useCallback(async () => {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs = list.filter((d) => d.kind === 'audioinput');
      setDevices(inputs);
      return inputs;
    } catch {
      return [] as MediaDeviceInfo[];
    }
  }, []);

  /** 申请一次麦克风权限后设备名才会显示；用于设置页「刷新设备列表」。 */
  const unlockDevices = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
    } catch (err) {
      log(`MIC unlock fail ${err instanceof Error ? err.name : String(err)}`);
    }
    const inputs = await refreshDevices();
    setNotice(inputs.length ? `找到 ${inputs.length} 个麦克风` : '没有找到麦克风设备');
  }, [log, refreshDevices]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const [cfg, meta, asr] = await Promise.all([window.tutorApi.getConfig(), window.tutorApi.info(), window.tutorApi.asrStatus()]);
      if (!alive) return;
      setConfig({ ...cfg, asrModelDir: asr.dir || cfg.asrModelDir, engines: asr.engines || cfg.engines });
      setInfo(meta);
      setEngineLabel(asr.engine || '');
      setDeviceId(cfg.settings.micDeviceId || '');
      if (!asr.ready) setNotice('未找到本地语音识别模型：请把模型放到模型目录，或先用文字输入。');
      if (!meta.encryption) setNotice('当前系统不支持加密存储，API Key 只在本次运行内有效。');
      void refreshDevices();
      void window.tutorApi.phonemeStatus().then((s) => setPhonemeInfo(s)).catch(() => {});
      // 预热识别模型，避免首句识别等 5 秒以上。
      const warm = await window.tutorApi.warmup();
      if (warm.ok) log(`WARMUP ok engine=${warm.engine} ms=${warm.ms}`);
      else log(`WARMUP fail ${warm.message}`);
      if (!alive) return;
      if (warm.ok) setEngineLabel(warm.engine || '');
    })();
    return () => { alive = false; };
  }, [log, refreshDevices]);

  const plan: Plan = useMemo(() => {
    const topic = TOPICS.find((t) => t.id === topicId) || TOPICS[0];
    return {
      topic: topic.name,
      topicId: topic.id,
      goal: topic.goal,
      level,
      mode,
      interviewRole: mode === 'interview' ? interviewRole : undefined,
      replyLang: config?.settings.replyLang ?? 'en',
      maxCorrections: config?.settings.maxCorrections ?? 2,
    };
  }, [topicId, level, mode, interviewRole, config]);

  const activeProfile = config?.profiles.find((p) => p.id === config.activeProfileId) || config?.profiles[0];

  const theme = config?.settings.theme ?? 'dark';
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme === 'dark' ? 'dark' : 'light';
  }, [theme]);

  const stopSpeaking = useCallback(() => {
    queueObjRef.current?.stop();
    queueObjRef.current = null;
    window.speechSynthesis?.cancel();
    if (audioRef.current) {
      audioRef.current.onerror = null;
      audioRef.current.onended = null;
      audioRef.current.pause();
      audioRef.current.src = '';
      audioRef.current = null;
    }
    setSpeaking(null);
    setPhase((p) => (p === 'speaking' ? 'idle' : p));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (settingsOpen) { setSettingsOpen(false); return; }
      if (phaseRef.current === 'speaking') stopSpeaking();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [settingsOpen, stopSpeaking]);

  // 对话区自动滚到最新句子（可在设置→对话里关闭）。
  const autoScroll = config?.settings.autoScroll !== false;
  useEffect(() => {
    if (!autoScroll) return;
    const el = chatRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [autoScroll, turns.length, streamText, phase, notice, error, revealed]);

  const systemSpeak = useCallback((text: string) => {
    if (!('speechSynthesis' in window) || !text.trim()) { setPhase('idle'); return; }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    const voices = window.speechSynthesis.getVoices();
    const hasHan = /\p{Script=Han}/u.test(text);
    const pick = hasHan
      ? voices.find((v) => /^zh/i.test(v.lang))
      : voices.find((v) => /en-US/i.test(v.lang)) || voices.find((v) => /^en/i.test(v.lang));
    if (pick) utter.voice = pick;
    utter.lang = pick?.lang || (hasHan ? 'zh-CN' : 'en-US');
    utter.rate = config?.settings.ttsRate ?? 0.95;
    utter.onstart = () => setPhase('speaking');
    utter.onend = () => setPhase('idle');
    utter.onerror = () => setPhase('idle');
    window.speechSynthesis.speak(utter);
  }, [config]);

  const ensurePlayCtx = useCallback(async () => {
    if (!playCtxRef.current) playCtxRef.current = new AudioContext();
    if (playCtxRef.current.state === 'suspended') await playCtxRef.current.resume().catch(() => {});
    return playCtxRef.current;
  }, []);

  /** 一个 speech block → AudioBuffer（由主进程合成，返回 WAV）。 */
  const synthBlock = useCallback(async (block: { lang: string; text: string }, signal: AbortSignal) => {
    const res = await window.tutorApi.say({
      text: block.text,
      speed: config?.settings.ttsRate ?? 1,
      zhSpeed: config?.settings.ttsRateZh ?? 0.85,
      lang: block.lang as 'en' | 'zh' | 'mixed',
    });
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    if (!res.ok || !res.wav) throw new Error(res.message || 'TTS 失败');
    log(`TTS ${res.engine || ''} lang=${block.lang} ms=${res.ms} voice=${res.voice || ''} chars=${block.text.length}${res.cached ? ' cached=1' : ''}`);
    const binary = atob(res.wav);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const ctx = await ensurePlayCtx();
    return await ctx.decodeAudioData(bytes.buffer);
  }, [config, ensurePlayCtx, log]);

  /** 相邻同语言块先合并：减少合成边界，句间更顺；记录每组合并到原始第几块（用于文本同步）。 */
  const mergeBlocks = (input: { lang: string; text: string }[], fromIndex: number) => {
    const out: { lang: string; text: string; until: number }[] = [];
    input.slice(fromIndex).forEach((block, i) => {
      const last = out[out.length - 1];
      if (last && last.lang === block.lang) {
        last.text = `${last.text} ${block.text}`;
        last.until = fromIndex + i;
      } else {
        out.push({ lang: block.lang, text: block.text, until: fromIndex + i });
      }
    });
    return out;
  };

  /** 按 block 排程播放：两块预缓冲、边播边合成、记录空隙；文本随每块开始播才显示。 */
  const playBlocks = useCallback(async (turnId: string, blocks: { lang: string; text: string }[], fromIndex = 0) => {
    const slice = mergeBlocks(blocks, fromIndex);
    if (!slice.length) return;
    const ctx = await ensurePlayCtx();
    const pauseSec = Math.max(0.05, Math.min(0.6, (config?.settings.interLangPauseMs ?? 180) / 1000));
    // 自适应预缓冲：按最近真实 RTF 的 P90 估算（标准 3×P90，低配 2×P90，上限 3s/2s）。
    // 短回合音频总量不足目标时，队列会在全部合成完后直接开播，不会空等。
    let adaptive = 1.5;
    try {
      const perf = await window.tutorApi.perfInfo();
      const p90 = Number(perf?.metrics?.rtfP90) || 0;
      if (p90 > 0) {
        adaptive = config?.settings.perfMode === 'low'
          ? Math.min(2, Math.max(0.8, 2 * p90))
          : Math.min(3, Math.max(0.8, 3 * p90));
      }
    } catch { /* 无性能数据时用保守默认 1.5s */ }
    const configuredPrebuffer = (config?.settings.perfMode === 'low' ? 2 : 1) * Math.max(0.5, Math.min(3, Number(config?.settings.prebufferSec) || 1));
    const prebufferSec = Math.max(configuredPrebuffer, adaptive);
    const revealUpTo = (count: number) => {
      setRevealed((prev) => ({ ...prev, [turnId]: Math.max(prev[turnId] ?? 0, count) }));
    };
    const queue = new AudioQueue(ctx, synthBlock, {
      lead: 0.03,
      lookahead: 8,
      prebufferSec,
      gapFor: (i) => (i > 0 && slice[i].lang !== slice[i - 1].lang ? pauseSec : 0.05),
      onEvent: (event) => {
        if (event.type === 'scheduled') {
          const group = slice[event.index];
          setSpeaking({ turnId, index: group ? group.until : fromIndex + event.index });
          const now = playCtxRef.current ? playCtxRef.current.currentTime : 0;
          const delay = Math.max(0, ((event.start ?? now) - now) * 1000);
          window.setTimeout(() => revealUpTo(group ? group.until + 1 : 0), delay);
        }
        if (event.type === 'gap') log(`AUDIO gap index=${event.index} planned=${(event.seconds ?? 0).toFixed(3)}`);
        if (event.type === 'underrun') log(`AUDIO underrun index=${event.index} seconds=${(event.seconds ?? 0).toFixed(3)}`);
        if (event.type === 'complete') { revealUpTo(blocks.length); setSpeaking(null); setPhase('idle'); log(`AUDIO complete blocks=${slice.length}`); }
        if (event.type === 'error') { revealUpTo(blocks.length); setSpeaking(null); setPhase('idle'); log(`AUDIO error ${event.message || ''}`); }
      },
    });
    queueObjRef.current = queue;
    setPhase('speaking');
    try {
      await queue.play(slice as { lang: 'en' | 'zh' | 'mixed'; text: string }[]);
    } catch (err) {
      log(`AUDIO play fail ${cleanError(err)}`);
      revealUpTo(blocks.length);
      setSpeaking(null);
      systemSpeak(slice.map((b) => b.text).join(' '));
    } finally {
      if (queueObjRef.current === queue) queueObjRef.current = null;
    }
  }, [config, ensurePlayCtx, log, synthBlock, systemSpeak]);

  const persist = useCallback(async (next: SessionRecord) => {
    try { await window.tutorApi.persist(next); } catch { /* 记录失败不阻塞对话 */ }
  }, []);

  const refreshRecent = useCallback(async () => {
    try {
      const res = await window.tutorApi.listSessions(6);
      if (res.ok) setRecent(res.sessions);
    } catch { /* 列表失败不影响主流程 */ }
  }, []);

  useEffect(() => { void refreshRecent(); }, [refreshRecent]);

  const resumeSession = useCallback(async (id: string) => {
    const res = await window.tutorApi.loadSession(id);
    if (!res.ok || !res.session) { setError(res.message || '会话读取失败'); return; }
    const record = res.session;
    stopSpeaking();
    sessionRef.current = record;
    setSession(record);
    setTurns(record.turns || []);
    if (TOPICS.some((t) => t.id === record.topicId)) setTopicId(record.topicId);
    setLevel(record.level);
    setMode(record.mode);
    const restored = createState(record.topic, record.level, record.mode as PracticeType);
    const prev = (record.turns || []).filter((t) => t.role === 'assistant' && t.tutor);
    const lastPractice = prev.length ? prev[prev.length - 1].tutor!.practice : restored.practice;
    const nextState = { ...restored, practice: lastPractice, turnIndex: prev.length };
    tutorRef.current = nextState;
    setTutor(nextState);
    historyRef.current = (record.turns || [])
      .reduce<{ transcript: string; turn: TutorTurn }[]>((acc, t, i, all) => {
        if (t.role === 'assistant' && t.tutor) {
          const user = all[i - 1];
          acc.push({ transcript: user && user.role === 'user' ? user.text : '', turn: t.tutor });
        }
        return acc;
      }, [])
      .slice(-10);
    setArchived(Boolean(record.endedAt));
    setError('');
    setNotice(`已恢复「${record.topic}」（${(record.turns || []).length} 条），直接接着说。`);
  }, [stopSpeaking]);

  const appendTurn = useCallback((turn: Turn) => {
    setTurns((prev) => {
      const next = [...prev, turn];
      const current = sessionRef.current;
      if (current) {
        const updated = { ...current, turns: next };
        sessionRef.current = updated;
        setSession(updated);
        void persist(updated);
      }
      return next;
    });
  }, [persist]);

  /**
   * 一轮教学：planTurn → 一次 LLM 请求（完整 JSON）→ 严格校验（失败重试一次）→ 落库 → 排程播放。
   * 校验不通过绝不播放、不写入。
   */
  const runTurn = useCallback(async (transcript: string, options: { opening?: boolean; acoustic?: AcousticNote } = {}) => {
    if (!activeProfile) { setError('请先在设置里配置 API 档位'); return; }
    if (phaseRef.current === 'thinking') return;
    setError('');
    setNotice('');
    stopSpeaking();

    // 若刚做过通过校准门控的跟读评估，把它的证据（仅 ID + 词项）交给 LLM 参考；否则不传。
    const pendingAssess = pendingAssessmentRef.current;
    const evidenceObj = pendingAssess ? evidenceMessage(pendingAssess.result as never, pendingAssess.turnId) : undefined;
    if (pendingAssess) pendingAssessmentRef.current = null;

    let base = sessionRef.current;
    if (!base) {
      base = {
        id: uid(),
        topic: plan.topic,
        topicId: plan.topicId,
        level,
        mode,
        goal: plan.goal,
        providerName: activeProfile.name,
        model: activeProfile.model,
        startedAt: new Date().toISOString(),
        turns: [],
      };
      sessionRef.current = base;
      setSession(base);
    }

    const userTurn: Turn | null = transcript.trim()
      ? {
          id: uid(),
          role: 'user',
          text: transcript.trim(),
          lang: language(transcript),
          ...(options.acoustic ? { acoustic: options.acoustic } : {}),
          createdAt: new Date().toISOString(),
        }
      : null;
    if (userTurn) appendTurn(userTurn);

    setPhase('thinking');
    const state = tutorRef.current || createState(plan.topic, level, mode as PracticeType);

    let turn: TutorTurn | null = null;
    let lastError = '';
    for (let attempt = 0; attempt < 2 && !turn; attempt += 1) {
      const planned = planTurn(state, transcript, { opening: options.opening, retryHint: attempt > 0, retryReason: lastError, acoustic: options.acoustic, evidence: evidenceObj });
      const messages = buildTurnMessages({
        ...planned.options,
        practiceType: planned.options.practiceType as never,
        teachingIntensity: config?.settings.teachingIntensity ?? 'rich',
        history: historyRef.current,
      });
      const started = Date.now();
      const res = await window.tutorApi.turn({
        profileId: activeProfile.id,
        budget: attempt === 0 ? 1600 : 2400,
        messages,
      });
      if (!res.ok) {
        lastError = res.message || '请求失败';
        log(`TURN request fail attempt=${attempt} ${lastError}`);
        continue;
      }
      try {
        turn = validateTurn(res.content, transcript, Boolean(options.opening));
        log(`TURN ok attempt=${attempt} ms=${res.ms} intent=${turn.intent} nextMode=${turn.nextMode} blocks=${turn.speech.length} corrections=${turn.corrections.length} finish=${res.finishReason || ''}`);
      } catch (err) {
        if (isCorrectionError(err)) {
          // 模型编造了纠错原文：丢弃非法项后接受本轮，绝不展示虚构纠错。
          try {
            const repaired = repairCorrections(res.content, transcript, Boolean(options.opening));
            turn = repaired.turn;
            log(`TURN repaired attempt=${attempt} dropped=${repaired.dropped} intent=${turn.intent} blocks=${turn.speech.length}`);
          } catch (inner) {
            lastError = cleanError(inner);
            log(`TURN invalid attempt=${attempt} ${lastError}`);
          }
        } else {
          lastError = cleanError(err);
          log(`TURN invalid attempt=${attempt} finish=${res.finishReason || ''} ${lastError}`);
        }
      }
      void started;
    }

    if (!turn) {
      setError(lastError || '模型返回的内容不符合回合协议，请再说一次');
      if (transcript.trim()) setDraft(transcript.trim());
      setPhase('idle');
      return;
    }

    const nextState = applyTurn(state, turn, transcript);
    tutorRef.current = nextState;
    setTutor(nextState);
    historyRef.current = [...historyRef.current, { transcript, turn }].slice(-10);

    const assistantTurn: Turn = {
      id: uid(),
      role: 'assistant',
      text: speechText(turn),
      lang: language(turn.assistantEn),
      translation: turn.assistantZh,
      tutor: turn,
      createdAt: new Date().toISOString(),
    };
    setRevealed((prev) => ({ ...prev, [assistantTurn.id]: 0 }));
    appendTurn(assistantTurn);
    setPhase('idle');
    void playBlocks(assistantTurn.id, turn.speech);
  }, [activeProfile, appendTurn, config, level, mode, plan, playBlocks, stopSpeaking]);

  const send = useCallback(async (text: string, intent: 'start' | 'reply' | 'help' | 'continue') => {
    if (intent === 'start') { await runTurn('', { opening: true }); return; }
    if (intent === 'help') { await runTurn("I don't know how to say this. 这句用中文帮我解释一下。"); return; }
    if (intent === 'continue') { await runTurn('Please continue with the next question.'); return; }
    const acoustic = pendingAcousticRef.current || undefined;
    pendingAcousticRef.current = null;
    await runTurn(text, acoustic ? { acoustic } : {});
  }, [runTurn]);

  const teardownCapture = useCallback(() => {
    if (rafRef.current !== null) { window.clearInterval(rafRef.current); rafRef.current = null; }
    if (autoStopRef.current !== null) { window.clearTimeout(autoStopRef.current); autoStopRef.current = null; }
    if (timerRef.current !== null) { window.clearInterval(timerRef.current); timerRef.current = null; }
    if (audioCtxRef.current) { void audioCtxRef.current.close().catch(() => {}); audioCtxRef.current = null; }
    if (streamRef.current) { streamRef.current.getTracks().forEach((t) => t.stop()); streamRef.current = null; }
    setMicLevel(0);
  }, []);

  const startRecording = useCallback(async () => {
    if (phaseRef.current === 'recording' || phaseRef.current === 'thinking' || phaseRef.current === 'transcribing') return;
    stopSpeaking();
    setError('');
    setNotice('');
    setCanRetry(false);
    peakRef.current = 0;
    setMicPeak(0);

    const base: MediaTrackConstraints = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    const attempts: MediaStreamConstraints[] = [];
    if (deviceId) attempts.push({ audio: { ...base, deviceId: { exact: deviceId } } });
    attempts.push({ audio: base }, { audio: true });

    let media: MediaStream | null = null;
    let lastError: unknown = null;
    for (const constraints of attempts) {
      try {
        media = await navigator.mediaDevices.getUserMedia(constraints);
        log(`MIC ok ${deviceId ? 'device=' + deviceId : 'default'}`);
        break;
      } catch (err) {
        lastError = err;
        log(`MIC attempt fail ${err instanceof Error ? err.name + ':' + err.message : String(err)}`);
      }
    }
    if (!media) {
      const name = lastError instanceof Error ? lastError.name : '';
      const hint = name === 'NotAllowedError'
        ? '麦克风权限被拒绝：Windows 设置 → 隐私和安全性 → 麦克风，允许桌面应用访问。'
        : name === 'NotFoundError' || name === 'DevicesNotFoundError'
          ? '系统里没有找到可用麦克风设备。'
          : name === 'NotReadableError'
            ? '麦克风被其它程序占用（会议软件、录屏等），请关闭后重试。'
            : `无法打开麦克风：${lastError instanceof Error ? lastError.message : String(lastError)}`;
      setError(hint);
      setPhase('idle');
      return;
    }

    streamRef.current = media;
    const track = media.getAudioTracks()[0];
    log(`MIC track label=${track?.label || '(none)'} state=${track?.readyState} settings=${JSON.stringify(track?.getSettings?.() || {})}`);
    void refreshDevices();

    // 实时电平：让用户当场看到「有没有收到声音」。
    try {
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
      const source = ctx.createMediaStreamSource(media);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      // 用 setInterval 而不是 requestAnimationFrame：窗口被遮挡时 rAF 会被节流到几乎不触发。
      const meterTimer = window.setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        let localPeak = 0;
        for (let i = 0; i < buf.length; i += 1) {
          const v = buf[i];
          sum += v * v;
          const abs = Math.abs(v);
          if (abs > localPeak) localPeak = abs;
        }
        const rms = Math.sqrt(sum / buf.length);
        peakRef.current = Math.max(peakRef.current, localPeak);
        setMicLevel(rms);
        setMicPeak(peakRef.current);
      }, 120);
      rafRef.current = meterTimer;
    } catch (err) {
      log(`METER fail ${err instanceof Error ? err.message : String(err)}`);
    }

    const mime = MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) || '';
    const recorder = mime ? new MediaRecorder(media, { mimeType: mime }) : new MediaRecorder(media);
    chunksRef.current = [];
    recorder.ondataavailable = (event) => { if (event.data.size > 0) chunksRef.current.push(event.data); };
    recorder.onstop = async () => {
      teardownCapture();
      const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
      log(`REC stop chunks=${chunksRef.current.length} bytes=${blob.size} mime=${recorder.mimeType}`);
      await handleRecordingRef.current?.(blob);
    };
    recorder.start(250);
    recorderRef.current = recorder;
    startedAtRef.current = Date.now();
    setPhase('recording');
    setRecSeconds(0);
    timerRef.current = window.setInterval(() => setRecSeconds(Math.floor((Date.now() - startedAtRef.current) / 1000)), 250);
    // 单次录音上限（设置里的 recordLimitSec，默认 90 秒；0 表示不限制）。
    const rawLimit = Number(config?.settings.recordLimitSec);
    const limitSec = Number.isFinite(rawLimit) ? Math.max(0, Math.min(600, rawLimit)) : 90;
    if (limitSec > 0) {
      autoStopRef.current = window.setTimeout(() => {
        if (recorderRef.current && recorderRef.current.state !== 'inactive') {
          setNotice(`已到 ${limitSec} 秒上限，自动结束并发送。可在 设置→对话 修改或关闭上限。`);
          recorderRef.current.stop();
        }
      }, limitSec * 1000);
    }
    log(`REC start mime=${recorder.mimeType} limitSec=${limitSec}`);
  }, [config, deviceId, log, refreshDevices, stopSpeaking, teardownCapture]);

  const stopRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder) { setPhase('idle'); return; }
    if (timerRef.current !== null) { window.clearInterval(timerRef.current); timerRef.current = null; }
    if (autoStopRef.current !== null) { window.clearTimeout(autoStopRef.current); autoStopRef.current = null; }
    if (recorder.state !== 'inactive') {
      setPhase('transcribing');
      recorder.stop();
    } else {
      setPhase('idle');
    }
    recorderRef.current = null;
  }, []);

  const cancelRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder) {
      recorder.onstop = null;
      if (recorder.state !== 'inactive') recorder.stop();
    }
    recorderRef.current = null;
    chunksRef.current = [];
    teardownCapture();
    pendingAssessmentRef.current = null;
    setPhase('idle');
    setRecSeconds(0);
  }, [teardownCapture]);

  const transcribe = useCallback(async (pcm: Float32Array, audioMs: number) => {
    lastPcmRef.current = pcm;
    setPhase('transcribing');
    const res = await window.tutorApi.transcribe({ samples: pcm, engine: config?.settings.sttEngine || 'auto' });
    log(`ASR ok=${res.ok} empty=${Boolean(res.empty)} engine=${res.engine || ''} ms=${res.ms || 0} text=${(res.text || res.message || '').slice(0, 100)}`);
    setAsrMs(res.ms || 0);
    if (!res.ok) {
      if (res.empty) {
        setError('没有识别到语音：确认麦克风电平有跳动、靠近麦克风说完整句子。也可点「重试识别」。');
        setCanRetry(true);
      } else {
        setError(res.message || '识别失败');
        setCanRetry(true);
      }
      setPhase('idle');
      return;
    }
    setCanRetry(false);
    setPhase('idle');
    pendingAcousticRef.current = res.acoustic || null;
    const text = collapseRepeats(String(res.text || '').trim());
    if (!text) { setError('识别结果为空，请重试'); setCanRetry(true); return; }
    // LID 不是明确英文时，强制英文重跑的候选只放进输入框让用户确认，不自动替换/自动发送。
    if (res.needsConfirm && res.candidate) {
      setDraft(res.candidate);
      setNotice(`识别结果是中文，但语种检测不像中文。候选已填入输入框：${res.candidate}（未自动替换）。确认后回车发送；不要就清空重录。`);
      setCanRetry(true);
      log(`ASR candidate needsConfirm text=${text.slice(0, 60)} candidate=${res.candidate.slice(0, 60)}`);
      return;
    }
    // 语言切换与求助由教学控制器+LLM 判断，这里只负责发出去。
    await send(text, 'reply');
  }, [config, log, send]);

  /** 跟读评估：先 ASR 做内容检查，再调用本地音素模型对齐；结果不做分数，只给参考/证据。 */
  const handleAssess = useCallback(async (pcm: Float32Array, ref: { referenceText: string; words: string[] }, blob: Blob) => {
    const url = URL.createObjectURL(blob);
    setAssessState((prev) => { if (prev.audioUrl) URL.revokeObjectURL(prev.audioUrl); return { busy: true, result: null, message: '正在识别与音素对齐…', audioUrl: url }; });
    setPhase('transcribing');
    try {
      const tr = await window.tutorApi.transcribe({ samples: pcm, engine: config?.settings.sttEngine || 'auto' });
      const asrText = tr.ok ? String(tr.text || '') : '';
      log(`ASSESS asr ok=${tr.ok} text=${asrText.slice(0, 60)} ref=${ref.referenceText}`);
      const res = await window.tutorApi.phonemeAssess({ samples: pcm, referenceText: ref.referenceText, asrText, turnId: uid() });
      log(`ASSESS result status=${res.status} reason=${res.reason || ''} n=${res.evidence?.length || 0} inferMs=${res.inferMs || 0}`);
      setAssessState((prev) => ({ ...prev, busy: false, result: res, message: '' }));
      if (res.status === 'evaluated' && res.evidence.length) {
        pendingAssessmentRef.current = { turnId: res.turnId, result: res };
      }
    } catch (err) {
      setAssessState((prev) => ({ ...prev, busy: false, message: cleanError(err) }));
    } finally {
      setPhase('idle');
    }
  }, [config, log]);

  const handleRecording = useCallback(async (blob: Blob) => {
    const audioMs = Date.now() - startedAtRef.current;
    try {
      if (blob.size < 1024) {
        setError('录音数据过少（不到 1 KB）：麦克风可能被占用或设备没有输入信号。请检查设备后重试。');
        setPhase('idle');
        return;
      }
      const buffer = await blob.arrayBuffer();
      let decoded: AudioBuffer;
      try {
        const ctx = new AudioContext();
        decoded = await ctx.decodeAudioData(buffer.slice(0));
        await ctx.close();
      } catch (err) {
        log(`DECODE fail ${err instanceof Error ? err.message : String(err)} mime=${blob.type}`);
        setError('录音无法解码：请换一个输入设备（设置 → 麦克风）再试一次。');
        setPhase('idle');
        return;
      }
      const pcmRaw = to16k(decoded.getChannelData(0), decoded.sampleRate);
      const rawPeak = peak(pcmRaw);
      const pcm = normalize(pcmRaw);
      const maxPeak = peak(pcm);
      log(`DECODE rate=${decoded.sampleRate} dur=${decoded.duration.toFixed(2)} pcm=${pcm.length} rawPeak=${rawPeak.toFixed(4)} peak=${maxPeak.toFixed(4)}`);
      void window.tutorApi.saveWav({ samples: pcm, tag: 'clip' }).catch(() => {});
      if (rawPeak < 0.0015) {
        log(`SILENT rawPeak=${rawPeak.toFixed(5)} device=${deviceId || 'default'}`);
        setError(`没有收到音频信号（峰值 ${rawPeak.toFixed(4)}）：请在设置里换一个麦克风，或检查系统输入音量。`);
        setPhase('idle');
        return;
      }
      if (assessRef.current) {
        const ref = assessRef.current;
        assessRef.current = null;
        await handleAssess(pcm, ref, blob);
        return;
      }
      await transcribe(pcm, audioMs);
    } catch (err) {
      log(`REC fail ${err instanceof Error ? err.message : String(err)}`);
      setError(cleanError(err));
      setPhase('idle');
    }
  }, [handleAssess, log, transcribe]);

  const retryTranscribe = useCallback(async () => {
    const pcm = lastPcmRef.current;
    if (!pcm) { setError('没有可重试的录音'); return; }
    setError('');
    await transcribe(pcm, 0);
  }, [transcribe]);

  const currentPair = useMemo(() => PRON_PAIRS.find((p) => p.id === pairId) || PRON_PAIRS[0], [pairId]);

  const playPairDemo = useCallback(async (pair: PronPair) => {
    try {
      // 发音练习示范：逐词合成，语速 0.7x，两个词之间留 700ms 静音，便于听清每个音。
      const res = await window.tutorApi.pairDemo({ words: [pair.a, pair.b], speed: 0.7, gapMs: 700 });
      if (res.ok && res.wav) {
        const binary = atob(res.wav);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
        const audio = new Audio(url);
        audio.onended = () => URL.revokeObjectURL(url);
        void audio.play().catch(() => {});
        setAssessState((prev) => ({ ...prev, message: `慢速示范：${pair.a} —（停顿 0.7 秒）— ${pair.b}` }));
      } else {
        setAssessState((prev) => ({ ...prev, message: `示范朗读失败：${res.message || '未知原因'}` }));
      }
    } catch (error) {
      setAssessState((prev) => ({ ...prev, message: cleanError(error) }));
    }
  }, []);

  const startAssessRecord = useCallback(async (referenceText: string, words: string[]) => {
    if (phaseRef.current === 'recording' || phaseRef.current === 'thinking' || phaseRef.current === 'transcribing') return;
    assessRef.current = { referenceText, words };
    setAssessState((prev) => {
      if (prev.audioUrl) URL.revokeObjectURL(prev.audioUrl);
      return { busy: false, result: null, message: `请朗读「${referenceText}」，说完点「结束并发送」`, audioUrl: '' };
    });
    await startRecording();
  }, [startRecording]);

  useEffect(() => { sendRef.current = send; }, [send]);
  useEffect(() => { startRef.current = startRecording; }, [startRecording]);
  useEffect(() => { stopRef.current = stopRecording; }, [stopRecording]);
  useEffect(() => { handleRecordingRef.current = handleRecording; }, [handleRecording]);

  // 界面截图探针：--shot 打开设置面板并截图，同时自检档位增删与会话恢复两条 IPC。
  useEffect(() => {
    if (window.location.hash !== '#shot-settings') return;
    (async () => {
      log('SHOT_BEGIN');
      await new Promise((r) => setTimeout(r, 1500));
      await window.tutorApi.capture('shot-main').catch(() => {});
      const ps = await window.tutorApi.phonemeStatus().catch(() => null);
      log(`SHOT_PHONEME available=${Boolean(ps?.available)} cal=${ps?.calibration ? ps.calibration.approved : 'none'} pairs=${PRON_PAIRS.length}`);
      const ttsProbe = await window.tutorApi.ttsStatus().catch(() => null);
      log(`SHOT_ZH voices=${(ttsProbe?.zhVoices || []).map((v) => `${v.id}:${v.ready ? 1 : 0}:${v.maxSid}`).join(',')} engine=${ttsProbe?.engine || ''}`);
      setSettingsOpen(true);
      await new Promise((r) => setTimeout(r, 1500));
      const profiles = document.querySelectorAll('.profile-item').length;
      const columns = document.querySelectorAll('.settings-columns').length;
      log(`SHOT_DOM profiles=${profiles} columns=${columns}`);
      await window.tutorApi.capture('shot-settings').catch(() => {});
      // 设置页六个标签都与时截图（性能页发一次 perfInfo，确认 IPC 可用）。
      const tabEls = Array.from(document.querySelectorAll<HTMLButtonElement>('.settings-tab'));
      log(`SHOT_TABS n=${tabEls.length} labels=${tabEls.map((el) => el.textContent || '').join('|')}`);
      for (let i = 0; i < tabEls.length; i += 1) {
        tabEls[i].click();
        await new Promise((r) => setTimeout(r, 1500));
        // 第一次 capture 可能拿到切换前的合成帧，丢弃后等 400ms 再抓正式截图。
        await window.tutorApi.capture('shot-discard').catch(() => {});
        await new Promise((r) => setTimeout(r, 400));
        await window.tutorApi.capture(`shot-tab-${i}`).catch(() => {});
      }
      const perfProbe = await window.tutorApi.perfInfo().catch(() => null);
      log(`SHOT_PERF cores=${perfProbe?.cores ?? 0} workers=${perfProbe?.workers?.length ?? 0} cache=${perfProbe?.cache?.size ?? 0}`);
      const cfgProbe = await window.tutorApi.getConfig().catch(() => null);
      const activeProf = cfgProbe?.profiles?.find((p) => p.id === cfgProbe.activeProfileId) || cfgProbe?.profiles?.[0];
      if (activeProf) {
        const lm = await window.tutorApi.listModels({ profile: activeProf }).catch(() => null);
        log(`SHOT_LIST_MODELS ok=${Boolean(lm?.ok)} count=${lm?.count ?? 0} msg=${String(lm?.message || '').slice(0, 80)}`);
      }
      tabEls[0]?.click();
      await new Promise((r) => setTimeout(r, 400));

      // 档位增删自检：加一个临时档位再删掉，最后确认数量回到原值。
      try {
        const before = await window.tutorApi.getConfig();
        const temp = {
          id: 'p_probe_temp',
          name: '探针临时档位',
          protocol: 'openai-chat' as const,
          baseUrl: 'https://example.com/v1',
          endpointMode: 'base' as const,
          model: 'probe-model',
          keyRef: 'cred://p_probe_temp',
          stream: true,
        };
        await window.tutorApi.saveConfig({ profiles: [...before.profiles, temp] });
        const added = await window.tutorApi.getConfig();
        await window.tutorApi.deleteProfile(temp.id);
        const after = await window.tutorApi.getConfig();
        log(`SHOT_PROFILES before=${before.profiles.length} added=${added.profiles.length} after=${after.profiles.length}`);
        setConfig({ ...after, asrModelDir: after.asrModelDir || '' });
      } catch (error) {
        log(`SHOT_PROFILES_FAIL ${cleanError(error)}`);
      }

      // 会话恢复自检：列出最近会话并加载第一条。
      try {
        const list = await window.tutorApi.listSessions(5);
        log(`SHOT_SESSIONS n=${list.sessions.length} first=${list.sessions[0]?.topic || ''}/${list.sessions[0]?.turns || 0}`);
        if (list.sessions[0]) {
          setSettingsOpen(false);
          await resumeSession(list.sessions[0].id);
          await new Promise((r) => setTimeout(r, 1200));
          await window.tutorApi.capture('shot-resume').catch(() => {});
          log(`SHOT_RESUME turns=${turnsRef.current.length}`);
        }
      } catch (error) {
        log(`SHOT_RESUME_FAIL ${cleanError(error)}`);
      }

      // 模型管理自检：完整音色目录应被接受（原地不复制），空目录应被拒绝。
      try {
        const check = await window.tutorApi.modelsCheck();
        log(`SHOT_MODELS asr=${check.asr.map((m) => `${m.id}:${m.ok ? 'ok' : 'missing'}:${m.mb}MB`).join(',')} voices=${check.voices.length}`);
        const okDir = check.voices[0]?.dir || '';
        const same = await window.tutorApi.modelsImport({ kind: 'voice', source: okDir });
        log(`SHOT_IMPORT_OK ok=${same.ok} name=${same.name || ''} msg=${(same.message || '').slice(0, 60)}`);
        const empty = `${check.modelsRoot}__probe_empty`;
        const bad = await window.tutorApi.modelsImport({ kind: 'asr', id: 'qwen3', source: empty });
        log(`SHOT_IMPORT_BAD ok=${bad.ok} msg=${(bad.message || '').slice(0, 60)}`);
      } catch (error) {
        log(`SHOT_MODELS_FAIL ${cleanError(error)}`);
      }

      // 神经语音引擎自检：GPU 检测 + 托管启动/探活/停止（配置了就测）。
      try {
        const status = await window.tutorApi.gsvStatus();
        log(`SHOT_GSV gpu=${status.gpu.cuda ? status.gpu.name : 'none'}(${(status.gpu.reason || '').slice(0, 40)}) home=${status.homeExists} python=${status.pythonExists} api=${status.apiV2Exists}`);
        if (status.homeExists && status.pythonExists) {
          const started = await window.tutorApi.gsvStart();
          log(`SHOT_GSV_START ok=${started.ok} url=${started.url || ''} msg=${(started.message || '').slice(0, 60)}`);
          await window.tutorApi.gsvStop();
          log('SHOT_GSV_STOP ok');
        }
      } catch (error) {
        log(`SHOT_GSV_FAIL ${cleanError(error)}`);
      }
      log('SHOT_DONE');
    })();
  }, [log, resumeSession]);

  // 真实麦克风体检：--mic-probe 启动，直接录 6 秒真实设备，报设备名与电平，不改对话内容。
  useEffect(() => {
    if (window.location.hash !== '#mic-probe') return;
    let cancelled = false;
    (async () => {
      log('MIC_PROBE_BEGIN');
      const list = await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[]);
      const inputs = list.filter((d) => d.kind === 'audioinput');
      log(`MIC_PROBE_DEVICES n=${inputs.length} ${inputs.map((d, i) => `#${i}:${d.label || '(no label)'}`).join(' | ')}`);
      try {
        const media = await navigator.mediaDevices.getUserMedia({ audio: true });
        const track = media.getAudioTracks()[0];
        log(`MIC_PROBE_TRACK label=${track?.label || '(none)'} state=${track?.readyState} settings=${JSON.stringify(track?.getSettings?.() || {})}`);
        const ctx = new AudioContext();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        ctx.createMediaStreamSource(media).connect(analyser);
        const buf = new Float32Array(analyser.fftSize);
        let peak = 0;
        let sum = 0;
        let frames = 0;
        const until = Date.now() + 6000;
        while (Date.now() < until && !cancelled) {
          await new Promise((r) => setTimeout(r, 100));
          analyser.getFloatTimeDomainData(buf);
          for (let i = 0; i < buf.length; i += 1) {
            const v = Math.abs(buf[i]);
            if (v > peak) peak = v;
            sum += buf[i] * buf[i];
          }
          frames += 1;
        }
        const rms = Math.sqrt(sum / (frames * buf.length));
        await ctx.close();
        media.getTracks().forEach((t) => t.stop());
        log(`MIC_PROBE_RESULT peak=${peak.toFixed(4)} rms=${rms.toFixed(4)} frames=${frames}`);
        await window.tutorApi.capture('mic-probe').catch(() => {});
      } catch (err) {
        log(`MIC_PROBE_FAIL ${err instanceof Error ? err.name + ':' + err.message : String(err)}`);
      }
      log('MIC_PROBE_END');
    })();
    return () => { cancelled = true; };
  }, [log]);

  // 长录音端到端探针：--e2e-long 录 34 秒（fake audio 循环 5.11 秒样音），检查识别分块链路。
  useEffect(() => {
    if (window.location.hash !== '#e2e-long') return;
    let cancelled = false;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    (async () => {
      log('E2ELONG_BEGIN');
      await sleep(1500);
      await sendRef.current('', 'start');
      for (let i = 0; i < 60 && !cancelled; i += 1) {
        await sleep(500);
        if (turnsRef.current.some((t) => t.role === 'assistant')) break;
      }
      await startRef.current();
      await sleep(34000);
      stopRef.current();
      for (let i = 0; i < 240 && !cancelled; i += 1) {
        await sleep(500);
        if (errorRef.current) { log(`E2ELONG_ERROR ${errorRef.current.slice(0, 120)}`); break; }
        const userTurns = turnsRef.current.filter((t) => t.role === 'user').length;
        if (userTurns >= 1 && phaseRef.current === 'idle') break;
      }
      const lastUser = [...turnsRef.current].reverse().find((t) => t.role === 'user');
      const text = lastUser?.editedText || lastUser?.text || '';
      log(`E2ELONG_DONE turns=${turnsRef.current.length} userLen=${text.length} phase=${phaseRef.current} text=${text.slice(0, 120)}`);
      await window.tutorApi.capture('e2e-long').catch(() => {});
    })();
    return () => { cancelled = true; };
  }, [log]);

  // 自动化端到端测试：窗口以 #e2e 打开时运行（--e2e 或 E2E=1）。
  useEffect(() => {
    if (window.location.hash !== '#e2e') return;
    let cancelled = false;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    (async () => {
      log('E2E_BEGIN');
      await sleep(1500);
      await sendRef.current('', 'start');
      for (let i = 0; i < 40 && !cancelled; i += 1) {
        await sleep(500);
        if (turnsRef.current.some((t) => t.role === 'assistant')) break;
      }
      log(`E2E_OPENING turns=${turnsRef.current.length} phase=${phaseRef.current}`);
      await window.tutorApi.capture('e2e-opening').catch(() => {});
      for (let round = 1; round <= 2; round += 1) {
        await startRef.current();
        log(`E2E_RECORDING round=${round} phase=${phaseRef.current}`);
        await sleep(3000);
        await window.tutorApi.capture(`e2e-recording-r${round}`).catch(() => {});
        await sleep(3000);
        stopRef.current();
        for (let i = 0; i < 90 && !cancelled; i += 1) {
          await sleep(500);
          if (errorRef.current) {
            log(`E2E_ERROR round=${round} ${errorRef.current.slice(0, 120)}`);
            await window.tutorApi.capture(`e2e-error-r${round}`).catch(() => {});
            break;
          }
          const userTurns = turnsRef.current.filter((t) => t.role === 'user').length;
          if (userTurns >= round && phaseRef.current === 'idle') break;
        }
        log(`E2E_ROUND${round} turns=${turnsRef.current.length} phase=${phaseRef.current}`);
        await window.tutorApi.capture(`e2e-round${round}`).catch(() => {});
      }
      const last = turnsRef.current.at(-1);
      log(`E2E_DONE turns=${turnsRef.current.length} phase=${phaseRef.current} last=${(last?.text ?? '').slice(0, 80)}`);
      const chatEl = document.querySelector('.chat') as HTMLElement | null;
      if (chatEl) {
        log(`E2E_SCROLL top=${Math.round(chatEl.scrollTop)} client=${chatEl.clientHeight} height=${chatEl.scrollHeight} atBottom=${chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 8}`);
      }
      setSettingsOpen(true);
      await sleep(1200);
      await window.tutorApi.capture('e2e-settings').catch(() => {});
      setSettingsOpen(false);
      await sleep(400);
      await window.tutorApi.capture('e2e-done').catch(() => {});
      await sleep(2000);
      log('E2E_END');
    })();
    return () => { cancelled = true; };
  }, [log]);

  const endSession = useCallback(async (chooseDir: boolean) => {
    const current = sessionRef.current;
    if (!current) { setNotice('还没有开始会话'); return; }
    stopSpeaking();
    const finished: SessionRecord = { ...current, turns: turnsRef.current, endedAt: new Date().toISOString() };
    try {
      const res = await window.tutorApi.archive(finished, chooseDir);
      if (res.canceled) return;
      if (res.ok) {
        setArchived(true);
        setNotice(`已归档：${res.path}（可继续点左侧换话题开始新一段）`);
      }
      void refreshRecent();
    } catch (err) {
      setError(cleanError(err));
    }
  }, [refreshRecent, stopSpeaking]);

  const resetSession = useCallback(() => {
    stopSpeaking();
    pendingAssessmentRef.current = null;
    setArchived(false);
    setTurns([]);
    setSession(null);
    sessionRef.current = null;
    setStreamText('');
    setError('');
    setNotice('');
    void refreshRecent();
  }, [refreshRecent, stopSpeaking]);

  const saveProfile = useCallback(async (profiles: Profile[], keys: Record<string, string>, activeId?: string) => {
    if (!config) return;
    await window.tutorApi.saveConfig({ profiles, keys, activeProfileId: activeId ?? config.activeProfileId, settings: config.settings });
    const next = await window.tutorApi.getConfig();
    setConfig({ ...next, asrModelDir: next.asrModelDir || config.asrModelDir });
  }, [config]);

  const removeProfile = useCallback(async (id: string) => {
    await window.tutorApi.deleteProfile(id);
    const next = await window.tutorApi.getConfig();
    setConfig({ ...next, asrModelDir: next.asrModelDir || config?.asrModelDir || '' });
  }, [config]);

  const saveSettings = useCallback(async (patch: Partial<AppSettings>) => {
    if (!config) return;
    const settings = { ...config.settings, ...patch };
    await window.tutorApi.saveConfig({ settings });
    setConfig({ ...config, settings });
    if (patch.micDeviceId !== undefined) setDeviceId(patch.micDeviceId);
    if (patch.sttEngine) {
      const warm = await window.tutorApi.warmup(patch.sttEngine === 'auto' ? undefined : patch.sttEngine);
      setNotice(warm.ok ? `识别引擎已切换：${warm.engine}（预热 ${warm.ms} ms）` : `切换失败：${warm.message}`);
      if (warm.ok) setEngineLabel(warm.engine || '');
      const asr = await window.tutorApi.asrStatus();
      setInfo((prev) => (prev ? { ...prev, engines: asr.engines, engine: asr.engine } : prev));
    }
  }, [config]);

  if (!config) return <div className="boot">正在载入…</div>;

  const lastAssistant = [...turns].reverse().find((t) => t.role === 'assistant') ?? null;
  const tutorTurn = lastAssistant?.tutor ?? null;
  const feedbackTurn = lastAssistant && !lastAssistant.tutor ? lastAssistant : null;
  const engineReady = Boolean(info?.engines && info.engine);
  const needsSetup = !config.profiles.some((p) => config.hasKey[p.id]);
  const micQuiet = phase === 'recording' && recSeconds >= 3 && micPeak < 0.002;

  return (
    <main className="app">
      <header className="topbar">
        <div className="brand">English Oral Tutor <span className="ver">v{info?.version ?? '0.1.0'}</span></div>
        <div className="top-actions">
          <select
            value={config.activeProfileId || config.profiles[0]?.id || ''}
            onChange={async (e) => {
              await window.tutorApi.saveConfig({ ...config, activeProfileId: e.target.value });
              setConfig({ ...config, activeProfileId: e.target.value });
            }}
          >
            {config.profiles.length === 0 && <option value="">未配置档位</option>}
            {config.profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name} · {p.model}</option>
            ))}
          </select>
          <span className="pill">{TOPICS.find((t) => t.id === topicId)?.name || '自由聊天'} · {level}</span>
          <span className={`pill ${engineReady ? 'ok' : 'warn'}`}>
            {engineReady ? `识别：${info?.engine}` : '识别模型缺失'}
          </span>
          <button
            className="ghost"
            title="在暗色 / 亮色之间切换"
            onClick={() => void saveSettings({ theme: (config.settings.theme ?? 'dark') === 'dark' ? 'light' : 'dark' })}
          >
            {(config.settings.theme ?? 'dark') === 'dark' ? '亮色模式' : '暗色模式'}
          </button>
          <button className="ghost" title="收起或展开右侧学习反馈" onClick={() => setShowFeedback((v) => !v)}>
            {showFeedback ? '收起反馈' : '显示反馈'}
          </button>
          <button className="ghost" onClick={() => setSettingsOpen((v) => !v)}>{settingsOpen ? '收起设置' : '设置'}</button>
        </div>
      </header>

      {settingsOpen && (
        <SettingsPanel
          config={config}
          info={info}
          devices={devices}
          onSave={saveProfile}
          onDeleteProfile={removeProfile}
          onSaveSettings={saveSettings}
          onRefreshDevices={unlockDevices}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      <div className={`body ${showFeedback ? '' : 'no-feedback'}`}>
        <aside className="sidebar">
          <h3>主题</h3>
          <ul className="topics">
            {TOPICS.map((t) => (
              <li key={t.id}>
                <button
                  className={t.id === topicId ? 'topic active' : 'topic'}
                  disabled={turns.length > 0 && !archived}
                  onClick={() => {
                    if (turns.length > 0) resetSession();
                    setTopicId(t.id);
                  }}
                >
                  <strong>{t.name}</strong>
                  <small>{t.goal}</small>
                </button>
              </li>
            ))}
          </ul>
          {recent.length > 0 && (
            <>
              <h3>最近会话</h3>
              <ul className="recent">
                {recent.map((s) => (
                  <li key={s.id}>
                    <button className="recent-item" onClick={() => void resumeSession(s.id)} title={`${s.turns} 条 · ${s.model}`}>
                      <strong>{s.topic || '未命名'}</strong>
                      <small>
                        {s.level} · {s.turns} 条 · {new Date(s.startedAt || Date.now()).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                      </small>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <h3>设置</h3>
          <label className="field">
            模式
            <select value={mode} disabled={turns.length > 0 && !archived} onChange={(e) => setMode(e.target.value as Mode)}>
              {MODES.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </label>
          {mode === 'interview' && (
            <label className="field">
              面试岗位
              <input value={interviewRole} disabled={turns.length > 0 && !archived} onChange={(e) => setInterviewRole(e.target.value)} />
            </label>
          )}
          <label className="field">
            难度
            <select value={level} onChange={(e) => setLevel(e.target.value as Level)}>
              {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </label>
          <label className="field">
            麦克风
            <select
              value={deviceId}
              onChange={(e) => void saveSettings({ micDeviceId: e.target.value })}
            >
              <option value="">系统默认</option>
              {devices.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>{d.label || `麦克风 ${i + 1}`}</option>
              ))}
            </select>
          </label>
          <div className="sidebar-actions">
            <button className="primary" disabled={phase !== 'idle'} onClick={() => { resetSession(); void send('', 'start'); }}>
              开始/重开
            </button>
            <button className="ghost" disabled={!turns.length} onClick={() => void endSession(false)}>结束并归档</button>
            <button className="ghost" disabled={!turns.length} onClick={() => void endSession(true)}>归档到…</button>
          </div>
        </aside>

        <section className="chat" aria-live="polite" ref={chatRef}>
          {turns.length === 0 && !streamText && (
            <div className="empty">
              {needsSetup ? (
                <>
                  <h2>先填一个 API 档位</h2>
                  <p>用官方接口或中转站都行（Base URL + 模型 + Key），Key 由系统加密保存在本机。</p>
                  <button className="primary" onClick={() => setSettingsOpen(true)}>打开设置填写</button>
                  <p className="hint">填好后点左侧「开始/重开」，AI 会先开口。</p>
                </>
              ) : (
                <>
                  <h2>{TOPICS.find((t) => t.id === topicId)?.name}</h2>
                  <p>{TOPICS.find((t) => t.id === topicId)?.goal}</p>
                  <p className="hint">点左侧「开始/重开」，AI 会先开口；然后点「开始录音」，说完点「结束并发送」。</p>
                </>
              )}
            </div>
          )}
          {turns.map((turn) => {
            const blocks = turn.tutor?.speech ?? [];
            const shownCount = revealed[turn.id] ?? blocks.length;
            const isActive = (index: number) => Boolean(speaking && speaking.turnId === turn.id && speaking.index === index);
            return (
              <article key={turn.id} className={`bubble ${turn.role}`}>
                <div className="who">{turn.role === 'user' ? '我' : 'AI 老师'}</div>
                {turn.role === 'assistant' && blocks.length > 0 ? (
                  shownCount === 0 ? (
                    <p className="en muted">正在准备语音…</p>
                  ) : (
                  <div className="blocks">
                    {blocks.slice(0, shownCount).map((block, index) => (
                      <p
                        key={`${turn.id}-${index}`}
                        className={`block ${block.lang} ${isActive(index) ? 'active' : ''}`}
                        title="点这句从这里开始读"
                        onClick={() => void playBlocks(turn.id, blocks, index)}
                      >
                        <span className={`lang-tag ${block.lang}`}>{block.lang === 'zh' ? '中' : block.lang === 'mixed' ? '混' : 'EN'}</span>
                        {block.text}
                      </p>
                    ))}
                  </div>
                  )
                ) : (
                  <p className="en">{turn.editedText || turn.text}</p>
                )}
                {turn.role === 'user' && turn.lang !== 'en' && turn.translation && (
                  <p className="zh">{turn.translation}</p>
                )}
                {turn.role === 'user' && turn.acoustic && (
                  <p className="zh small">
                    发音线索：语速约 {turn.acoustic.wordsPerMinute} 词/分
                    {turn.acoustic.longPauses ? ` · 长停顿 ${turn.acoustic.longPauses} 次` : ''}
                    {turn.acoustic.diffs && turn.acoustic.diffs.length > 0
                      ? ` · 另一识别引擎不一致：${turn.acoustic.diffs.slice(0, 3).map((d) => `${d.primary || '∅'}→${d.alternative || '∅'}`).join('、')}`
                      : ''}
                  </p>
                )}
                {turn.role === 'assistant' && turn.tutor && (
                  <>
                    <p className="zh">{turn.tutor.assistantZh}</p>
                    {turn.tutor.practice.stage !== 'conversation' && turn.tutor.practice.target && (
                      <p className="practice">跟读练习：{turn.tutor.practice.target}</p>
                    )}
                    <div className="bubble-actions">
                      <button className="link" onClick={() => void playBlocks(turn.id, blocks, 0)}>重听</button>
                    </div>
                  </>
                )}
              </article>
            );
          })}
          {phase === 'thinking' && (
            <article className="bubble assistant streaming">
              <div className="who">AI 老师 · 生成中</div>
              <p className="en muted">正在按回合协议生成这一轮…</p>
            </article>
          )}
          {error && <p className="error" role="alert">{error}</p>}
          {notice && <p className="notice">{notice}</p>}
        </section>

        <aside className="feedback" hidden={!showFeedback}>
          <div className="pron-panel">
            <h3>发音练习（跟读）</h3>
            <p className="muted small">选一组最小对立词，先听示范，再点「跟读并检查」。只做本地音素对齐，不给分数。</p>
            <label className="field">词对
              <select value={pairId} onChange={(e) => setPairId(e.target.value)}>
                {PRON_PAIRS.map((p) => <option key={p.id} value={p.id}>{p.a} / {p.b}（{p.focus}）</option>)}
              </select>
            </label>
            <div className="settings-actions" style={{ marginTop: 8 }}>
              <button className="ghost small" onClick={() => void playPairDemo(currentPair)}>听示范</button>
              <button
                className="ghost small"
                disabled={phase === 'recording' || phase === 'thinking' || phase === 'transcribing'}
                onClick={() => void startAssessRecord(`${currentPair.a} ${currentPair.b}`, [currentPair.a, currentPair.b])}
              >跟读并检查</button>
              {assessState.audioUrl && (
                <button className="ghost small" onClick={() => { const a = new Audio(assessState.audioUrl); void a.play().catch(() => {}); }}>重听我的录音</button>
              )}
            </div>
            {phonemeInfo && !phonemeInfo.available && <p className="muted small">{phonemeInfo.message}</p>}
            {assessState.message && <p className="muted small">{assessState.message}</p>}
            {assessState.busy && <p className="muted small">正在对齐音素…</p>}
            {assessState.result && (
              <div className="pron-result">
                {assessState.result.status === 'evaluated' ? (
                  assessState.result.evidence.length ? (
                    <ul className="tips">
                      {assessState.result.evidence.map((e) => (
                        <li key={e.id}>建议复核 {e.word} 的 /{e.expectedPhone}/ 与 /{e.competingPhone}/ 区分（约 {e.startSec.toFixed(2)}–{e.endSec.toFixed(2)} s）。</li>
                      ))}
                    </ul>
                  ) : <p className="muted small">没有发现达到阈值的音素差异。</p>
                ) : assessState.result.status === 'research_only' ? (
                  <p className="muted small">已录到你的跟读。发音评估还在校准阶段，本次只显示参考音素与示范，不判断对错；可以再听一次示范重读。</p>
                ) : assessState.result.status === 'candidate' ? (
                  <p className="muted small">已录到你的跟读，但识别文本和目标词不完全一致（{assessState.result.content === 'translit' ? '中文转写' : '词数近似'}）。请按示范再读一遍，或把两个词分开、放慢一点读。</p>
                ) : (
                  <p className="muted small">{assessState.result.reason || '本次没有可用的发音评估结果'}</p>
                )}
                {assessState.result.reference?.phones?.length ? (
                  <p className="muted small">参考音素：{assessState.result.reference.phones.map((p) => `${p.word} [${p.token}]`).join(' · ')}</p>
                ) : null}
              </div>
            )}
          </div>

          <h3>本轮反馈</h3>
          {!tutorTurn && !feedbackTurn && <p className="muted">完成一轮对话后显示纠错、跟读练习与发音参考。</p>}
          {(tutorTurn || feedbackTurn) && (
            <>
              {tutorTurn?.analysisZh && (
                <>
                  <h4>句子分析</h4>
                  <p className="hint">{tutorTurn.analysisZh}</p>
                </>
              )}
              <h4>纠错</h4>
              {tutorTurn ? (
                tutorTurn.corrections.length ? (
                  <ul className="corrections">
                    {tutorTurn.corrections.map((c, i) => (
                      <li key={i}>
                        <div className="orig">{c.original}</div>
                        <div className="rev">{c.improved}</div>
                        <div className="why">{c.reasonZh}</div>
                      </li>
                    ))}
                  </ul>
                ) : <p className="muted">本轮没有需要纠正的表达。</p>
              ) : feedbackTurn?.feedback?.corrections?.length ? (
                <ul className="corrections">
                  {feedbackTurn.feedback.corrections.map((c, i) => (
                    <li key={i}>
                      <div className="orig">{c.original}</div>
                      <div className="rev">{c.revised}</div>
                      <div className="why">{c.reasonZh}</div>
                    </li>
                  ))}
                </ul>
              ) : <p className="muted">本轮没有需要纠正的表达。</p>}

              {tutorTurn?.upgrades?.length ? (
                <>
                  <h4>更地道的说法</h4>
                  <ul className="corrections">
                    {tutorTurn.upgrades.map((u, i) => (
                      <li key={i}>
                        {u.original && <div className="orig">{u.original}</div>}
                        <div className="rev">{u.better}</div>
                        {u.whyZh && <div className="why">{u.whyZh}</div>}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}

              <h4>跟读练习</h4>
              {tutorTurn && tutorTurn.practice.stage !== 'conversation' && tutorTurn.practice.target ? (
                <p className="hint">{tutorTurn.practice.target}</p>
              ) : <p className="muted">—</p>}

              <h4>发音参考</h4>
              {tutorTurn?.pronunciation.length ? (
                <ul className="tips">
                  {tutorTurn.pronunciation.map((t, i) => (
                    <li key={i}><strong>{t.word}</strong> {t.tip}</li>
                  ))}
                </ul>
              ) : feedbackTurn?.feedback?.pronunciationTips?.length ? (
                <ul className="tips">
                  {feedbackTurn.feedback.pronunciationTips.map((t, i) => (
                    <li key={i}><strong>{t.word}</strong> {t.tipZh}</li>
                  ))}
                </ul>
              ) : <p className="muted">仅参考，不做声学评分。</p>}

              {tutorTurn?.expressions?.length ? (
                <>
                  <h4>词搭与表达拓展</h4>
                  <ul className="vocab">
                    {tutorTurn.expressions.map((e, i) => (
                      <li key={i}>
                        <span>{e.phrase}</span>
                        {e.meaningZh && <em>{e.meaningZh}</em>}
                        {e.example && <span className="muted small">{e.example}</span>}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}

              {tutorTurn?.userEn && (
                <>
                  <h4>你这句的英文</h4>
                  <p className="muted small">{tutorTurn.userEn}</p>
                </>
              )}
            </>
          )}
        </aside>
      </div>

      <footer className="controls">
        <div className="record-area">
          <button
            className={phase === 'recording' ? 'record stop' : 'record'}
            disabled={phase === 'thinking' || phase === 'transcribing'}
            onClick={() => (phase === 'recording' ? stopRecording() : void startRecording())}
          >
            {phase === 'recording' ? `结束并发送 · ${recSeconds}s` : '开始录音'}
          </button>
          {phase === 'recording' && <button className="ghost" onClick={cancelRecording}>取消录音</button>}
          {phase === 'speaking' && <button className="ghost" onClick={stopSpeaking}>停止播放</button>}
          {canRetry && phase === 'idle' && <button className="ghost" onClick={() => void retryTranscribe()}>重试识别</button>}
          <div className={`meter ${phase === 'recording' ? 'live' : ''}`} title="麦克风输入电平">
            <div className="meter-fill" style={{ width: `${Math.min(100, Math.round(Math.sqrt(micLevel) * 140))}%` }} />
          </div>
          <span className="phase">
            {phaseLabel(phase)}
            {phase === 'speaking' && speaking && ` · 第 ${speaking.index + 1} 句`}
            {phase === 'recording' && ` · 峰值 ${micPeak.toFixed(3)}`}
            {phase === 'transcribing' && asrMs ? ` · 上次 ${(asrMs / 1000).toFixed(1)}s` : ''}
          </span>
          {micQuiet && <span className="warn small">没有检测到声音，检查麦克风</span>}
          {phase === 'recording' && !micQuiet && micPeak < 0.01 && recSeconds >= 3 && (
            <span className="warn small">电平偏低，靠近麦克风说</span>
          )}
        </div>
        <div className="text-fallback">
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="也可以直接打字（中英均可），回车发送"
            onKeyDown={(e) => { if (e.key === 'Enter' && draft.trim()) { void send(draft, 'reply'); setDraft(''); } }}
            disabled={phase === 'thinking'}
          />
          <button className="ghost" disabled={!draft.trim() || phase === 'thinking'} onClick={() => { void send(draft, 'reply'); setDraft(''); }}>发送</button>
          <button className="ghost" disabled={!session || phase === 'thinking'} onClick={() => void send('', 'help')}>不会说</button>
          <button className="ghost" disabled={!session || phase === 'thinking'} onClick={() => void send('', 'continue')}>老师继续</button>
          <button className="ghost" disabled={phase !== 'thinking'} onClick={() => void window.tutorApi.cancel()}>取消</button>
        </div>
      </footer>
    </main>
  );
}

function phaseLabel(phase: Phase): string {
  switch (phase) {
    case 'recording': return '正在录音';
    case 'transcribing': return '正在识别';
    case 'thinking': return '正在生成回复';
    case 'speaking': return '正在朗读';
    default: return '就绪';
  }
}

function SettingsPanel(props: {
  config: ConfigState;
  info: { version: string; engines: Record<string, EngineState>; engine: string; asrModelDir: string; encryption: boolean; userData: string } | null;
  devices: MediaDeviceInfo[];
  onSave: (profiles: Profile[], keys: Record<string, string>, activeId?: string) => Promise<void>;
  onDeleteProfile: (id: string) => Promise<void>;
  onSaveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  onRefreshDevices: () => Promise<void>;
  onClose: () => void;
}) {
  const { config, info, devices, onSave, onDeleteProfile, onSaveSettings, onRefreshDevices, onClose } = props;
  const [editingId, setEditingId] = useState<string>(config.profiles[0]?.id ?? '');
  const editing = config.profiles.find((p) => p.id === editingId);
  const [form, setForm] = useState(() => blankForm(editing));
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState('');
  const [saving, setSaving] = useState(false);
  const [remoteModels, setRemoteModels] = useState<string[]>([]);
  const [modelMsg, setModelMsg] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [tts, setTts] = useState<{ engine: string; ready: boolean; dir: string; versions?: string[]; model?: string; matchaReady?: boolean; zhVoices?: { id: string; label: string; multi: boolean; maxSid: number; ready: boolean }[] } | null>(null);
  const [ttsResult, setTtsResult] = useState('');
  const [voices, setVoices] = useState<{ id: string; voice: string; label: string }[]>([]);
  const [models, setModels] = useState<{
    modelsRoot: string;
    asr: { id: string; label: string; dir: string; missing: string[]; ok: boolean; mb: number }[];
    kokoro: { dir: string; ok: boolean; mb: number };
    voices: { id: string; voice: string; label: string; dir: string; mb: number; ok: boolean }[];
  } | null>(null);
  const [modelNotice, setModelNotice] = useState('');
  const [importing, setImporting] = useState('');
  const [gsv, setGsv] = useState<{
    gpu: { cuda: boolean; name?: string; memory?: string; reason?: string };
    home: string;
    python: string;
    port: number;
    running: boolean;
    ready: boolean;
    url: string;
    recentLog: string[];
  } | null>(null);
  const [gsvBusy, setGsvBusy] = useState('');
  const [gsvMsg, setGsvMsg] = useState('');
  const [env, setEnv] = useState<{
    modelsRoot: string;
    node: string;
    asr: Record<string, { ready: boolean; mb: number }>;
    tts: { id: string; label: string; mb: number }[];
  } | null>(null);
  const [tab, setTab] = useState<'api' | 'chat' | 'en' | 'zh' | 'perf' | 'models'>('api');
  const [perf, setPerf] = useState<Awaited<ReturnType<typeof window.tutorApi.perfInfo>> | null>(null);
  const [perfBusy, setPerfBusy] = useState('');

  const loadPerf = useCallback(async () => {
    try { setPerf(await window.tutorApi.perfInfo()); } catch { /* 读取失败不影响其他设置 */ }
  }, []);

  useEffect(() => {
    if (tab === 'perf') void loadPerf();
  }, [tab, loadPerf]);

  const audition = useCallback(async (text: string, lang: 'en' | 'zh') => {
    setTtsResult('正在合成…');
    try {
      const zhSpeed = Number(config.settings.ttsRateZh ?? 0.85);
      const res = await window.tutorApi.say({
        text,
        lang,
        speed: lang === 'zh' ? zhSpeed : Number(config.settings.ttsRate ?? 0.95),
        zhSpeed,
      });
      if (res.ok && res.wav) {
        const binary = atob(res.wav);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
        const audio = new Audio(url);
        audio.onended = () => URL.revokeObjectURL(url);
        void audio.play().catch(() => {});
        setTtsResult(`合成成功：${res.engine}${res.voice ? ` · ${res.voice}` : ''}，${res.ms} ms，${Number(res.seconds || 0).toFixed(2)} s${res.cached ? '（缓存命中）' : ''}${res.degraded ? `（HTTP 引擎失败已回退：${res.degraded}）` : ''}`);
      } else {
        setTtsResult(`本地朗读不可用：${res.message || '未知原因'}`);
      }
    } catch (error) {
      setTtsResult(cleanError(error));
    }
  }, [config]);

  // 让"tsc --noUnusedLocals"式的静态检查不抱怨：tts 状态在当前面板中仍用于 Kokoro 版本检测。
  void tts;


  useEffect(() => {
    void window.tutorApi.ttsStatus().then((s) => setTts({ engine: s.engine, ready: s.ready, dir: s.dir, versions: s.kokoro?.versions, model: s.kokoro?.model, matchaReady: Boolean(s.matcha?.ready), zhVoices: s.zhVoices })).catch(() => {});
    void window.tutorApi.ttsVoices().then((r) => setVoices(r.voices)).catch(() => {});
    void window.tutorApi.envCheck().then(setEnv).catch(() => {});
    void window.tutorApi.modelsCheck().then(setModels).catch(() => {});
    void window.tutorApi.gsvStatus().then(setGsv).catch(() => {});
  }, []);

  const refreshGsv = async () => {
    try { setGsv(await window.tutorApi.gsvStatus()); } catch { /* 检测失败不影响其他设置 */ }
  };

  const startGsv = async () => {
    setGsvBusy('start');
    setGsvMsg('正在启动 GPT-SoVITS 服务（首次加载模型可能 1–3 分钟）…');
    try {
      const res = await window.tutorApi.gsvStart();
      if (res.ok && res.url) {
        await onSaveSettings({ ttsEngine: 'http', ttsHttpUrl: res.url, ttsHttpMode: 'gsv' });
        setGsvMsg(`服务已就绪：${res.url}，朗读引擎已切到本地 HTTP 引擎`);
      } else {
        setGsvMsg(res.message || '启动失败');
      }
      await refreshGsv();
    } finally {
      setGsvBusy('');
    }
  };

  const stopGsv = async () => {
    setGsvBusy('stop');
    try {
      await window.tutorApi.gsvStop();
      setGsvMsg('已停止 GPT-SoVITS 服务；朗读引擎请自行切回 piper 或自动');
      await refreshGsv();
    } finally {
      setGsvBusy('');
    }
  };

  const refreshModels = async () => {
    try {
      const [list, v] = await Promise.all([window.tutorApi.modelsCheck(), window.tutorApi.ttsVoices()]);
      setModels(list);
      setVoices(v.voices);
    } catch { /* 检查失败不影响其他设置 */ }
  };

  const importModel = async (kind: 'asr' | 'voice', id?: string) => {
    setImporting(kind === 'voice' ? 'voice' : String(id));
    setModelNotice('正在导入，请稍候…');
    try {
      const res = await window.tutorApi.modelsImport({ kind, id });
      if (res.canceled) { setModelNotice(''); return; }
      if (res.ok) setModelNotice(`已导入到 ${res.name}（${res.dest}）`);
      else setModelNotice(res.message || '导入失败');
      await refreshModels();
    } catch (error) {
      setModelNotice(cleanError(error));
    } finally {
      setImporting('');
    }
  };

  const selectProfile = (id: string) => {
    setEditingId(id);
    setResult('');
    setRemoteModels([]);
    setModelMsg('');
    setForm(blankForm(config.profiles.find((p) => p.id === id)));
  };

  const parseJsonObject = (text: string, label: string): Record<string, unknown> | undefined => {
    if (!text.trim()) return undefined;
    let value: unknown;
    try { value = JSON.parse(text); } catch (error) { throw new Error(`${label}不是合法 JSON：${cleanError(error)}`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是 JSON 对象，例如 {"top_p":0.9}`);
    return value as Record<string, unknown>;
  };

  let extraBody: Record<string, unknown> | undefined;
  let extraHeaders: Record<string, unknown> | undefined;
  try { extraBody = parseJsonObject(form.extraBody, '额外请求参数'); } catch { extraBody = undefined; }
  try { extraHeaders = parseJsonObject(form.extraHeaders, '额外请求头'); } catch { extraHeaders = undefined; }

  const profile: Profile = {
    id: form.id || `p_${Date.now().toString(36)}`,
    name: form.name.trim() || '未命名档位',
    protocol: 'openai-chat',
    baseUrl: form.baseUrl.trim(),
    model: form.model.trim(),
    endpointMode: form.endpointMode,
    keyRef: `cred://${form.id || 'new'}`,
    stream: true,
    ...(extraBody ? { extraBody } : {}),
    ...(extraHeaders ? { extraHeaders: extraHeaders as Record<string, string> } : {}),
  };
  const isNew = !form.id;

  const qwen3 = info?.engines?.qwen3;
  const parakeet = info?.engines?.parakeet;

  return (
    <div className="settings-backdrop" onClick={onClose}>
      <section className="settings-page" role="dialog" aria-modal="true" aria-label="设置" onClick={(e) => e.stopPropagation()}>
        <header className="settings-page-head">
          <div>
            <div className="settings-title">设置</div>
            <div className="muted small">改动即时生效；Esc 或右上角关闭</div>
          </div>
          <button className="ghost" onClick={onClose}>关闭</button>
        </header>
        <nav className="settings-tabs" role="tablist">
          {([['api', 'API 档位'], ['chat', '对话'], ['en', '英文语音'], ['zh', '中文语音'], ['perf', '性能'], ['models', '模型管理']] as const).map(([id, label]) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              className={`settings-tab ${tab === id ? 'active' : ''}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="settings-tab-body">
          {tab === 'api' && (
            <div className="settings-columns">
              <div className="profile-list">
                <div className="profile-list-head">
                  <span className="group-label">档位</span>
                  <button className="link" onClick={() => { setEditingId(''); setForm(blankForm()); setResult(''); }}>+ 新增</button>
                </div>
                {config.profiles.length === 0 && <p className="muted small">还没有档位，点右上「+ 新增」填一个。</p>}
                {config.profiles.map((p) => (
                  <button
                    key={p.id}
                    className={`profile-item ${p.id === form.id ? 'active' : ''}`}
                    onClick={() => selectProfile(p.id)}
                  >
                    <span className="profile-name">
                      {config.activeProfileId === p.id ? '● ' : ''}{p.name}
                    </span>
                    <span className="profile-meta">{p.model}</span>
                    <span className={`badge ${config.hasKey[p.id] ? 'ok' : 'warn'}`}>{config.hasKey[p.id] ? 'Key 已存' : '缺 Key'}</span>
                  </button>
                ))}
                <p className="muted small">● 为当前使用档位；顶部下拉框可随时切换。</p>
              </div>

              <div className="settings-grid">
                <div className="preset-row">
                  <span className="muted small">快速填充：</span>
                  <button className="ghost small" onClick={() => setForm({ ...form, name: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', endpointMode: 'base' })}>DeepSeek</button>
                  <button className="ghost small" onClick={() => setForm({ ...form, name: 'OpenAI 兼容中转', baseUrl: 'https://example.com/v1', model: 'gpt-4o-mini', endpointMode: 'base' })}>中转站</button>
                </div>

                <label className="field">名称<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="例如：DeepSeek 官方 / 某中转" /></label>
                <label className="field">Base URL<input value={form.baseUrl} onChange={(e) => setForm({ ...form, baseUrl: e.target.value })} placeholder="https://api.deepseek.com/v1" /></label>
                <label className="field">模型<input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="deepseek-flash" /></label>
                <label className="field">端点模式
                  <select value={form.endpointMode} onChange={(e) => setForm({ ...form, endpointMode: e.target.value as 'base' | 'full' })}>
                    <option value="base">Base URL（自动补 /chat/completions）</option>
                    <option value="full">完整端点（含 /chat/completions）</option>
                  </select>
                </label>
                <label className="field">API Key
                  <input
                    type="password"
                    autoComplete="off"
                    value={form.key}
                    onChange={(e) => setForm({ ...form, key: e.target.value })}
                    placeholder={config.hasKey[profile.id] ? '已保存（留空则不修改）' : 'sk-...'}
                  />
                </label>

                <label className="field">模型列表
                  <div className="inline-row">
                    <button className="ghost small" disabled={fetchingModels || !form.baseUrl} onClick={async () => {
                      setFetchingModels(true); setModelMsg('正在向 Base URL 请求 /models …');
                      try {
                        const res = await window.tutorApi.listModels({ profile, key: form.key || undefined });
                        if (res.ok && res.models) {
                          setRemoteModels(res.models);
                          setModelMsg(res.models.length ? `获取到 ${res.models.length} 个模型（HTTP ${res.status}，${res.ms} ms），可在右侧下拉选择` : '接口可用但没有返回模型名，请手填');
                        } else {
                          setRemoteModels([]);
                          setModelMsg(res.message || '获取模型列表失败');
                        }
                      } catch (error) { setRemoteModels([]); setModelMsg(cleanError(error)); }
                      setFetchingModels(false);
                    }}>{fetchingModels ? '获取中…' : '获取模型列表'}</button>
                    {remoteModels.length > 0 && (
                      <select value="" onChange={(e) => { if (e.target.value) { setForm({ ...form, model: e.target.value }); setModelMsg(`已选择 ${e.target.value}`); } }}>
                        <option value="">从 {remoteModels.length} 个模型中选…</option>
                        {remoteModels.map((m) => <option key={m} value={m}>{m}</option>)}
                      </select>
                    )}
                  </div>
                </label>
                {modelMsg && <p className="result">{modelMsg}</p>}

                <label className="field">额外请求参数（JSON，可选）
                  <textarea
                    rows={2}
                    value={form.extraBody}
                    onChange={(e) => setForm({ ...form, extraBody: e.target.value })}
                    placeholder='如 {"top_p": 0.9}，合并到每次请求体'
                  />
                </label>
                <label className="field">额外请求头（JSON，可选）
                  <textarea
                    rows={2}
                    value={form.extraHeaders}
                    onChange={(e) => setForm({ ...form, extraHeaders: e.target.value })}
                    placeholder='如 {"X-Title": "EnglishTutor"}'
                  />
                </label>

                <div className="settings-actions">
                  <button className="ghost" disabled={testing || !form.baseUrl || !form.model} onClick={async () => {
                    try { parseJsonObject(form.extraBody, '额外请求参数'); parseJsonObject(form.extraHeaders, '额外请求头'); } catch (e) { setResult(cleanError(e)); return; }
                    setTesting(true); setResult('正在测试…');
                    const res = await window.tutorApi.testProfile({ profile, key: form.key || undefined });
                    setResult(res.ok ? `可用（HTTP ${res.status}，${res.ms} ms）：${res.sample ?? ''}` : `不可用：${res.message}`);
                    setTesting(false);
                  }}>测试连接</button>
                  <button className="primary" disabled={saving || !form.baseUrl || !form.model} onClick={async () => {
                    try { parseJsonObject(form.extraBody, '额外请求参数'); parseJsonObject(form.extraHeaders, '额外请求头'); } catch (e) { setResult(cleanError(e)); return; }
                    setSaving(true);
                    const others = config.profiles.filter((p) => p.id !== profile.id);
                    // 保留 JSON 里手写的未知字段，只覆盖界面里可编辑的项。
                    const merged = { ...(config.profiles.find((p) => p.id === profile.id) || {}), ...profile };
                    await onSave([...others, merged as Profile], form.key ? { [profile.id]: form.key } : {}, profile.id);
                    setSaving(false);
                    setEditingId(profile.id);
                    setForm((prev) => ({ ...prev, id: profile.id }));
                    setResult('已保存，并设为当前档位');
                  }}>{isNew ? '保存为新档位' : '保存'}</button>
                  {!isNew && (
                    <button className="ghost danger" disabled={saving} onClick={async () => {
                      if (!window.confirm(`删除档位「${form.name}」？密钥也会一并删除。`)) return;
                      await onDeleteProfile(profile.id);
                      setEditingId('');
                      setForm(blankForm());
                      setResult('已删除');
                    }}>删除档位</button>
                  )}
                  <button className="ghost" onClick={() => void window.tutorApi.openConfig().then((r) => setResult(r.ok ? `已打开 config.json：${r.path || ''}` : (r.message || '打开失败')))}>打开 config.json（自定义）</button>
                </div>
                {result && <p className="result">{result}</p>}
                <p className="muted small">
                  Key 经系统加密保存在本机，不写入配置文件、日志与归档。每个回合会绑定当前档位快照，切换档位不影响历史。
                </p>
                <p className="muted small">
                  本轮发送给 LLM 的内容：转写文字 + 对话上下文 + 教学反馈；不发送音频、录音或 Key。
                </p>
              </div>
            </div>
          )}

          {tab === 'chat' && (
            <div className="settings-grid">
              <label className="field">讲解语言
                <select value={config.settings.replyLang} onChange={(e) => void onSaveSettings({ replyLang: e.target.value as AppSettings['replyLang'] })}>
                  <option value="en">英语为主（卡壳时给中文提示）</option>
                  <option value="bilingual">双语（每轮英文 + 一句中文）</option>
                  <option value="zh">中文为主（英文句子照样给）</option>
                </select>
              </label>
              <label className="field">识别引擎
                <select value={config.settings.sttEngine} onChange={(e) => void onSaveSettings({ sttEngine: e.target.value as AppSettings['sttEngine'] })}>
                  <option value="auto">自动（有 qwen3 用 qwen3）</option>
                  <option value="qwen3">qwen3（中英混说）</option>
                  <option value="parakeet">parakeet（纯英语）</option>
                </select>
              </label>
              <label className="field">麦克风
                <select value={config.settings.micDeviceId} onChange={(e) => void onSaveSettings({ micDeviceId: e.target.value })}>
                  <option value="">系统默认</option>
                  {devices.map((d, i) => (
                    <option key={d.deviceId || i} value={d.deviceId}>{d.label || `麦克风 ${i + 1}`}</option>
                  ))}
                </select>
              </label>
              <label className="field">外观
                <select value={config.settings.theme ?? 'dark'} onChange={(e) => void onSaveSettings({ theme: e.target.value as AppSettings['theme'] })}>
                  <option value="dark">暗色（默认）</option>
                  <option value="light">亮色</option>
                </select>
              </label>
              <label className="field">自动滚动到最新句子
                <select value={config.settings.autoScroll === false ? 'off' : 'on'} onChange={(e) => void onSaveSettings({ autoScroll: e.target.value === 'on' })}>
                  <option value="on">开启（新句子自动滚到底）</option>
                  <option value="off">关闭（自己拖动）</option>
                </select>
              </label>
              <label className="field">教学强度
                <select value={config.settings.teachingIntensity ?? 'rich'} onChange={(e) => void onSaveSettings({ teachingIntensity: e.target.value as AppSettings['teachingIntensity'] })}>
                  <option value="rich">强化教学（默认）</option>
                  <option value="balanced">平衡</option>
                  <option value="light">轻量（少说多聊）</option>
                </select>
              </label>
              <label className="field">单次录音上限（秒，0 = 不限制）
                <input
                  type="number"
                  min={0}
                  max={600}
                  step={5}
                  value={config.settings.recordLimitSec ?? 90}
                  onChange={(e) => void onSaveSettings({ recordLimitSec: Math.max(0, Math.min(600, Number(e.target.value) || 0)) })}
                />
              </label>
              <label className="field">保存原始录音（调试用）
                <select value={config.settings.keepRecordings ? 'on' : 'off'} onChange={(e) => void onSaveSettings({ keepRecordings: e.target.value === 'on' })}>
                  <option value="off">不保存（默认）</option>
                  <option value="on">保存到本地调试目录</option>
                </select>
              </label>
              <div className="settings-actions">
                <button className="ghost" onClick={() => void onRefreshDevices()}>刷新麦克风设备</button>
              </div>
              <p className="muted small">
                教学强度：强化 = 3–5 句（句子分析 + 更地道说法 + 词搭拓展 + 追问）；平衡 = 2–3 句；轻量 = 1–2 句。
              </p>
              <p className="muted small">
                识别：qwen3 {qwen3?.ready ? '就绪' : '缺失'}；parakeet {parakeet?.ready ? '就绪' : '缺失'}。
                录音上限 {Number(config.settings.recordLimitSec ?? 90) > 0 ? `${Number(config.settings.recordLimitSec ?? 90)} 秒` : '不限'}；录音、识别、等待回复、准备音频、播放会在底部状态栏显示。
              </p>
            </div>
          )}

          {tab === 'en' && (
            <div className="settings-grid">
              <div className="voice-card">
                <div className="voice-card-title">英文语音</div>
                <p className="muted small">
                  当前：{config.settings.ttsEngine === 'kokoro' ? `Kokoro ${config.settings.kokoroModel} · sid ${config.settings.kokoroSid}` : config.settings.ttsEngine === 'piper' ? `piper · ${config.settings.ttsVoice || voices[0]?.label || '默认音色'}` : config.settings.ttsEngine === 'melotts' ? 'MeloTTS zh_en' : config.settings.ttsEngine === 'matcha' ? '统一双语 Matcha zh-en（实验）' : config.settings.ttsEngine === 'http' ? '本地 HTTP 引擎' : '系统语音'}
                </p>
              </div>
              <label className="field">英文朗读引擎
                <select value={config.settings.ttsEngine} onChange={(e) => void onSaveSettings({ ttsEngine: e.target.value as AppSettings['ttsEngine'] })}>
                  <option value="auto">自动（有 Kokoro 用 Kokoro，否则 piper）</option>
                  <option value="kokoro">Kokoro（CPU，82M，更自然）</option>
                  <option value="piper">piper（CPU，轻量；低配英文可选）</option>
                  <option value="melotts">MeloTTS zh_en（实测较慢，仅备选）</option>
                  <option value="matcha">统一双语 · 同一音色（Matcha）{tts?.matchaReady ? '' : ' — 未安装'}</option>
                  <option value="http">本地 HTTP 引擎（GPT-SoVITS / 兼容服务）</option>
                  <option value="system">系统语音</option>
                </select>
              </label>
              {config.settings.ttsEngine === 'kokoro' && (
                <>
                  <label className="field">Kokoro 模型版本
                    <select
                      value={config.settings.kokoroModel}
                      onChange={(e) => void onSaveSettings({ kokoroModel: e.target.value as AppSettings['kokoroModel'] })}
                    >
                      <option value="v1_0">v1.0（54 音色，英文成熟）</option>
                      <option value="v1_1">v1.1-zh（103 音色，中文更强）{tts?.versions?.includes('v1_1') ? '' : ' — 未安装'}</option>
                    </select>
                  </label>
                  <label className="field">英文音色（Kokoro sid，0–102）
                    <input
                      type="number"
                      min={0}
                      max={102}
                      value={config.settings.kokoroSid}
                      onChange={(e) => void onSaveSettings({ kokoroSid: Math.max(0, Math.min(102, Number(e.target.value) || 0)) })}
                    />
                  </label>
                </>
              )}
              {config.settings.ttsEngine === 'piper' && (
                <label className="field">piper 英文音色
                  <select value={config.settings.ttsVoice} onChange={(e) => void onSaveSettings({ ttsVoice: e.target.value })}>
                    <option value="">默认（{voices[0]?.label || '未安装'}）</option>
                    {voices.map((v) => (
                      <option key={v.id} value={v.id}>{v.label}</option>
                    ))}
                  </select>
                </label>
              )}
              <label className="field">英文语速（{Number(config.settings.ttsRate).toFixed(2)}x）
                <input
                  type="range"
                  min="0.7"
                  max="1.2"
                  step="0.05"
                  value={config.settings.ttsRate}
                  onChange={(e) => void onSaveSettings({ ttsRate: Number(e.target.value) })}
                />
              </label>
              <div className="settings-actions">
                <button className="ghost" onClick={() => void audition('Hi, let us practise speaking English together.', 'en')}>试听英文</button>
              </div>

              {config.settings.ttsEngine === 'http' && (
                <details className="adv-group" open>
                  <summary>本地 HTTP 引擎（GPU 机器上的 GPT-SoVITS / MamboTTS）</summary>
                  <div className="model-block">
                    <div className="settings-actions">
                      <button className="ghost small" onClick={() => void onSaveSettings({ ttsHttpUrl: 'http://127.0.0.1:9880', ttsHttpMode: 'gsv1' })}>
                        填入 MamboTTS / GPT-SoVITS 默认地址
                      </button>
                    </div>
                    <label className="field">本地 TTS 地址
                      <input
                        value={config.settings.ttsHttpUrl}
                        onChange={(e) => void onSaveSettings({ ttsHttpUrl: e.target.value })}
                        placeholder="http://127.0.0.1:9880"
                      />
                    </label>
                    <label className="field">接口类型
                      <select
                        value={config.settings.ttsHttpMode}
                        onChange={(e) => void onSaveSettings({ ttsHttpMode: e.target.value as AppSettings['ttsHttpMode'] })}
                      >
                        <option value="gsv">GPT-SoVITS api_v2（POST /tts）</option>
                        <option value="gsv1">GPT-SoVITS api.py v1（POST /，MamboTTS 网关）</option>
                        <option value="openai">OpenAI 兼容（POST /audio/speech）</option>
                      </select>
                    </label>
                    {config.settings.ttsHttpMode === 'openai' ? (
                      <label className="field">voice
                        <input
                          value={config.settings.ttsHttpVoice}
                          onChange={(e) => void onSaveSettings({ ttsHttpVoice: e.target.value })}
                          placeholder="alloy / 自定义音色名"
                        />
                      </label>
                    ) : (
                      <>
                        <label className="field">参考音频路径
                          <input
                            value={config.settings.ttsHttpRefAudio}
                            onChange={(e) => void onSaveSettings({ ttsHttpRefAudio: e.target.value })}
                            placeholder="D:\voices\reference.wav"
                          />
                        </label>
                        <label className="field">参考文本
                          <input
                            value={config.settings.ttsHttpPromptText}
                            onChange={(e) => void onSaveSettings({ ttsHttpPromptText: e.target.value })}
                            placeholder="参考音频的逐字文本"
                          />
                        </label>
                        <label className="field">参考音频语言
                          <select
                            value={config.settings.ttsHttpPromptLang || 'zh'}
                            onChange={(e) => void onSaveSettings({ ttsHttpPromptLang: e.target.value })}
                          >
                            <option value="zh">中文（zh）</option>
                            <option value="en">英文（en）</option>
                            <option value="ja">日文（ja）</option>
                          </select>
                        </label>
                        <label className="field">朗读文本语言
                          <select
                            value={config.settings.ttsHttpTextLang || 'auto'}
                            onChange={(e) => void onSaveSettings({ ttsHttpTextLang: e.target.value as AppSettings['ttsHttpTextLang'] })}
                          >
                            <option value="auto">自动（按文本判断）</option>
                            <option value="zh">中文（zh）</option>
                            <option value="en">英文（en）</option>
                          </select>
                        </label>
                      </>
                    )}
                  </div>
                </details>
              )}
            </div>
          )}

          {tab === 'zh' && (
            <div className="settings-grid">
              <div className="voice-card">
                <div className="voice-card-title">当前中文：{zhVoiceLabel(config.settings.zhVoice)}</div>
                <p className="muted small">中文语音由本机模型朗读。可在下方切换声库，切换后点「试听中文」听效果。</p>
              </div>
              <label className="field">中文语音
                <select value={config.settings.zhVoice} onChange={(e) => void onSaveSettings({ zhVoice: e.target.value as AppSettings['zhVoice'] })}>
                  {(tts?.zhVoices?.length ? tts.zhVoices : [{ id: 'theresa', label: 'Theresa · 女声', ready: true, multi: false, maxSid: 0 }]).map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}{v.id === 'theresa' ? '（默认，推荐）' : ''}{v.ready ? '' : ' — 未安装'}
                    </option>
                  ))}
                  <option value="kokoro">Kokoro 中文音色（与英文共用模型）</option>
                </select>
              </label>
              {config.settings.zhVoice === 'kokoro' && config.settings.ttsEngine === 'kokoro' && (
                <label className="field">中文音色编号（Kokoro sid，与英文分开）
                  <input type="number" min={0} max={102} value={config.settings.kokoroSidZh}
                    onChange={(e) => void onSaveSettings({ kokoroSidZh: Math.max(0, Math.min(102, Number(e.target.value) || 0)) })} />
                </label>
              )}
              {config.settings.zhVoice === 'aishell3' && (
                <label className="field">AISHELL3 音色编号（0–174，可试听挑选）
                  <input type="number" min={0} max={174} value={config.settings.zhSid ?? 0}
                    onChange={(e) => void onSaveSettings({ zhSid: Math.max(0, Math.min(174, Number(e.target.value) || 0)) })} />
                </label>
              )}
              <label className="field">中文语音柔化（减少尖锐感）
                <select value={config.settings.zhWarm === false ? 'off' : 'on'} onChange={(e) => void onSaveSettings({ zhWarm: e.target.value === 'on' })}>
                  <option value="on">开启（默认，高频略收一点）</option>
                  <option value="off">关闭（原始音色）</option>
                </select>
              </label>
              <label className="field">中文语速（{Number(config.settings.ttsRateZh ?? 0.85).toFixed(2)}x）
                <input type="range" min="0.6" max="1.1" step="0.05" value={config.settings.ttsRateZh ?? 0.85}
                  onChange={(e) => void onSaveSettings({ ttsRateZh: Number(e.target.value) })} />
              </label>
              <label className="field">中英切换停顿（{config.settings.interLangPauseMs ?? 180} ms）
                <input type="range" min="60" max="600" step="20" value={config.settings.interLangPauseMs ?? 180}
                  onChange={(e) => void onSaveSettings({ interLangPauseMs: Number(e.target.value) })} />
              </label>
              <div className="settings-actions">
                <button className="ghost" onClick={() => void audition('你好，我们开始练习口语吧。', 'zh')}>试听中文</button>
                <button className="ghost" onClick={() => void audition('这个单词的发音要轻一点，试着说一遍。', 'zh')}>试听中文（短句）</button>
              </div>
              <p className="muted small">中英切换停顿同时作用于混排句内部与相邻不同语言句子之间；两处不叠加。</p>
            </div>
          )}

          {tab === 'perf' && (
            <div className="settings-grid">
              <div className="perf-card">
                <div className="voice-card-title">本机</div>
                <p className="muted small">{perf ? `${perf.cpu} · ${perf.cores} 线程 · 内存 ${Math.round(perf.totalMemMb / 1024)} GB（可用 ${Math.round(perf.freeMemMb / 1024)} GB）` : '正在读取…'}</p>
              </div>
              <label className="field">性能模式
                <select value={config.settings.perfMode} onChange={(e) => void onSaveSettings({ perfMode: e.target.value as AppSettings['perfMode'] })}>
                  <option value="standard">标准（1 秒预缓冲）</option>
                  <option value="low">低配（2 秒预缓冲，建议 1–2 线程）</option>
                  <option value="manual">手动（用下面的数值）</option>
                </select>
              </label>
              <label className="field">朗读线程数（每个模型）
                <select value={config.settings.ttsThreads} onChange={(e) => void onSaveSettings({ ttsThreads: Number(e.target.value) })}>
                  <option value={1}>1 线程（最省 CPU，较慢）</option>
                  <option value={2}>2 线程（默认）</option>
                  <option value={4}>4 线程（快，占 CPU 多）</option>
                </select>
              </label>
              <label className="field">预缓冲（{Number(config.settings.prebufferSec ?? 1).toFixed(1)} 秒）
                <input
                  type="range"
                  min="0.5"
                  max="3"
                  step="0.25"
                  value={config.settings.prebufferSec ?? 1}
                  onChange={(e) => void onSaveSettings({ prebufferSec: Number(e.target.value) })}
                />
              </label>
              <label className="field">朗读缓存上限（{config.settings.ttsCacheMb ?? 96} MB）
                <input
                  type="range"
                  min="32"
                  max="256"
                  step="32"
                  value={config.settings.ttsCacheMb ?? 96}
                  onChange={(e) => void onSaveSettings({ ttsCacheMb: Number(e.target.value) })}
                />
              </label>
              <div className="settings-actions">
                <button className="ghost" disabled={perfBusy === 'warm'} onClick={async () => {
                  setPerfBusy('warm');
                  try {
                    const res = await window.tutorApi.ttsWarmup();
                    setTtsResult(res.results.map((r) => `${r.kind}:${r.ok ? `就绪 ${r.ms} ms（线程 ${r.threads ?? '-'}）` : r.message}`).join('；'));
                  } catch (error) { setTtsResult(cleanError(error)); }
                  setPerfBusy('');
                  await loadPerf();
                }}>{perfBusy === 'warm' ? '预热中…' : '预热朗读模型'}</button>
                <button className="ghost" onClick={async () => { await window.tutorApi.perfClearCache(); await loadPerf(); setTtsResult('朗读缓存已清空'); }}>清空缓存</button>
                <button className="ghost" onClick={() => void loadPerf()}>刷新数据</button>
              </div>
              {ttsResult && <p className="result">{ttsResult}</p>}

              {perf && (
                <>
                  <div className="perf-card perf-wide">
                    <div className="voice-card-title">常驻朗读进程</div>
                    <p className="muted small">
                      {perf.workers.length ? perf.workers.map((w) => `${w.kind === 'kokoro' ? 'Kokoro 英文' : w.kind === 'zhvits' ? '中文语音' : w.kind === 'matcha' ? 'Matcha 双语' : w.kind === 'piper' ? 'Piper 英文' : w.kind}（${w.threads} 线程，${w.alive ? '运行中' : '已退出'}）`).join('；') : '尚未启动'}
                    </p>
                    <p className="muted small">
                      缓存：命中 {perf.cache.hits} / 未命中 {perf.cache.misses}，占用 {(perf.cache.bytes / 1024 / 1024).toFixed(1)} MB / {(perf.cache.limitBytes / 1024 / 1024).toFixed(0)} MB
                    </p>
                    <p className="muted small">
                      最近实测：{perf.metrics.count ? `${perf.metrics.count} 句，RTF P50 ${perf.metrics.rtfP50.toFixed(2)}，P90 ${perf.metrics.rtfP90.toFixed(2)}` : '还没有非缓存朗读样本'}
                      {perf.recommendation === 'offer-low-power' ? '；P90 偏慢，建议切到低配模式或把英文引擎换成 piper' : ''}
                    </p>
                  </div>
                  {perf.metrics.recent.length > 0 && (
                    <div className="perf-card perf-wide">
                      <div className="voice-card-title">最近朗读</div>
                      <table className="perf-table">
                        <thead><tr><th>引擎</th><th>语言</th><th>音频</th><th>耗时</th><th>RTF</th><th>线程</th></tr></thead>
                        <tbody>
                          {perf.metrics.recent.slice().reverse().map((m, i) => (
                            <tr key={i}>
                              <td>{m.kind}</td>
                              <td>{m.lang}</td>
                              <td>{Number(m.audioSec).toFixed(2)}s</td>
                              <td>{Math.round(m.totalMs)}ms</td>
                              <td>{Number(m.rtf).toFixed(2)}</td>
                              <td>{m.threads}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
              <p className="muted small">
                以上数值是本机实测（合成耗时 ÷ 音频时长），不同电脑会有差异。切换朗读引擎、音色或语速不会重启模型进程。
              </p>
            </div>
          )}

          {tab === 'models' && (
            <div className="settings-grid">
              {models && (
                <div className="model-block">
                  <div className="model-head">
                    <span className="group-label">模型管理（离线）</span>
                    <button className="link" onClick={() => void refreshModels()}>重新检查</button>
                    <button className="link" onClick={() => void window.tutorApi.modelsOpen(models.modelsRoot)}>打开模型目录</button>
                  </div>
                  {models.asr.map((m) => (
                    <div className="model-row" key={m.id}>
                      <span className="model-name">{m.label}</span>
                      <span className={`badge ${m.ok ? 'ok' : 'warn'}`}>{m.ok ? `就绪 ${m.mb} MB` : `缺 ${m.missing.length} 个文件`}</span>
                      <button className="ghost small" disabled={importing === m.id} onClick={() => void importModel('asr', m.id)}>
                        {importing === m.id ? '导入中…' : '导入目录…'}
                      </button>
                    </div>
                  ))}
                  <div className="model-row">
                    <span className="model-name">Kokoro 82M（{models.kokoro?.ok ? '已安装' : '未安装'}）</span>
                    <span className={`badge ${models.kokoro?.ok ? 'ok' : 'warn'}`}>{models.kokoro?.ok ? `就绪 ${models.kokoro.mb} MB` : '缺失'}</span>
                    <button className="ghost small" onClick={() => void window.tutorApi.modelsOpen(models.kokoro?.dir || models.modelsRoot)}>打开目录</button>
                  </div>
                  <div className="model-row">
                    <span className="model-name">朗读音色（piper，{models.voices.length} 个）</span>
                    <span className="badge ok">就绪</span>
                    <button className="ghost small" disabled={importing === 'voice'} onClick={() => void importModel('voice')}>
                      {importing === 'voice' ? '导入中…' : '导入音色目录…'}
                    </button>
                  </div>
                  {modelNotice && <p className="result">{modelNotice}</p>}
                  <p className="muted small">只从本机目录复制已有文件，不联网下载；大模型约 1 GB，导入需要几秒到几十秒。</p>
                </div>
              )}

              <details className="adv-group">
                <summary>高级：GPU 语音引擎（MamboTTS / GPT-SoVITS 网关，没有 NVIDIA 显卡可忽略）</summary>
                <div className="model-block">
                  <div className="model-head">
                    <span className="group-label">神经语音引擎（内置托管 GPT-SoVITS）</span>
                    <span className={`badge ${gsv?.gpu.cuda ? 'ok' : 'warn'}`}>
                      {gsv?.gpu.cuda ? `GPU：${gsv.gpu.name}` : '无 NVIDIA GPU'}
                    </span>
                    <span className={`badge ${gsv?.ready ? 'ok' : ''}`}>
                      {gsv?.ready ? '服务就绪' : gsv?.running ? '启动中' : '未启动'}
                    </span>
                  </div>
                  <div className="model-row">
                    <span className="model-name">GPT-SoVITS 目录</span>
                    <input
                      value={config.settings.gsvHome}
                      onChange={(e) => void onSaveSettings({ gsvHome: e.target.value })}
                      placeholder="D:\GPT-SoVITS"
                    />
                  </div>
                  <div className="model-row">
                    <span className="model-name">python.exe</span>
                    <input
                      value={config.settings.gsvPython}
                      onChange={(e) => void onSaveSettings({ gsvPython: e.target.value })}
                      placeholder="D:\GPT-SoVITS\runtime\python.exe"
                    />
                  </div>
                  <div className="settings-actions">
                    <button className="ghost small" disabled={Boolean(gsvBusy)} onClick={() => void refreshGsv()}>检测环境</button>
                    <button className="ghost small" disabled={Boolean(gsvBusy)} onClick={() => void startGsv()}>
                      {gsvBusy === 'start' ? '启动中…' : '启动服务'}
                    </button>
                    <button className="ghost small" disabled={Boolean(gsvBusy) || !gsv?.running} onClick={() => void stopGsv()}>停止服务</button>
                  </div>
                  {gsvMsg && <p className="result">{gsvMsg}</p>}
                  <p className="muted small">
                    这个引擎需要 NVIDIA GPU 才实用，所以默认不启用，没显卡时继续用 Kokoro / Theresa（纯 CPU）。
                    {gsv && !gsv.gpu.cuda && ` 当前检测：${gsv.gpu.reason || '未发现 CUDA 设备'}。`}
                    启动成功后会把「英文朗读引擎」自动切到本地 HTTP 引擎（地址 {gsv?.url || 'http://127.0.0.1:9880'}）。
                  </p>
                </div>
              </details>

              {env && (
                <p className="muted small">
                  离线自检：朗读引擎 {env.node ? '就绪' : '缺失'}｜识别 qwen3 {env.asr.qwen3?.ready ? '就绪' : '缺失'} / parakeet {env.asr.parakeet?.ready ? '就绪' : '缺失'}｜英文音色 {env.tts.length} 个
                </p>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

interface ProfileForm {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  endpointMode: 'base' | 'full';
  key: string;
  /** JSON 文本（表单里编辑，保存时解析成 profile.extraBody / extraHeaders）。 */
  extraBody: string;
  extraHeaders: string;
}

function blankForm(profile?: Profile): ProfileForm {
  if (!profile) {
    return { id: '', name: '', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', endpointMode: 'base', key: '', extraBody: '', extraHeaders: '' };
  }
  return {
    id: profile.id,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    endpointMode: profile.endpointMode,
    key: '',
    extraBody: profile.extraBody ? JSON.stringify(profile.extraBody, null, 2) : '',
    extraHeaders: profile.extraHeaders ? JSON.stringify(profile.extraHeaders, null, 2) : '',
  };
}

createRoot(document.getElementById('root')!).render(<App />);

