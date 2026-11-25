import { extname } from 'node:path';
import { KaiError, readObject } from '../errors.js';
import type { Http } from './http.js';

export const uploadExtensions: ReadonlySet<string> = new Set((
  'md mdx txt csv tsv log tex js jsx ts tsx py java c cpp go rs php rb swift kt dart sql sh toml ini vue svelte css ' +
  'scss html xml json yaml yml docx xlsx pdf png jpg jpeg gif webp'
).split(' '));
export const maxUploadBytes = 5 * 1024 * 1024;
export const maxFilesPerMessage = 10;

export type Upload = { key: string; name: string; mimeType: string; size: number; pdfPages?: number };
const mimeTypes = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'],
  ['pdf', 'application/pdf'], ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
]);
const extension = (name: string) => extname(name).slice(1).toLowerCase();
export const allowsBinaryUpload = (name: string) => mimeTypes.has(extension(name));

export function uploadName(path: string, isText: boolean): string {
  if (uploadExtensions.has(extension(path))) return path;
  if (isText) return path + '.txt';
  throw new KaiError('USAGE', binaryUploadMessage(path));
}

export const binaryUploadMessage = (path: string) =>
  'Cannot attach ' + path + ": binary files other than images, PDF, DOCX and XLSX aren't supported.";

export function mimeFor(name: string): string {
  return mimeTypes.get(extension(name)) ?? (extension(name) === 'json' ? 'application/json' : 'text/plain');
}

export async function uploadFile(http: Http, file: { name: string; bytes: Uint8Array }, signal?: AbortSignal): Promise<Upload> {
  signal?.throwIfAborted();
  const mimeType = mimeFor(file.name);
  const body = new FormData();
  body.append('file', new Blob([Uint8Array.from(file.bytes)], { type: mimeType }), file.name);
  body.append('fileName', file.name);
  const response = await http.request('/api/files/upload', { method: 'POST', body, signal: http.shortSignal(signal) });
  if (response.status === 400) {
    let data: Record<string, unknown> | undefined;
    try { data = readObject(await http.json(response)); }
    catch (error) {
      if (!(error instanceof KaiError) || error.code !== 'SITE_CHANGED') throw error;
    }
    if (typeof data?.error === 'string') {
      throw new KaiError('USAGE', http.redact('The site rejected ' + file.name + ': ' + data.error));
    }
  }
  if (!response.ok) {
    if (!response.bodyUsed) await response.body?.cancel();
    throw new KaiError('API_ERROR', 'Upload failed (HTTP ' + response.status + ').');
  }
  const data = readObject(await http.json(response));
  if (typeof data?.key !== 'string' || !data.key.trim()) {
    throw new KaiError('SITE_CHANGED', 'The upload reply had no file key.');
  }
  http.hide(data.key);
  const pages = readObject(data.pdf)?.pageCount;
  return { key: data.key, name: file.name, mimeType, size: file.bytes.byteLength,
    ...(typeof pages === 'number' && Number.isFinite(pages) ? { pdfPages: pages } : {}) };
}
