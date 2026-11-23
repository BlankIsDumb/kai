import { access, mkdir, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { input, password } from '@inquirer/prompts';
import { SiteData, type QuotaBucket } from '../api/data.js';
import { Discovery, getCachedEndpoints } from '../api/discovery.js';
import { availableBrowserChannels, clearBrowserCookies } from '../auth/login-browser.js';
import { keychain, rejectedCredentials, rejectionTime } from '../auth/creds.js';
import { Auth } from '../auth/session.js';
import { defaults, getConfig, loadConfig, saveConfig, setConfig } from '../config.js';
import { allSettledOrThrow, KaiError } from '../errors.js';
import { json, Output, type OutputOptions } from '../output.js';
import { isMissing, paths } from '../paths.js';
import { modelMultiplier, readHistory, round } from '../util/history.js';
import { takeLock } from '../util/lock.js';

export async function configCommand(action: 'get' | 'set' | 'list', asJson: boolean, key?: string, value?: string) {
  const { configFile } = paths();
  const config = await loadConfig(configFile);
  if (action === 'get') {
    const result = getConfig(config, key!);
    if (!asJson && typeof result === 'string') process.stdout.write(result + '\n');
    else json(result);
  } else if (action === 'set') {
    setConfig(config, key!, value!);
    await saveConfig(configFile, config);
    if (asJson) json({ ok: true });
  } else if (asJson) {
    json(config);
  } else {
    process.stdout.write(JSON.stringify(config, null, 2) + '\n');
  }
  return 0;
}

export async function manageCommand(
  name: string,
  options: OutputOptions & { save?: boolean; browser?: boolean; headed?: boolean; forget?: boolean;
    sort?: 'cost' | 'name'; rediscover?: boolean; lockWait?: number },
  signal: AbortSignal,
) {
  const storage = paths();
  let configError: unknown;
  const config = await loadConfig(storage.configFile).catch(error => {
    if (name !== 'doctor') throw error;
    configError = error;
    return defaults();
  });
  const output = new Output(options);
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
    output.event({ type: 'warning', message });
  };
  const auth = new Auth(storage, config, keychain, signal, warn);
  const discovery = new Discovery(storage.endpoints, auth.http, warn);
  const data = new SiteData(discovery);

  if (name === 'login') {
    if (options.headed && !options.browser) throw new KaiError('USAGE', '--headed requires --browser.');
    let creds = options.save ? undefined : await auth.credentials();
    if (!creds) {
      if (!process.stdin.isTTY || !process.stderr.isTTY) {
        if (options.save) throw new KaiError('USAGE', '--save needs an interactive terminal');
        throw new KaiError('AUTH_REQUIRED', 'Login requires a terminal, stored credentials or KAI_USERNAME and KAI_PASSWORD.');
      }
      try {
        const context = { input: process.stdin, output: process.stderr, signal };
        creds = {
          username: (await input({ message: 'Username', validate: value => !!value.trim() }, context)).trim(),
          password: await password({ message: 'Password', mask: true, toggleMask: false, validate: value => !!value }, context),
        };
      } catch (error) {
        if (signal.aborted || (error instanceof Error && error.name === 'ExitPromptError')) {
          throw new KaiError('INTERRUPTED', 'Interrupted.');
        }
        throw error;
      }
    }
    const session = await auth.login(creds, !!options.browser, !!options.headed);
    if (options.save) {
      let saved = false;
      try {
        await keychain.save(creds.username, creds.password);
        saved = true;
      } catch { warn('The OS keychain is unavailable. Credentials were not saved.'); }
      if (saved) {
        config.auth.username = creds.username;
        await saveConfig(storage.configFile, config);
      }
    }
    if (options.json) json({ signedIn: true, ...session });
    else {
      console.log(session.name ? 'Signed in as ' + session.name : 'Signed in');
      console.log('Session expires ' + localTime(session.expiresAt));
    }
    return 0;
  }
  if (name === 'logout') {
    const lockLost = new AbortController();
    const logoutSignal = AbortSignal.any([signal, lockLost.signal]);
    const release = await takeLock(storage.lock, options.lockWait ?? 600, logoutSignal, error => lockLost.abort(error));
    try {
      logoutSignal.throwIfAborted();
      await auth.store.clear();
      let error: unknown;
      try {
        if ((await stat(storage.browserProfile)).isDirectory()) await clearBrowserCookies(storage.browserProfile, logoutSignal);
      } catch (cause) {
        if (!isMissing(cause)) error = cause;
      }
      logoutSignal.throwIfAborted();
      if (options.forget && config.auth.username) {
        try {
          await keychain.forget(config.auth.username);
        } catch {
          throw new KaiError('AUTH_FAILED', 'The OS keychain is unavailable. The saved credential could not be removed.');
        }
        config.auth.username = null;
        await saveConfig(storage.configFile, config);
      }
      if (error) throw error;
    } finally {
      try { await release(); } catch { warn('Could not release the request lock cleanly.'); }
    }
    if (options.json) json({ signedIn: false });
    else console.log('Signed out.');
    return 0;
  }
  if (name === 'status') {
    await auth.load();
    const session = auth.store.hasCookies() ? await auth.check().catch(error => {
      if (error instanceof KaiError && error.code === 'AUTH_BAD_CREDENTIALS') return null;
      throw error;
    }) : null;
    const rejected = await rejectedCredentials(storage.credsRejected);
    let saved = false;
    if (config.auth.username) {
      try { saved = !!await keychain.get(config.auth.username); } catch { warn('The OS keychain is unavailable.'); }
    }
    const status = {
      signedIn: !!session, name: session?.name ?? null, sessionExpiresAt: session?.expiresAt ?? null,
      jwtExpiresAt: auth.store.jwt ? new Date(auth.store.jwt.exp * 1000).toISOString() : null,
      credentialsSaved: saved, paths: storage, bundle: (await getCachedEndpoints(storage.endpoints))?.bundle ?? null,
      credentialsRejectedAt: rejected?.at,
    };
    if (options.json) json(status);
    else {
      console.log('Signed in: ' + (status.signedIn ? 'yes' : 'no') + (status.name ? ' (' + status.name + ')' : ''));
      console.log('Session expires: ' + localTime(status.sessionExpiresAt));
      console.log('JWT expires: ' + localTime(status.jwtExpiresAt));
      console.log('Credentials saved: ' + (saved ? 'yes' : 'no'));
      if (rejected) console.log('Saved password rejected: ' + rejectionTime(rejected));
      console.log('Cached bundle: ' + (status.bundle ?? 'none'));
      for (const [name, path] of Object.entries(storage)) console.log(name + ': ' + path);
    }
    return 0;
  }
  if (name === 'doctor') {
    const checks: { name: string; ok: boolean; required: boolean; detail?: string }[] = [];
    const check = async (name: string, required: boolean, fn: () => Promise<string | boolean> | string | boolean) => {
      signal.throwIfAborted();
      try {
        const value = await fn();
        checks.push({ name, ok: value !== false, required, ...(typeof value === 'string' ? { detail: value } : {}) });
      } catch (error) {
        signal.throwIfAborted();
        checks.push({ name, ok: false, required, detail: error instanceof KaiError ? error.message : 'Unavailable.' });
      }
    };
    await check('Node version ≥ 22.13', true, () => {
      const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
      return (major > 22 || (major === 22 && minor >= 13)) && process.versions.node;
    });
    await check('Config readable', true, () => {
      if (configError) throw configError;
      return true;
    });
    await check('Config directory writable', true, async () => {
      await mkdir(storage.config, { recursive: true, mode: 0o700 });
      await access(storage.config, constants.W_OK);
      return storage.config;
    });
    await check('Keychain available', false, async () => {
      await keychain.get(config.auth.username ?? '__kai_availability_check__');
      return true;
    });
    await check('Session present', true, async () => { await auth.load(); return auth.store.hasCookies(); });
    await check('get-session', true, async () => !!await auth.check());
    await check('Token', true, async () => {
      await auth.ensure();
      return (auth.store.jwt?.exp ?? 0) * 1000 > Date.now();
    });
    await check('Discovery', true, async () => {
      if (!auth.store.jwt) return false;
      return Object.keys((await discovery.endpoints(options.rediscover)).fns).join(', ');
    });
    await check('Quota fetch', true, async () => {
      if (!auth.store.jwt) return false;
      await data.quota();
      return true;
    });
    await check('Browser channel available', false, async () => (await availableBrowserChannels()).join(', ') || false);
    const ok = checks.every(item => item.ok || !item.required);
    const rejected = await rejectedCredentials(storage.credsRejected);
    if (options.json) json({ ok, checks, warnings, credentialsRejectedAt: rejected?.at });
    else {
      for (const item of checks) {
        console.log((item.ok ? 'PASS ' : 'FAIL ') + item.name + (!item.required ? ' (optional)' : '') +
          (item.detail ? ' — ' + item.detail : ''));
      }
      if (rejected) console.log('Saved password rejected: ' + rejectionTime(rejected));
    }
    return ok ? 0 : 1;
  }

  await auth.ensure();
  if (name === 'quota') {
    const [quota, economy] = await allSettledOrThrow([data.quota(), data.economy()] as const);
    if (options.json) json({ ...quota, economy: {
      enabled: economy?.enabled ?? null, allowedModelIds: economy?.allowedModelIds ?? [], fallbackModelId: economy?.fallbackModelId ?? null,
    } });
    else {
      // "combined" is the figure in the site's own top-left bar. It resets with the daily bucket;
      // "weekly" is a separate bucket that has read 0% used so far (2026-11-23).
      console.log(quotaBar('today   ', quota.daily));
      console.log(quotaBar('site bar', quota.combined));
      console.log(quotaBar('weekly  ', quota.weekly));
      console.log('Economy Mode: ' + (!economy ? 'unknown' : economy.enabled ? 'on' + (economy.title ? ' — ' + economy.title : '') : 'off'));
    }
    return 0;
  }
  const [estimates, economy, history] = await allSettledOrThrow([
    data.estimates(), data.economy(), readHistory(storage.history),
  ] as const);
  const rows = Object.entries(estimates).map(([id, estimate]) => ({
    id, ...estimate, multiplier: modelMultiplier(history, id) ?? null,
    economyBlocked: !!economy?.enabled && !economy.allowedModelIds.includes(id),
  }));
  rows.sort((a, b) => (options.sort === 'cost' ? a.weeklyPercent - b.weeklyPercent : 0) || a.id.localeCompare(b.id));
  if (options.json) json(rows);
  else {
    const width = Math.max(8, ...rows.map(row => row.id.length)) + 2;
    const row = (id: string, message: string, tokens: string, multiplier: string) =>
      id.padEnd(width) + message.padEnd(16) + tokens.padEnd(17) + multiplier;
    console.log(row('Model', '%week/message', '%week/100k', 'Multiplier'));
    for (const model of rows) {
      console.log(row(model.id, String(model.weeklyPercent), String(model.weeklyPercentPer100kTokens),
        (model.multiplier === null ? '—' : round(model.multiplier) + 'x') + (model.economyBlocked ? ' (economy blocked)' : '')));
    }
  }
  return 0;
}

function localTime(time: string | number | null) {
  return time === null ? 'unknown' : new Date(time).toLocaleString();
}

function quotaBar(name: string, quota: QuotaBucket) {
  const filled = Math.max(0, Math.min(20, Math.round(quota.remainingPercent / 5)));
  const minutes = Math.ceil(Math.max(0, quota.resetAt - Date.now()) / 60_000);
  return name + ' [' + '#'.repeat(filled) + '.'.repeat(20 - filled) + '] ' + round(quota.remainingPercent) +
    '% remaining · resets ' + localTime(quota.resetAt) + ' (in ' + Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm)';
}
