import type { NextMode, Practice, PracticeStage, TutorTurn } from './turn.js';

export type PracticeType = 'conversation' | 'guided' | 'interview';

export interface TutorState {
  topic: string;
  level: string;
  practiceType: PracticeType;
  /** 持久化的讲解语言偏好。 */
  langPref: NextMode;
  stopCorrections: boolean;
  practice: Practice;
  turnIndex: number;
  /** 已问过的问题（取每轮 assistantEn 的第一个问句），用于避免重复。 */
  asked: string[];
  corrections: { original: string; improved: string; at: number }[];
}

export function createState(topic: string, level: string, practiceType: PracticeType): TutorState {
  return {
    topic,
    level,
    practiceType,
    langPref: 'auto',
    stopCorrections: false,
    practice: { stage: 'conversation', target: '', topic },
    turnIndex: 0,
    asked: [],
    corrections: [],
  };
}

const HAN = /\p{Script=Han}/u;

export interface LangDecision {
  mode: NextMode;
  persist: boolean;
  backToEnglish: boolean;
}

/**
 * 解析"语言请求"：区分一次性（这句用中文）和持久偏好（以后都用中文），
 * 以及"回到英语"。不把中文陈述本身当成切换请求。
 */
export function detectLangRequest(text: string): LangDecision | null {
  const t = String(text ?? '').trim();
  if (!t) return null;

  const backToEnglish = /(继续|回到|切回|换成|改回|用)英文|说英文|back to english|switch back to english|let'?s (speak|continue in) english/i.test(t);
  if (backToEnglish) return { mode: 'en', persist: true, backToEnglish: true };

  const persistent = /以后(都|一直|全部)?(用|说|讲)?中文|以后都(中文|用中文)|永久(用)?中文|from now on.{0,12}chinese|always (use )?chinese/i.test(t);
  if (persistent) return { mode: 'zh', persist: true, backToEnglish: false };

  const oneTurn = /这(句|个|段|题|词).{0,6}中文|用中文(说|讲|解释|聊)|中文(说|讲|解释)(一下)?|说中文|中文解释|啥意思|什么意思|听不懂|不明白|chinese (please|explain)|explain (it )?in chinese|what does .{0,30} mean/i.test(t);
  if (oneTurn) return { mode: 'zh', persist: false, backToEnglish: false };

  const bilingual = /中英(双语|对照)|双语(解释|说明)|bilingual|english (and|plus) chinese/i.test(t);
  if (bilingual) return { mode: 'bilingual', persist: true, backToEnglish: false };

  return null;
}

/** 用户要求暂停纠错。 */
export function detectStopCorrections(text: string): boolean {
  return /(先|暂时)?(别|不要|不用)(再)?纠(错|正)|暂停纠(错|正)|stop correcting|no corrections/i.test(String(text ?? ''));
}

/** 用户要求恢复纠错。 */
export function detectResumeCorrections(text: string): boolean {
  return /(可以|继续|恢复)(再)?纠(错|正)|resume corrections|please correct me/i.test(String(text ?? ''));
}

/** 用户表示要跟读/再试一次。 */
export function detectRetryRequest(text: string): boolean {
  return /(我|再)(来|试)(一次|一遍)?|跟读|repeat (after|it)|let me try/i.test(String(text ?? ''));
}

/** 判断用户是否大致复述了示范句（用于把 practice 从 repeat 推回 conversation）。
 *  整词比较（不再用子串 includes：display 不算 play）。 */
export function repeatedTarget(target: string, transcript: string): boolean {
  const words = String(target ?? '').toLowerCase().match(/[a-z]+(?:'[a-z]+)*/g) || [];
  if (words.length < 3) return false;
  const said = new Set(String(transcript ?? '').toLowerCase().match(/[a-z]+(?:'[a-z]+)*/g) || []);
  const hit = words.filter((w) => said.has(w)).length;
  return hit / words.length >= 0.6;
}

export interface TurnPlan {
  options: {
    topic: string;
    level: string;
    practiceType: PracticeType;
    langMode: NextMode;
    practice: Practice;
    stopCorrections: boolean;
    transcript: string;
    opening: boolean;
    retryHint: boolean;
    retryReason: string;
    acoustic?: unknown;
    evidence?: unknown;
  };
  /** 本轮是否由用户显式要求中文（用于 UI 提示）。 */
  forcedChinese: boolean;
}

/** 生成本轮的请求参数（不含历史，历史由调用方拼）。 */
export function planTurn(
  state: TutorState,
  transcript: string,
  extra: { opening?: boolean; retryHint?: boolean; retryReason?: string; acoustic?: unknown; evidence?: unknown } = {},
): TurnPlan {
  const decision = extra.opening ? null : detectLangRequest(transcript);
  const langMode: NextMode = decision ? decision.mode : state.langPref;
  const stop = state.stopCorrections && !detectResumeCorrections(transcript);

  return {
    options: {
      topic: state.topic,
      level: state.level,
      practiceType: state.practiceType,
      langMode,
      practice: state.practice,
      stopCorrections: stop,
      transcript,
      opening: Boolean(extra.opening),
      retryHint: Boolean(extra.retryHint),
      retryReason: extra.retryReason || '',
      acoustic: extra.acoustic,
      evidence: extra.evidence,
    },
    forcedChinese: Boolean(decision && decision.mode !== 'en' && !decision.backToEnglish),
  };
}

const firstQuestion = (text: string): string => {
  const match = String(text ?? '').match(/[^.!?。！？]*[?？]/);
  return (match ? match[0] : String(text ?? '')).trim().slice(0, 120);
};

/** 回合被校验通过后更新教学状态。 */
export function applyTurn(state: TutorState, turn: TutorTurn, transcript: string): TutorState {
  const decision = detectLangRequest(transcript);
  let langPref = state.langPref;
  if (decision && decision.persist) langPref = decision.mode;

  let stopCorrections = state.stopCorrections;
  if (detectStopCorrections(transcript)) stopCorrections = true;
  if (detectResumeCorrections(transcript)) stopCorrections = false;

  const asked = [...state.asked];
  const question = firstQuestion(turn.assistantEn);
  if (question && !asked.includes(question)) asked.push(question);
  if (asked.length > 12) asked.shift();

  const corrections = [...state.corrections];
  for (const c of turn.corrections) corrections.push({ original: c.original, improved: c.improved, at: state.turnIndex });

  // 练习阶段：模型给的计划为准；用户成功复述则回到对话。
  let practice: Practice = {
    stage: turn.practice.stage,
    target: turn.practice.target || (turn.practice.stage === 'scaffold' ? state.practice.target : ''),
    topic: turn.practice.topic || state.topic,
  };
  if (practice.target && repeatedTarget(practice.target, transcript)) {
    practice = { stage: 'conversation', target: '', topic: practice.topic };
  }
  if (practice.stage === 'scaffold' && !practice.target) {
    practice = { ...practice, target: state.practice.target };
  }

  return {
    ...state,
    langPref,
    stopCorrections,
    practice,
    turnIndex: state.turnIndex + 1,
    asked,
    corrections: corrections.slice(-20),
  };
}

/** 提示词里附加"不要重复这些问句"，减少原地打转。 */
export function avoidRepeatHint(state: TutorState): string {
  if (!state.asked.length) return '';
  return `Avoid repeating these questions you already asked: ${state.asked.slice(-4).map((q) => `"${q}"`).join('; ')}`;
}

/** 判断一段文本是否含汉字（用于 TTS 语言路由与 UI）。 */
export const hasHan = (text: string): boolean => HAN.test(String(text ?? ''));
