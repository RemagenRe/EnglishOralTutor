import type { SessionRecord, Turn } from './contracts.js';

const dash = (value: string | undefined): string => {
  const text = (value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
  return text.length ? text : '—';
};

const minutes = (start: string, end?: string): number => {
  const a = Date.parse(start);
  const b = end ? Date.parse(end) : Date.now();
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0;
  return Math.max(1, Math.round((b - a) / 60000));
};

/** Deterministic Markdown: never depends on a model-generated summary. */
export function markdown(session: SessionRecord): string {
  const turns = session.turns;
  const corrections = turns.flatMap((t) =>
    t.tutor
      ? t.tutor.corrections.map((c) => ({ original: c.original, revised: c.improved, reasonZh: c.reasonZh, kind: 'grammar' as const }))
      : (t.feedback?.corrections ?? []),
  );
  const vocab = turns.flatMap((t) => t.feedback?.vocab ?? []);
  const tips = turns.flatMap((t) =>
    t.tutor
      ? t.tutor.pronunciation.map((p) => ({ word: p.word, tipZh: p.tip, evidence: 'reference_only' as const }))
      : (t.feedback?.pronunciationTips ?? []),
  );
  const hints = turns.filter((t) => t.feedback?.hint);
  const upgrades = turns.flatMap((t) => t.tutor?.upgrades ?? []);
  const expressions = turns.flatMap((t) => t.tutor?.expressions ?? []);
  const analyses = turns
    .map((t, i) => ({ i, text: t.tutor?.analysisZh || '' }))
    .filter((x) => x.text);
  const practices = turns
    .filter((t) => t.tutor && t.tutor.practice.stage !== 'conversation' && t.tutor.practice.target)
    .map((t) => t.tutor!.practice.target);
  const userTurns = turns.filter((t) => t.role === 'user');
  const zhUserTurns = userTurns.filter((t) => t.lang === 'zh' || t.lang === 'mixed');

  const front = [
    '---',
    `date: ${JSON.stringify(session.startedAt)}`,
    `topic: ${JSON.stringify(session.topic)}`,
    `level: ${JSON.stringify(session.level)}`,
    `mode: ${JSON.stringify(session.mode)}`,
    `provider: ${JSON.stringify(session.providerName)}`,
    `model: ${JSON.stringify(session.model)}`,
    `duration_min: ${minutes(session.startedAt, session.endedAt)}`,
    `turns: ${turns.length}`,
    `corrections: ${corrections.length}`,
    `stuck_points: ${hints.length}`,
    '---',
  ].join('\n');

  const dialogRows = turns.map((t: Turn, i) => {
    const who = t.role === 'user' ? '我' : 'AI';
    const tutorEn = t.tutor
      ? t.tutor.speech.filter((b) => b.lang !== 'zh').map((b) => b.text).join(' ')
      : '';
    const en = t.role === 'user' ? t.editedText || t.text : tutorEn || t.text;
    const zh =
      t.role === 'user'
        ? t.lang === 'zh'
          ? t.text
          : t.translation || t.tutor?.userEn || t.feedback?.userEn
        : t.tutor?.assistantZh ?? t.feedback?.replyZh;
    return `| ${i + 1} | ${who} | ${dash(en)} | ${dash(zh)} |`;
  });

  const correctionRows = corrections.map(
    (c) => `| ${dash(c.original)} | ${dash(c.revised)} | ${dash(c.reasonZh)} | ${c.kind} |`,
  );

  const vocabRows = vocab.map(
    (v) => `| ${dash(v.term)} | ${dash(v.meaningZh)} | ${dash(v.example)} |`,
  );

  const hintRows = hints.map((t) => `| ${dash(t.feedback?.hint)} |`);

  const tipRows = tips.map((t) => `| ${dash(t.word)} | ${dash(t.tipZh)} | 参考示范 |`);
  const upgradeRows = upgrades.map((u) => `| ${dash(u.original)} | ${dash(u.better)} | ${dash(u.whyZh)} |`);
  const expressionRows = expressions.map((e) => `| ${dash(e.phrase)} | ${dash(e.meaningZh)} | ${dash(e.example)} |`);
  const analysisRows = analyses.map((a) => `| ${a.i + 1} | ${dash(a.text)} |`);

  const summary = [
    `- 轮次：${turns.length}（学习者 ${userTurns.length} 轮）`,
    `- 中英混说/中文发言：${zhUserTurns.length} 轮`,
    `- 语法与表达纠错：${corrections.length} 处`,
    `- 卡壳求助：${hints.length} 次`,
    `- 生词与句式：${vocab.length} 条`,
    `- 更地道说法：${upgrades.length} 条`,
    `- 词搭与表达拓展：${expressions.length} 条`,
  ];

  return [
    front,
    '',
    `# ${session.topic}（${session.level}）`,
    '',
    '## 摘要',
    ...summary,
    '',
    '## 对话',
    '| # | 说话人 | 英文 | 中文 |',
    '|---|---|---|---|',
    ...dialogRows,
    '',
    '## 纠错',
    '| 原句 | 改写 | 原因 | 类型 |',
    '|---|---|---|---|',
    ...(correctionRows.length ? correctionRows : ['| — | — | 本节没有记录纠错 | — |']),
    '',
    '## 更地道的说法',
    '| 原句 | 更好说法 | 原因 |',
    '|---|---|---|',
    ...(upgradeRows.length ? upgradeRows : ['| — | — | 本节没有记录 |']),
    '',
    '## 句子分析',
    '| 轮次 | 点评 |',
    '|---|---|',
    ...(analysisRows.length ? analysisRows : ['| — | 本节没有记录 |']),
    '',
    '## 词搭与表达拓展',
    '| 表达 | 含义 | 例句 |',
    '|---|---|---|',
    ...(expressionRows.length ? expressionRows : ['| — | — | — |']),
    '',
    '## 跟读练习',
    '| 示范句 |',
    '|---|',
    ...(practices.length ? practices.map((p) => `| ${dash(p)} |`) : ['| 本节没有跟读练习 |']),
    '',
    '## 生词与句式',
    '| 词/短语 | 释义 | 例句 |',
    '|---|---|---|',
    ...(vocabRows.length ? vocabRows : ['| — | — | — |']),
    '',
    '## 卡壳点',
    '| 提示 |',
    '|---|',
    ...(hintRows.length ? hintRows : ['| 本节没有卡壳求助 |']),
    '',
    '## 发音参考（非评分）',
    '| 词 | 要点 | 性质 |',
    '|---|---|---|',
    ...(tipRows.length ? tipRows : ['| — | — | — |']),
    '',
  ].join('\n');
}
