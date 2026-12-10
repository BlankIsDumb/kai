import { spawn } from 'node:child_process';

const escapes = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)|\x1b[ -/]*[0-~]/gu;

export function clipboardText(text: string, redact: (text: string) => string) {
  return redact(redact(text).replace(/\r\n?/gu, '\n').replace(escapes, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, ''));
}

const setClipboard = '[Console]::InputEncoding=[Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())';

function clipboardTools(platform: NodeJS.Platform): [string, string[]][] {
  switch (platform) {
    case 'darwin': return [['pbcopy', []]];
    case 'win32': return [['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', setClipboard]]];
    case 'linux': return [['wl-copy', []], ['xclip', ['-selection', 'clipboard']]];
    default: return [];
  }
}

function tryClipboard(tool: string, args: string[], bytes: Buffer, signal: AbortSignal): Promise<string | undefined> {
  return new Promise(resolve => {
    const child = spawn(tool, args, { shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const finish = (reason?: string) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(reason);
    };
    const abort = () => { child.kill(); finish('(cancelled)'); };
    const timer = setTimeout(() => { child.kill(); finish(tool + ' timed out'); }, 5000);
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', error => finish(tool + ': ' + ((error as NodeJS.ErrnoException).code ?? 'failed to start')));
    child.once('close', code => finish(code === 0 ? undefined : tool + ' exited with ' + (code ?? 'a signal')));
    // A child that exits early may close stdin before its exit/error event.
    child.stdin?.on('error', () => {});
    if (signal.aborted) abort();
    else child.stdin?.end(bytes);
  });
}

export async function copyClipboard(text: string, signal: AbortSignal, platform = process.platform) {
  const bytes = Buffer.from(text, 'utf8');
  let reason: string | undefined = 'no clipboard tool for this platform';
  for (const [tool, args] of clipboardTools(platform)) {
    signal.throwIfAborted();
    try { reason = await tryClipboard(tool, args, bytes, signal); }
    catch { reason = tool + ' failed to start'; }
    signal.throwIfAborted();
    if (!reason) return;
  }
  return reason;
}
