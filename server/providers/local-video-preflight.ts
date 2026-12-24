import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import copy from '../../shared/local-video-errors.json' with { type: 'json' };
import { localFailure, LocalVideoRequestError } from './local-diagnostics.ts';

export class LocalVideoError extends LocalVideoRequestError {
  readonly code: string;
  readonly status?: number;

  constructor(reason: keyof typeof copy, status?: number, label?: string) {
    super([label, status && 'HTTP ' + status, copy[reason]['en-US']].filter(Boolean).join(' · '));
    const missing = reason === 'node' || reason === 'model' || reason === 'endpoint' ? reason : undefined;
    const source = reason === 'node' || reason === 'endpoint' ? 'endpoint_unsupported'
      : reason === 'model' ? 'engine_not_ready' : reason === 'response' ? 'backend_response' : reason;
    this.code = 'local_video_' + source;
    this.status = status;
    localFailure(this, source, status, missing);
  }
}

export async function submitLocalVideo(url: string, init: RequestInit, request: typeof fetch = fetch) {
  init.signal?.throwIfAborted();
  let response: Response;
  try {
    response = await request(url, init);
  } catch (error) {
    init.signal?.throwIfAborted();
    if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) throw error;
    throw new LocalVideoError('connection_failed');
  }
  if (response.ok) return response;
  const status = response.status;
  await response.body?.cancel();
  if (status === 404 || status === 405) {
    const route = new URL(url).pathname.endsWith('/prompt') ? '/prompt' : '/v1/videos';
    throw new LocalVideoError('endpoint', status, route);
  }
  if (status === 503) throw new LocalVideoError('engine_not_ready', status);
  if (status === 400 || status === 422) throw new LocalVideoError('invalid_request', status);
  throw new LocalVideoError('response', status);
}

async function discover(url: string, headers: Record<string, string>, signal?: AbortSignal, request: typeof fetch = fetch) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(3000);
  try {
    const response = await request(url, {
      method: 'GET', headers: { Accept: 'application/json', ...headers }, redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    return await response.json() as unknown;
  } catch {
    // fail-open: older services can accept jobs without discovery.
    signal?.throwIfAborted();
    return;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function modelVariant(id: string) {
  const variant = /(?:^|[/\\_-])(?:minimax[-_])?h3[-_](fl2va|t2va|ref2va|image)(?:[._/\\-]|$)/i.exec(id)?.[1]?.toLowerCase();
  return variant === 't2va' ? 'fl2va' : variant;
}

export function builtInVideoVariant(model: string) {
  return /^local\/minimax-h3-(fl2va|ref2va)$/i.exec(model)?.[1]?.toLowerCase();
}

export function resolveVideoModel(ids: string[], requested: string, combo = false) {
  if (ids.includes(requested)) return requested;
  const variant = builtInVideoVariant(requested);
  if (!variant) return;
  const matches = ids.filter(id => modelVariant(id) === variant);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return;
  // An engine can advertise a generic alias or serve a default checkpoint.
  if (ids.length ? ids.some(id => !modelVariant(id)) : !combo) return;
  throw new LocalVideoError('model', undefined, 'MiniMax H3 ' + variant.toUpperCase());
}

export async function videoModelIds(v1: string, headers: Record<string, string>, signal?: AbortSignal) {
  const info = await discover(v1 + '/models', headers, signal);
  signal?.throwIfAborted();
  if (!record(info) || info.error || info.has_more || !Array.isArray(info.data)) return [];
  const ids: string[] = [];
  for (const item of info.data) {
    if (!record(item) || typeof item.id !== 'string' || !item.id.trim()) return [];
    ids.push(item.id.trim());
  }
  return ids;
}

function modelOptions(node: unknown, key: string) {
  if (!record(node) || !record(node.input)) return;
  const { required, optional } = node.input;
  const field = (record(required) && required[key]) || (record(optional) && optional[key]);
  if (!Array.isArray(field)) return;
  const choices = field[0] === 'COMBO' ? field[1]?.options : field[0];
  if (Array.isArray(choices) && choices.every(value => typeof value === 'string' && value.trim())) return choices as string[];
}

export async function comfyVideoPlan(base: string, headers: Record<string, string>, model: string, images: boolean, signal?: AbortSignal) {
  const info = await discover(base + '/object_info', headers, signal);
  signal?.throwIfAborted();
  const catalog = record(info) ? info : {};
  const keys = Object.keys(catalog);
  const known = keys.some(key => /^(?:MiniMaxH3|FreeVideo|LoadImage$|SaveVideo$|VHS_|KSampler$)/i.test(key)
    || (record(catalog[key]) && record(catalog[key].input)));
  const freeVideoNode = keys.find(key => /^(FreeVideoMiniMaxH3|FreeVideoGenerate|MiniMaxH3Generate)$/i.test(key));
  const saveNode = keys.includes('SaveVideo') ? 'SaveVideo' : 'VHS_VideoCombine';
  const loader = freeVideoNode ?? 'MiniMaxH3Loader';
  const complete = record(info) && known && !('error' in info) && Object.values(info).every(record);
  if (complete) {
    const required = freeVideoNode ? [loader] : [loader, 'MiniMaxH3Sampler'];
    required.push(saveNode);
    if (images) required.push('LoadImage');
    const missing = required.filter(key => !keys.includes(key));
    if (missing.length) throw new LocalVideoError('node', undefined, missing.join(', '));
  }
  const options = complete ? modelOptions(catalog[loader], freeVideoNode ? 'model' : 'model_name') : undefined;
  const fallback = freeVideoNode ? model : model.includes('ref2va') ? 'minimax-h3-ref2va' : 'minimax-h3-fl2va';
  return {
    discovered: info !== undefined,
    freeVideoNode,
    saveNode,
    checkpoint: (options && resolveVideoModel(options, model, true)) ?? fallback,
  };
}

export async function loadCustomWorkflowTemplate(spec: string | undefined, vars: Record<string, string | number>): Promise<Record<string, unknown> | null> {
  if (!spec) return null;

  let rawText = spec;
  if (!spec.startsWith('{') && existsSync(spec)) {
    rawText = await readFile(spec, 'utf8');
  }

  let substituted = rawText;
  for (const [key, val] of Object.entries(vars)) {
    const token = `{{${key}}}`;
    const replacement = typeof val === 'number' ? String(val) : JSON.stringify(val).slice(1, -1);
    substituted = substituted.split(token).join(replacement);
  }
  return JSON.parse(substituted) as Record<string, unknown>;
}
