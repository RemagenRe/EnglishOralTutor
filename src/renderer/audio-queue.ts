/**
 * 播放调度（渲染进程）：单生产者顺序合成、按音频秒数预缓冲、按 AudioContext 时钟排程、epoch 隔离取消。
 * 约定：AudioBuffer 不进 React state；每次录音/重听/换题/换音色都会新建队列并 stop 旧队列。
 */
export interface SpeechBlockLike {
  lang: 'en' | 'zh' | 'mixed';
  text: string;
}

export interface QueueEvent {
  type: 'scheduled' | 'started' | 'ended' | 'gap' | 'underrun' | 'complete' | 'error';
  index: number;
  seconds?: number;
  start?: number;
  end?: number;
  message?: string;
}

export interface AudioQueueOptions {
  /** 首次排程前至少等多久再出声（秒），避免声卡从 0ms 起播出现爆音。 */
  lead?: number;
  /** 允许提前排队的最长音频秒数（背压上限）。 */
  lookahead?: number;
  /** 开播前先缓冲多少秒音频：标准 1.0，低配 2.0；短回合全部合成好再播。 */
  prebufferSec?: number;
  onEvent?: (event: QueueEvent) => void;
  /** 第 index 块开始前的预期停顿（秒）；用于中英切换留出自然间隔。 */
  gapFor?: (index: number) => number;
}

type Synth = (block: SpeechBlockLike, signal: AbortSignal) => Promise<AudioBuffer>;

export class AudioQueue {
  private readonly ctx: AudioContext;
  private readonly synth: Synth;
  private readonly lead: number;
  private readonly lookahead: number;
  private readonly prebufferSec: number;
  private readonly gapFor: (index: number) => number;
  private readonly emit: (event: QueueEvent) => void;
  private sources = new Set<AudioBufferSourceNode>();
  private generation = 0;
  private abort: AbortController | null = null;

  constructor(ctx: AudioContext, synth: Synth, options: AudioQueueOptions = {}) {
    this.ctx = ctx;
    this.synth = synth;
    this.lead = options.lead ?? 0.03;
    this.lookahead = options.lookahead ?? 8;
    this.prebufferSec = options.prebufferSec ?? 1;
    this.gapFor = options.gapFor ?? (() => 0);
    this.emit = options.onEvent ?? (() => {});
  }

  get size(): number {
    return this.sources.size;
  }

  /** 停止并作废当前 epoch：所有已排程 source 立刻停止，晚到的合成结果被丢弃。 */
  stop(): void {
    this.generation += 1;
    this.abort?.abort();
    for (const source of this.sources) {
      try { source.stop(); } catch { /* 已结束 */ }
      try { source.disconnect(); } catch { /* 已断开 */ }
    }
    this.sources.clear();
  }

  async play(blocks: SpeechBlockLike[]): Promise<void> {
    this.stop();
    const id = this.generation;
    const controller = new AbortController();
    this.abort = controller;
    const active = () => id === this.generation && !controller.signal.aborted;
    const check = () => {
      if (!active()) throw new DOMException('Cancelled', 'AbortError');
    };
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    let end = 0;
    let head = 0;
    let buffered = 0;
    let started = false;
    let pending: { buffer: AudioBuffer; index: number }[] = [];

    const schedule = ({ buffer, index }: { buffer: AudioBuffer; index: number }) => {
      check();
      if (!Number.isFinite(buffer.duration) || buffer.duration <= 0) throw new Error('invalid audio buffer');
      const now = this.ctx.currentTime;
      const plannedPause = index > 0 ? Math.max(0, this.gapFor(index)) : 0;
      const expected = end > 0 ? end + plannedPause : now + this.lead;
      const start = Math.max(expected, now + this.lead);
      if (end > 0) {
        if (plannedPause > 0.005) this.emit({ type: 'gap', index, seconds: plannedPause, start, end });
        const late = start - expected;
        if (late > 0.005) this.emit({ type: 'underrun', index, seconds: late, start, end });
      }
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.ctx.destination);
      this.sources.add(source);
      source.onended = () => {
        this.sources.delete(source);
        try { source.disconnect(); } catch { /* 已断开 */ }
        if (active()) this.emit({ type: 'ended', index });
      };
      source.start(start);
      end = start + buffer.duration;
      head = Math.max(head, end);
      this.emit({ type: 'scheduled', index, start, end });
    };

    const flush = () => {
      for (const item of pending) schedule(item);
      pending = [];
    };

    try {
      await this.ctx.resume();
      check();
      for (let index = 0; index < blocks.length; index += 1) {
        // 按音频秒数背压：已排程的音频足够多就先不合成，避免长时间占内存/CPU。
        while (end - this.ctx.currentTime > this.lookahead) {
          check();
          await wait(40);
        }
        const buffer = await this.synth(blocks[index], controller.signal);
        check();
        pending.push({ buffer, index });
        buffered += buffer.duration;
        const isLast = index === blocks.length - 1;
        if (!started) {
          // 开播条件：预缓冲够了，或整个回合已经合成完（短回合直接全量就绪）。
          if (buffered >= this.prebufferSec || isLast) {
            flush();
            started = true;
          }
        } else {
          flush();
        }
      }
      if (pending.length) flush();
      while (active() && this.sources.size) await wait(30);
      check();
      this.emit({ type: 'complete', index: blocks.length - 1 });
    } catch (error) {
      if (active()) {
        this.stop();
        this.emit({ type: 'error', index: -1, message: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      if ((error as Error)?.name !== 'AbortError') return;
    }
  }
}
