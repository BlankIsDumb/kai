import type { PreviousFinding } from './review.js';

export const checkVerdicts = ['READY', 'READY WITH NOTES', 'NOT READY'] as const;
export type FinalVerdict = typeof checkVerdicts[number];
export type CheckVerdict = FinalVerdict | 'INCOMPLETE' | 'UNKNOWN';
export type Finding = {
  severity: 'high' | 'med' | 'low'; kind: 'CODE' | 'GAP' | 'CONFLICT' | 'AMBIGUOUS' | 'CHECK';
  section: string | null; file: string | null; line: number | null; quote: string | null;
  summary: string; scenario: string; fix: string | null;
};
export type CheckedFinding = Finding & {
  quoteCheck: 'verified' | 'moved' | 'not found' | 'not sent' | 'no file' | 'none';
  claimedLine?: number;
};
export type CheckRequest = {
  round: number; kind: 'file' | 'lines' | 'search' | 'list' | 'invalid'; target: string | null;
  from: number | null; to: number | null; in: string | null; ignoreCase: boolean | null;
  sent: boolean; reason: string | null; tokens: number | null;
};
export type CheckDetails = {
  json: 'ok' | 'missing' | 'invalid'; round: number; complete: boolean; findings: CheckedFinding[];
  previous: PreviousFinding[]; unchecked: string[]; sends: number; requests: CheckRequest[];
  first: {
    tokens: number; documents: number; mapLevel: 'files' | 'folders' | 'top'; mapFiles: number;
    files: string[]; heldBack: string[]; ambiguous: string[]; finalOnly: boolean;
  } | null;
  allowance: {
    usd: number | null; forced: boolean; tokens: number; spentUsd: number;
    estimated: boolean; leftTokens: number | null;
  } | null;
};
