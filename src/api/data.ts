import { KaiError, readObject } from '../errors.js';
import type { Discovery, Kind } from './discovery.js';

export type QuotaBucket = { usedPercent: number; remainingPercent: number; resetAt: number; status: string };
export type Quota = { daily: QuotaBucket; weekly: QuotaBucket; combined: QuotaBucket };
export type ModelEstimate = { weeklyPercent: number; weeklyPercentPer100kTokens: number };
export type Estimates = Record<string, ModelEstimate>;
export type Economy = { enabled: boolean; allowedModelIds: string[]; fallbackModelId: string | null; title?: string };

function numeric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function bucket(value: unknown): QuotaBucket {
  const data = readObject(value);
  if (numeric(data?.usedPercent) && numeric(data.remainingPercent) && numeric(data.resetAt) &&
      typeof data.status === 'string') {
    return { usedPercent: data.usedPercent, remainingPercent: data.remainingPercent, resetAt: data.resetAt, status: data.status };
  }
  throw new KaiError('SITE_CHANGED', 'Invalid quota data.');
}

export class SiteData {
  private cache = new Map<Kind, { expires: number; value: Promise<unknown> }>();

  constructor(private readonly discovery: Discovery) {}

  private get(kind: Kind, fresh = false, signal?: AbortSignal) {
    const existing = this.cache.get(kind);
    if (!fresh && existing && existing.expires > Date.now()) return existing.value;
    const value = this.discovery.call(kind, undefined, signal);
    const entry = { expires: Date.now() + 60_000, value };
    this.cache.set(kind, entry);
    void value.catch(() => { if (this.cache.get(kind) === entry) this.cache.delete(kind); });
    return value;
  }

  async quota(fresh = false, signal?: AbortSignal): Promise<Quota> {
    const result = readObject(await this.get('quota', fresh, signal));
    return { daily: bucket(result?.daily), weekly: bucket(result?.weekly), combined: bucket(result?.combined) };
  }

  async estimates(signal?: AbortSignal): Promise<Estimates> {
    const result = readObject(readObject(await this.get('estimates', false, signal))?.estimates);
    if (!result) throw new KaiError('SITE_CHANGED', 'Missing model estimates.');
    return Object.fromEntries(Object.entries(result).map(([id, value]) => {
      const model = readObject(value);
      if (!numeric(model?.weeklyPercent) || !numeric(model.weeklyPercentPer100kTokens) ||
          model.weeklyPercent < 0 || model.weeklyPercentPer100kTokens < 0) {
        throw new KaiError('SITE_CHANGED', 'Invalid model cost estimates.');
      }
      return [id, { weeklyPercent: model.weeklyPercent, weeklyPercentPer100kTokens: model.weeklyPercentPer100kTokens }];
    }));
  }

  async economy(signal?: AbortSignal, fresh = false): Promise<Economy | undefined> {
    const value = await this.get('economy', fresh, signal);
    if (value === undefined) return;
    const data = readObject(value);
    if (typeof data?.enabled !== 'boolean' || !Array.isArray(data.allowedModelIds) ||
        !data.allowedModelIds.every((id): id is string => typeof id === 'string') ||
        (data.fallbackModelId !== null && typeof data.fallbackModelId !== 'string')) {
      throw new KaiError('SITE_CHANGED', 'Invalid Economy Mode data.');
    }
    return { enabled: data.enabled, allowedModelIds: data.allowedModelIds, fallbackModelId: data.fallbackModelId,
      ...(typeof data.title === 'string' ? { title: data.title } : {}) };
  }
}
