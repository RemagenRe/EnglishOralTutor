export type Lang = 'en' | 'zh' | 'mixed' | 'unknown';
export type Mode = 'conversation' | 'guided' | 'interview';
export type Level = 'A2' | 'B1' | 'B2' | 'C1';
export type Intent = 'start' | 'reply' | 'help' | 'explain' | 'continue';
/** 陪练的讲解语言：英语为主 / 双语 / 中文为主。 */
export type ReplyLang = 'en' | 'bilingual' | 'zh';

export interface Profile {
  id: string;
  name: string;
  protocol: 'openai-chat';
  baseUrl: string;
  endpointMode: 'base' | 'full';
  model: string;
  keyRef: string;
  stream: boolean;
  /** 额外请求体字段（原样合并到每次 LLM 请求，例如 {\"top_p\":0.9} 或服务商特有开关）。 */
  extraBody?: Record<string, unknown>;
  /** 额外请求头（例如 {\"X-Title\":\"EnglishTutor\"} 或替代鉴权头）。 */
  extraHeaders?: Record<string, string>;
}

export interface Plan {
  topic: string;
  topicId: string;
  goal: string;
  level: Level;
  mode: Mode;
  /** Interview mode: the role the AI plays, e.g. "产品经理岗位面试官". */
  interviewRole?: string;
  /** 讲解语言：en 英语为主 / bilingual 双语 / zh 中文为主。 */
  replyLang: ReplyLang;
  maxCorrections: number;
}

export interface Message {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Correction {
  original: string;
  revised: string;
  reasonZh: string;
  kind: 'grammar' | 'word_choice' | 'naturalness';
}

export interface PronunciationTip {
  word: string;
  tipZh: string;
  evidence: 'reference_only';
}

export interface VocabItem {
  term: string;
  meaningZh: string;
  example: string;
}

export interface Feedback {
  corrections: Correction[];
  hint?: string;
  pronunciationTips: PronunciationTip[];
  vocab: VocabItem[];
  /** Chinese translation of the assistant reply, for the subtitle column. */
  replyZh?: string;
  /** English rendering of a Chinese/mixed learner utterance, for display only. */
  userEn?: string;
}

export interface AsrDiff {
  primary: string;
  alternative: string;
}

/** 本地可测的发音线索（只来自 ASR 对照与录音统计，不是声学分）。 */
export interface AcousticNote {
  engine: string;
  durationSec: number;
  wordsPerMinute: number;
  voicedRatio: number;
  longPauses: number;
  altEngine?: string;
  altText?: string;
  diffs?: AsrDiff[];
}

export interface Turn {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  lang: Lang;
  translation?: string;
  editedText?: string;
  audioMs?: number;
  /** 本轮录音的本地 ASR 对照与语速信息（仅用户回合）。 */
  acoustic?: AcousticNote;
  /** 结构化教学回合（新协议）；存在时以它为准渲染与归档。 */
  tutor?: import('./turn.js').TutorTurn;
  feedback?: Feedback;
  createdAt: string;
}

export interface SessionRecord {
  id: string;
  topic: string;
  topicId: string;
  level: Level;
  mode: Mode;
  goal: string;
  providerName: string;
  model: string;
  startedAt: string;
  endedAt?: string;
  turns: Turn[];
}

export type SttEngine = 'auto' | 'parakeet' | 'qwen3';
export type TtsEngine = 'auto' | 'kokoro' | 'melotts' | 'piper' | 'matcha' | 'system' | 'http';

export interface AppSettings {
  activeProfileId: string;
  sttEngine: SttEngine;
  ttsEngine: TtsEngine;
  /** 陪练讲解语言：en / bilingual / zh。 */
  replyLang: ReplyLang;
  ttsVoice: string;
  /** 本地 HTTP TTS（如本机跑的 GPT-SoVITS api_v2）。 */
  ttsHttpUrl: string;
  ttsHttpMode: 'gsv' | 'gsv1' | 'openai';
  ttsHttpVoice: string;
  ttsHttpRefAudio: string;
  ttsHttpPromptText: string;
  /** 参考音频语言（独立于朗读文本，zh / en / ja），不再跟随朗读文本。 */
  ttsHttpPromptLang: string;
  /** 朗读文本语言：auto 按文本判断；zh / en 强制。 */
  ttsHttpTextLang: 'auto' | 'zh' | 'en';
  /** Kokoro 多语言模型目录与音色编号（0–53）。 */
  kokoroDir: string;
  kokoroModel: 'v1_0' | 'v1_1';
  /** 中文语音：kokoro（Kokoro 中文音色）、theresa（默认女声）、aishell3（多说话人）、chaowen（男声）。 */
  zhVoice: 'kokoro' | 'theresa' | 'aishell3' | 'chaowen';
  /** 多说话人中文模型（AISHELL3）的音色编号 0–174。 */
  zhSid: number;
  /** 中文语音柔化高频（降低 Theresa 的尖锐感）。 */
  zhWarm: boolean;
  /** 对话区自动滚动到最新句子。 */
  autoScroll: boolean;
  /** 教学强度：rich 多说多拓展（默认）/ balanced 平衡 / light 少说多聊。 */
  teachingIntensity: 'light' | 'balanced' | 'rich';
  /** 界面主题：默认暗色。 */
  theme: 'light' | 'dark';
  /** 单次录音上限（秒）；0 表示不限制。默认 90。 */
  recordLimitSec: number;
  /** 诊断用：普通聊天也跑第二识别引擎（parakeet）做文本对照；默认关。 */
  diagnosticSecondAsr: boolean;
  /** Matcha 统一双语模型目录（可选；留空用默认目录）。 */
  matchaDir?: string;
  /** 中文朗读语速（与英文分开设置）。 */
  ttsRateZh: number;
  /** 中英文切换时的停顿（毫秒）。 */
  interLangPauseMs: number;
  /** 每个朗读模型的推理线程数（低配机器用 1–2）。 */
  ttsThreads: number;
  /** 性能模式：standard 标准 / low 低配（更大预缓冲、更少线程）。 */
  perfMode: 'standard' | 'low' | 'manual';
  /** 开播前至少缓冲的音频秒数（1.0 标准，低配 2.0）。 */
  prebufferSec: number;
  /** 内存朗读缓存上限（MB）。 */
  ttsCacheMb: number;
  kokoroSid: number;
  /** 中文句子单独用的音色编号（0–53）。 */
  kokoroSidZh: number;
  /** 内置 GPT-SoVITS 引擎（需要独立目录与 Python；无 NVIDIA GPU 时默认不启用）。 */
  gsvHome: string;
  gsvPython: string;
  gsvPort: number;
  micDeviceId: string;
  keepRecordings: boolean;
  maxCorrections: number;
  ttsRate: number;
  archiveDir: string;
  asrModelDir: string;
  ttsModelDir: string;
}
