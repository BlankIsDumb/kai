import { spawn } from 'node:child_process';

function stripClipboardControls(text: string) {
  let state: 'text' | 'escape' | 'intermediate' | 'csi' | 'osc' | 'string' = 'text';
  let stringEscape = false;
  let out = '';
  for (const char of text) {
    const byte = char.charCodeAt(0);
    if (state === 'osc' || state === 'string') {
      // OSC also accepts BEL. The other control strings end only at ST.
      if (char === '\x9c' || stringEscape && char === '\\' || state === 'osc' && char === '\x07') state = 'text';
      stringEscape = char === '\x1b';
      continue;
    }
    if (state === 'csi') {
      if (byte >= 0x20 && byte <= 0x3f) continue;
      state = 'text';
      if (char !== '\x1b' && byte <= 0x7f) continue;
      // A C0 aborts the CSI. ESC and C1 introducers can start a new
      // sequence here, so let the text-state dispatch handle those bytes.
    }
    if (state === 'escape' || state === 'intermediate') {
      if (state === 'escape' && (char === '[' || char === ']' || /^[PX^_]$/u.test(char))) {
        state = char === '[' ? 'csi' : char === ']' ? 'osc' : 'string';
        continue;
      }
      if (byte >= 0x20 && byte <= 0x2f) {
        state = 'intermediate';
        continue;
      }
      state = 'text';
      // LF and Tab interrupt ESC and still belong to the clipboard text.
      if (char !== '\x1b' && char !== '\n' && char !== '\t' && byte <= 0x7f) continue;
    }
    if (char === '\x1b') state = 'escape';
    else if (char === '\x9b') state = 'csi';
    else if (char === '\x9d') state = 'osc';
    else if (/^[\x90\x98\x9e\x9f]$/u.test(char)) state = 'string';
    else if (char === '\n' || char === '\t' || byte >= 0x20 && (byte < 0x7f || byte > 0x9f)) out += char;
  }
  return out;
}

export function clipboardText(text: string, redact: (text: string) => string) {
  return redact(stripClipboardControls(redact(text).replace(/\r\n?/gu, '\n')));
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
