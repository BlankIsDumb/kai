import type { Economy, Quota, QuotaBucket } from '../api/data.js';
import { round } from '../util/history.js';

export function localTime(time: string | number | null) {
  return time === null ? 'unknown' : new Date(time).toLocaleString();
}

export function quotaBar(name: string, quota: QuotaBucket) {
  const filled = Math.max(0, Math.min(20, Math.round(quota.remainingPercent / 5)));
  const minutes = Math.ceil(Math.max(0, quota.resetAt - Date.now()) / 60_000);
  return name + ' [' + '#'.repeat(filled) + '.'.repeat(20 - filled) + '] ' + round(quota.remainingPercent) +
    '% remaining · resets ' + localTime(quota.resetAt) + ' (in ' + Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm)';
}

export function quotaLines(quota: Quota, economy: Economy | undefined) {
  return [
    quotaBar('today   ', quota.daily),
    quotaBar('weekly  ', quota.weekly),
    quotaBar('total   ', quota.combined),
    "Requests use today's allowance first, then the weekly reserve. The site's header shows the total.",
    'Economy Mode: ' + (!economy ? 'unknown' : economy.enabled ? 'on' + (economy.title ? ' — ' + economy.title : '') : 'off'),
  ];
}
