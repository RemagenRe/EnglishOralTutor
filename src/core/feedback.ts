import type { Correction, Feedback, PronunciationTip, VocabItem } from './contracts.js';

const KINDS = ['grammar', 'word_choice', 'naturalness'] as const;

function stripFences(raw: string): string {
  let s = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1].trim();
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) s = s.slice(first, last + 1);
  return s;
}

const clampInt = (n: number) => Math.max(0, Math.min(3, Math.trunc(Number.isFinite(n) ? n : 0)));

/**
 * Parse and validate the teaching-analyst response.
 * Corrections whose original is not an exact substring of the learner text are dropped,
 * so the UI never shows an invented quotation.
 */
export function parseFeedback(raw: string, userText: string, maxCorrections = 2): Feedback {
  const empty: Feedback = { corrections: [], pronunciationTips: [], vocab: [] };
  let value: unknown;
  try {
    value = JSON.parse(stripFences(raw));
  } catch {
    return empty;
  }
  if (!value || typeof value !== 'object') return empty;
  const obj = value as Record<string, unknown>;
  const limit = clampInt(maxCorrections);

  const corrections: Correction[] = (Array.isArray(obj.corrections) ? obj.corrections : [])
    .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
    .map((c) => ({
      original: typeof c.original === 'string' ? c.original : '',
      revised: typeof c.revised === 'string' ? c.revised : '',
      reasonZh: typeof c.reasonZh === 'string' ? c.reasonZh : '',
      kind: (KINDS as readonly string[]).includes(String(c.kind))
        ? (c.kind as Correction['kind'])
        : 'naturalness',
    }))
    .filter(
      (c) =>
        c.original.trim().length > 0 &&
        c.revised.trim().length > 0 &&
        c.original.trim() !== c.revised.trim() &&
        userText.includes(c.original),
    )
    .slice(0, limit);

  const pronunciationTips: PronunciationTip[] = (Array.isArray(obj.pronunciationTips)
    ? obj.pronunciationTips
    : []
  )
    .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
    .filter(
      (t) =>
        typeof t.word === 'string' &&
        t.word.trim().length > 0 &&
        typeof t.tipZh === 'string' &&
        t.tipZh.trim().length > 0 &&
        t.evidence === 'reference_only',
    )
    .slice(0, 3)
    .map((t) => ({
      word: String(t.word),
      tipZh: String(t.tipZh),
      evidence: 'reference_only' as const,
    }));

  const vocab: VocabItem[] = (Array.isArray(obj.vocab) ? obj.vocab : [])
    .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object')
    .filter(
      (v) =>
        typeof v.term === 'string' &&
        v.term.trim().length > 0 &&
        typeof v.meaningZh === 'string' &&
        typeof v.example === 'string',
    )
    .slice(0, 6)
    .map((v) => ({
      term: String(v.term),
      meaningZh: String(v.meaningZh),
      example: String(v.example),
    }));

  const hint = typeof obj.hint === 'string' && obj.hint.trim() ? obj.hint.trim() : undefined;
  const replyZh =
    typeof obj.replyZh === 'string' && obj.replyZh.trim() ? obj.replyZh.trim() : undefined;
  const userEn =
    typeof obj.userEn === 'string' && obj.userEn.trim() ? obj.userEn.trim() : undefined;

  return { corrections, pronunciationTips, vocab, hint, replyZh, userEn };
}
