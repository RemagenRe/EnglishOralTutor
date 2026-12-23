/**
 * ASR 语言纠偏：qwen3 自动模式有时把英文语音转成中文（甚至翻译），
 * 用 Whisper-tiny LID 判语音语言；若自动结果含汉字但 LID 判为非中文，则用 per-stream
 * language="English" 重跑一次。
 *
 * 依据后续指南（docs/02 C、docs/03 §3）：
 * - 只有 LID 明确判为 en，才自动采用重跑结果；
 * - LID 判为其它非中文语种（不确定）时只保留候选、不自动替换，交界面/用户确认；
 * - 中文话（LID=zh）或无 LID 时保持原识别；原始识别文本始终保留。
 */
export function hanCount(text: string): number {
  return (String(text || '').match(/\p{Script=Han}/gu) || []).length;
}

export function latinCount(text: string): number {
  return (String(text || '').match(/[A-Za-z]/g) || []).length;
}

/** LID 二字母代码 → qwen3 per-stream language hint。 */
export function lidToHint(lidLang: string): string {
  if (!lidLang) return '';
  return lidLang === 'zh' ? 'Chinese' : 'English';
}

export interface RelangPick {
  /** 最终采用的文本（未自动采用时即原识别）。 */
  text: string;
  /** 是否采用了强制英文重跑结果。 */
  relanged: boolean;
  /** 强制英文重跑的候选文本（无论是否采用都返回，便于界面显示/确认）。 */
  candidate: string;
  /** LID 不是明确的 en 时，不自动替换，只给候选待确认。 */
  needsConfirm: boolean;
}

/** 根据 LID 与强制英文结果决定最终文本；只接受「汉字更少且非空」的重跑结果。
 *  原识别同时含汉字与拉丁字母（中英混说）时，LID 只是整句提示，不能单独作为丢掉汉字的依据 → 只给候选。
 *  只有 LID 明确为 en 且原识别是纯中文时，才自动采用重跑结果。 */
export function chooseRelanged(autoText: string, lidLang: string, forcedText: string): RelangPick {
  const keep: RelangPick = { text: autoText, relanged: false, candidate: '', needsConfirm: false };
  const autoHan = hanCount(autoText);
  if (autoHan === 0) return keep;
  if (!lidLang || lidLang === 'zh') return keep;
  const forced = String(forcedText || '').trim();
  if (!forced) return keep;
  if (hanCount(forced) >= autoHan) return keep;
  if (latinCount(autoText) > 0) return { text: autoText, relanged: false, candidate: forced, needsConfirm: true };
  if (lidLang === 'en') return { text: forced, relanged: true, candidate: forced, needsConfirm: false };
  return { text: autoText, relanged: false, candidate: forced, needsConfirm: true };
}
