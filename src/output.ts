import type { Pulled } from './api/workspace.js';
import type { Quota } from './api/data.js';
import type { ChatEvent, ToolCall } from './api/sse.js';
import type { Effort } from './config.js';
import { readObject, type KaiError, type ErrorCode } from './errors.js';
import { formatUsd, type Cost, type Usage } from './util/history.js';
import { emptyReview, type ReviewDetails, type Verdict } from './util/review.js';

export type ReviewFields = {
  verdict: Verdict; base: string; files: string[]; out: string | null; outFiles: string[]; review: ReviewDetails;
};
export type RequestResult = {
  ok: boolean; model: string | null; modelUsed: string | null; effort: Effort | null; threadId: string | null;
  text: string; finishReason: string | null; truncated: boolean; toolCalls: ToolCall[]; pulled: Pulled[];
  attachments: { path: string; uploadedAs: string; bytes: number }[];
  quota: { before: Quota | null; after: Quota | null }; cost: Cost | null; usage: Usage | null;
  estimate: { dailyPct: number | null; combinedPct: number | null }; durationSec: number; warnings: string[];
  error: { code: ErrorCode; message: string } | null;
} & Partial<ReviewFields>;

export type OutputOptions = { json?: boolean; streamJson?: boolean; quiet?: boolean };
type StreamEvent = ChatEvent | ({ type: 'pulled' } & Pulled) |
  { type: 'warning'; message: string } | { type: 'start'; model: string; effort: Effort };

export function emptyResult(review = false): RequestResult {
  return {
    ok: false, model: null, modelUsed: null, effort: null, threadId: null, text: '', finishReason: null,
    truncated: false, toolCalls: [], pulled: [], attachments: [], quota: { before: null, after: null },
    cost: null, usage: null, estimate: { dailyPct: null, combinedPct: null }, durationSec: 0, warnings: [], error: null,
    ...(review ? { verdict: 'UNKNOWN', base: 'HEAD', files: [], out: null, outFiles: [], review: emptyReview() } : {}),
  };
}

export function json(value: unknown, redact?: (text: string) => string) {
  process.stdout.write(JSON.stringify(value, redact ? (_key, item: unknown) => typeof item === 'string' ? redact(item) : item
    : undefined) + '\n');
}

function diagnostic(line: string) {
  // Keep remote status and error fields on one terminal line, without terminal control sequences.
  process.stderr.write(line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ') + '\n');
}

export class Output {
  private needsNewline = false;

  constructor(readonly options: OutputOptions, private readonly redact = (text: string) => text) {}

  private get human() { return !this.options.json && !this.options.streamJson; }

  endText() {
    if (this.human && this.needsNewline) {
      process.stdout.write('\n');
      this.needsNewline = false;
    }
  }

  note(message: string) {
    if (this.options.quiet) return;
    this.endText();
    diagnostic(this.redact(message));
  }

  event(event: StreamEvent) {
    if (this.options.streamJson && !this.options.json) json(event, this.redact);
    if (this.human && event.type === 'text' && event.delta) {
      const delta = this.redact(this.redact(event.delta).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ''));
      if (delta) {
        process.stdout.write(delta);
        this.needsNewline = !delta.endsWith('\n');
      }
    }
    if (this.options.quiet) return;
    // Keep status lines off the end of a streamed answer line (stdout and stderr share a terminal).
    if (event.type === 'warning' || event.type === 'tool' || event.type === 'pulled') this.endText();
    if (event.type === 'warning') diagnostic('kai: ' + event.message);
    if (this.human && event.type === 'tool') {
      const path = readObject(event.input)?.path ?? readObject(event.output)?.path;
      diagnostic(this.redact('· ' + event.name + (typeof path === 'string' ? ' ' + path : '')));
    }
    if (this.human && event.type === 'pulled') diagnostic('· pulled ' + event.path + ' (' + event.bytes + ' bytes)');
  }

  finish(result: RequestResult) {
    if (this.options.json) json(result, this.redact);
    else if (this.options.streamJson) json({ type: 'result', ...result }, this.redact);
    else this.endText();
    if (!this.options.quiet) {
      if (this.human && (result.text || result.finishReason)) {
        const cost = result.cost ? result.cost.dailyPct + '% day / ' + result.cost.combinedPct + '% week' : 'n/a';
        const usage = result.usage?.usd;
        const footerCost = usage == null ? 'cost ' + cost : formatUsd(usage) + ' · ' + cost;
        diagnostic(this.redact('— ' + (result.modelUsed ?? result.model ?? 'unknown') + ' · effort ' + (result.effort ?? 'unknown') +
          ' · thread ' + (result.threadId ?? 'unknown') + ' · ' + footerCost + ' · ' + result.durationSec + 's'));
      }
      if (result.error && result.error.code !== 'TRUNCATED') diagnostic('kai: ' + result.error.message);
    }
  }

  fail(error: KaiError) {
    if (!this.human) {
      const data = { ok: false, error: { code: error.code, message: error.message } };
      json(this.options.streamJson && !this.options.json ? { type: 'result', ...data } : data);
    }
    if (!this.options.quiet) diagnostic('kai: ' + error.message);
  }
}
