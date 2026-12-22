export interface Sentence {
  text: string;
  /** Index in the original string, for reference/debug. */
  start: number;
}

const TERMINATORS = new Set(['.', '!', '?', '。', '！', '？', '…']);
/** 句点后仍属于同一句的常见缩写。 */
const ABBREVIATIONS = ['Mr.', 'Mrs.', 'Ms.', 'Dr.', 'Prof.', 'St.', 'vs.', 'etc.', 'e.g.', 'i.e.', 'Jr.', 'Sr.'];

/**
 * 把一段朗读文本切成句子，供"逐句朗读 + 高亮"使用。
 * 规则很朴素：遇句末标点切分，但跳过常见缩写与小数点；过短的碎片併入上一句。
 */
export function splitSentences(text: string): Sentence[] {
  const raw = String(text ?? '');
  const out: Sentence[] = [];
  let start = 0;
  let i = 0;

  const push = (end: number) => {
    const slice = raw.slice(start, end);
    const trimmed = slice.trim();
    if (trimmed) out.push({ text: trimmed, start });
    start = end;
  };

  while (i < raw.length) {
    const ch = raw[i];
    if (!TERMINATORS.has(ch)) { i += 1; continue; }

    // 连续标点（?!  ...）一起吞掉
    let end = i + 1;
    while (end < raw.length && TERMINATORS.has(raw[end])) end += 1;
    // 句点后紧跟右引号/括号也算句末
    while (end < raw.length && /["'”’）)]/.test(raw[end])) end += 1;

    const isAbbrev = (() => {
      // 取句点所在单词（含句点）
      let s = i;
      while (s > start && /[A-Za-z.]/.test(raw[s - 1])) s -= 1;
      const word = raw.slice(s, i + 1);
      return ABBREVIATIONS.some((abbr) => word.toLowerCase() === abbr.toLowerCase());
    })();
    const isDecimal = ch === '.' && /\d/.test(raw[i - 1] ?? '') && /\d/.test(raw[i + 1] ?? '');

    if (isAbbrev || isDecimal) { i = end; continue; }

    // 后面必须跟空白或结束，否则可能是网址/编号；中文标点后通常没有空格，直接切
    const cjkTerminator = ch === '。' || ch === '！' || ch === '？' || ch === '…';
    const nextChar = raw[end] ?? '';
    if (!cjkTerminator && nextChar && !/\s/.test(nextChar)) { i = end; continue; }

    push(end);
    i = end;
  }
  if (start < raw.length) {
    const tail = raw.slice(start).trim();
    if (tail) {
      // 尾巴太短（少于 8 个字符）就和上一句合并，避免"嗯。"单独成句
      if (tail.length < 8 && out.length > 0) out[out.length - 1].text = `${out[out.length - 1].text} ${tail}`.trim();
      else out.push({ text: tail, start });
    }
  }
  return out.length ? out : [{ text: raw.trim(), start: 0 }].filter((s) => s.text);
}
