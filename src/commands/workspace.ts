import { createColors } from 'picocolors';
import { KaiError } from '../errors.js';
import { json, type OutputOptions } from '../output.js';
import { paths } from '../paths.js';
import { parseChatRef } from '../util/chatref.js';
import { emptyAnswer, emptyWorkspace, lastWrittenFiles, namedVersions, savedLine, saveWorkspace, sortedWorkspace,
  workspaceLines } from '../util/workspace.js';
import { redactError, threadClient } from './threads.js';

const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');

async function workspaceClient(ref: string, options: OutputOptions, signal: AbortSignal) {
  if (options.streamJson) throw new KaiError('USAGE', '--stream-json is only available for ask.');
  const client = await threadClient(options, signal, paths(), false);
  const { auth, refs, redact } = client;
  try {
    await auth.load();
    parseChatRef(ref, redact);
    await auth.ensureCookies(signal);
    return { ...client, thread: await refs.resolveChat(ref) };
  } catch (error) {
    redactError(error, redact);
  }
}

export async function filesCommand(ref: string, options: OutputOptions, signal: AbortSignal) {
  const { thread, threads, redact } = await workspaceClient(ref, options, signal);
  try {
    const files = await threads.listWorkspace(thread.id, signal);
    if (options.json) json(sortedWorkspace(files).map(file => ({
      ...file, createdAt: new Date(file.createdAt).toISOString(), updatedAt: new Date(file.updatedAt).toISOString(),
    })), redact);
    else process.stdout.write(workspaceLines(files, line => clean(redact(line))).join('\n') + '\n');
    return 0;
  } catch (error) {
    redactError(error, redact);
  }
}

export async function pullCommand(ref: string, names: string[], options: OutputOptions & { all?: boolean; to?: string },
  signal: AbortSignal,
) {
  if (options.all && names.length) throw new KaiError('USAGE', 'Choose either --all or named workspace files.');
  const base = process.cwd();
  const { thread, threads, redact, warn } = await workspaceClient(ref, options, signal);
  try {
    const workspace = options.all || names.length > 0;
    const files = workspace ? namedVersions(await threads.listWorkspace(thread.id, signal), names)
      : lastWrittenFiles(await threads.getMessages(thread.id));
    if (!files.length && !options.json) process.stdout.write((workspace ? emptyWorkspace : emptyAnswer) + '\n');
    const { dim } = createColors(process.stdout.isTTY === true && process.env.NO_COLOR === undefined);
    const result = await saveWorkspace(threads, files, { base, id: thread.id, title: thread.title, to: options.to },
      warn, file => { if (!options.json) process.stdout.write(dim(clean(redact(savedLine(file)))) + '\n'); }, signal);
    if (options.json) json(result, redact);
    return 0;
  } catch (error) {
    redactError(error, redact);
  }
}
