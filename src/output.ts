import type { Pulled } from './api/workspace.js';
import type { Quota } from './api/data.js';
import type { ChatEvent, ToolCall } from './api/sse.js';
import type { Effort } from './config.js';
import { readObject, type KaiError, type ErrorCode } from './errors.js';
import { safeMetadata } from './render/markdown.js';
import { RawTextBuffer } from './render/raw-text.js';
import { StreamRenderer } from './render/stream.js';
import { themeStyle, type Theme } from './render/theme.js';
import { usableWidth, type LongWords } from './render/width.js';
import type { PriceBasis } from './util/estimate.js';
import { formatCost, type Cost, type Usage } from './util/history.js';
import { emptyReview, type ReviewDetails, type Verdict } from './util/review.js';
import type { CheckDetails, CheckVerdict } from './util/check-result.js';

export type ReviewFields = {
  verdict: Verdict; base: string; files: string[]; out: string | null; outFiles: string[]; review: ReviewDetails;
};
export type BaseResult = {
  ok: boolean; model: string | null; modelUsed: string | null; effort: Effort | null; threadId: string | null;
  text: string; finishReason: string | null; truncated: boolean; toolCalls: ToolCall[]; pulled: Pulled[];
  attachments: { path: string; uploadedAs: string; bytes: number }[];
  quota: { before: Quota | null; after: Quota | null }; cost: Cost | null; usage: Usage | null;
  estimate: {
    dailyPct: number | null; combinedPct: number | null; weeklyDrawPct: number | null;
    usd: { low: number | null; likely: number | null; high: number | null };
    tokens: { fresh: number | null; cached: number | null; output: number | null };
    basis: PriceBasis | null;
  }; durationSec: number; warnings: string[];
  error: { code: ErrorCode; message: string } | null;
};
export type RequestResult = BaseResult & Partial<ReviewFields>;
export type CheckResult = BaseResult & {
  verdict: CheckVerdict; files: string[]; out: string | null; outFiles: string[]; check: CheckDetails;
};

export type OutputOptions = { json?: boolean; streamJson?: boolean; quiet?: boolean };
type StreamEvent = ChatEvent | ({ type: 'pulled' } & Pulled) |
  { type: 'warning'; message: string } | { type: 'start'; model: string; effort: Effort };

export function emptyResult(review = false): RequestResult {
  return {
    ok: false, model: null, modelUsed: null, effort: null, threadId: null, text: '', finishReason: null,
    truncated: false, toolCalls: [], pulled: [], attachments: [], quota: { before: null, after: null },
    cost: null, usage: null, estimate: { dailyPct: null, combinedPct: null, weeklyDrawPct: null,
      usd: { low: null, likely: null, high: null }, tokens: { fresh: null, cached: null, output: null }, basis: null },
    durationSec: 0, warnings: [], error: null,
    ...(review ? { verdict: 'UNKNOWN', base: 'HEAD', files: [], out: null, outFiles: [], review: emptyReview() } : {}),
  };
}

export function emptyCheckResult(): CheckResult {
  return { ...emptyResult(), verdict: 'UNKNOWN', files: [], out: null, outFiles: [], check: {
    json: 'missing', round: 1, complete: false, findings: [], previous: [], unchecked: [], sends: 0, requests: [],
    first: null, allowance: null,
  } };
}

export function serializeJson(value: unknown, redact?: (text: string) => string, space?: number) {
  return JSON.stringify(value, redact ? (_key, item: unknown) => typeof item === 'string' ? redact(item) : item
    : undefined, space)?.replace(/[\x7f-\x9f]/g, char => '\\u00' + char.charCodeAt(0).toString(16));
}

export function json(value: unknown, redact?: (text: string) => string) {
  process.stdout.write(serializeJson(value, redact) + '\n');
}

export function diagnostic(line: string, style = (text: string) => text) {
  // Keep remote status and error fields on one terminal line, without terminal control sequences.
  process.stderr.write(style(line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')) + '\n');
}

export class Output {
  private needsNewline = false;
  private answer?: StreamRenderer;
  private answerOutput = false;
  private rawText?: RawTextBuffer;

  private readonly stderrStyle;

  constructor(readonly options: OutputOptions & { render?: { reasoning: boolean }; theme?: Theme; longWords?: LongWords },
    private readonly redact = (text: string) => text, private readonly needsLines?: () => boolean) {
    const theme = options.theme ?? 'default';
    this.stderrStyle = themeStyle(theme, process.stderr);
    if (this.human && options.render) {
      this.answer = new StreamRenderer({ width: () => usableWidth(process.stdout), redact,
        style: themeStyle(theme, process.stdout),
        reasoning: options.render.reasoning, hint: '--reasoning', longWords: options.longWords,
      });
    }
  }

  private get human() { return !this.options.json && !this.options.streamJson; }

  private rows(rows: string[]) {
    if (!rows.length) return;
    process.stdout.write(rows.join('\n') + '\n');
    this.answerOutput = true;
  }

  endAnswer() {
    this.flushRawText();
    this.rawText = undefined;
    if (!this.answer) return;
    const answer = this.answer;
    this.answer = undefined;
    this.rows(answer.end());
  }

  private status(message: string, role?: 'dim' | 'error' | 'warning') {
    if (this.answer) this.rows(this.answer.boundary());
    // Output notes were plain even on a TTY. Retain that under basic, along with the plain footer.
    const style = role && this.stderrStyle.accented ? this.stderrStyle[role] : undefined;
    diagnostic(this.options.render ? safeMetadata(message, this.redact) : message, style);
  }

  endText() {
    this.flushRawText();
    if (this.human && this.needsNewline) {
      process.stdout.write('\n');
      this.needsNewline = false;
    }
  }

  note(message: string) {
    if (this.options.quiet) return;
    this.endText();
    this.status(this.options.render ? message : this.redact(message), 'dim');
  }

  event(event: StreamEvent) {
    const streamJson = this.options.streamJson && !this.options.json;
    if (event.type === 'text-end') {
      if (this.answer) this.rows(this.answer.textEnd());
      else this.flushRawText();
      return;
    }
    if (event.type === 'text') {
      if (this.answer) this.rows(this.answer.push(event.delta));
      else if (this.human || streamJson) {
        this.rawText ??= new RawTextBuffer(this.needsLines);
        this.writeRawText(this.rawText.push(event.delta));
      }
      return;
    }
    if (streamJson) {
      this.flushRawText();
      json(event, this.redact);
    }
    if (this.options.quiet) return;
    // Keep status lines off the end of a streamed answer line (stdout and stderr share a terminal).
    if (event.type === 'warning' || event.type === 'tool' || event.type === 'pulled') this.endText();
    if (event.type === 'warning') this.status('kai: ' + event.message, 'warning');
    if (this.human && event.type === 'tool') {
      const path = readObject(event.input)?.path ?? readObject(event.output)?.path;
      const line = '· ' + event.name + (typeof path === 'string' ? ' ' + path : '');
      this.status(this.options.render ? line : this.redact(line), 'dim');
    }
    if (this.human && event.type === 'pulled') this.status('· pulled ' + event.path + ' (' + event.bytes + ' bytes)', 'dim');
  }

  private flushRawText() {
    if (this.rawText) this.writeRawText(this.rawText.flush());
  }

  private writeRawText(text: string) {
    if (!text) return;
    if (!this.human) {
      json({ type: 'text', delta: text }, this.redact);
      return;
    }
    const delta = this.redact(this.redact(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''));
    if (delta) {
      process.stdout.write(delta);
      this.needsNewline = !delta.endsWith('\n');
    }
  }

  finish(result: RequestResult | CheckResult) {
    this.flushRawText();
    if (this.options.json) json(result, this.redact);
    else if (this.options.streamJson) json({ type: 'result', ...result }, this.redact);
    else this.endText();
    if (!this.options.quiet) {
      if (this.human && (result.text || result.finishReason)) {
        const footerCost = formatCost(result.cost, result.usage?.usd);
        if (this.answerOutput) process.stderr.write('\n');
        const footer = '— ' + (result.modelUsed ?? result.model ?? 'unknown') + ' · effort ' + (result.effort ?? 'unknown') +
          ' · thread ' + (result.threadId ?? 'unknown') + ' · ' + footerCost + ' · ' + result.durationSec + 's';
        this.status(this.options.render ? footer : this.redact(footer));
      }
      if (result.error && result.error.code !== 'TRUNCATED') this.status('kai: ' + result.error.message, 'error');
    }
  }

  fail(error: KaiError) {
    this.endText();
    if (!this.human) {
      const data = { ok: false, error: { code: error.code, message: error.message } };
      json(this.options.streamJson && !this.options.json ? { type: 'result', ...data } : data);
    }
    if (!this.options.quiet) this.status('kai: ' + error.message, 'error');
  }
}
