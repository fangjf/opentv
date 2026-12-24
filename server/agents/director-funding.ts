import { agentModelRequest } from '../../shared/agent-model-id.ts';
import { DEFAULT_MODEL_BY_MODALITY } from '../../shared/model-defaults.ts';
import { fetchOpenDesignJson, getOpenDesignBearer, loadOpenDesignCatalog, OPENDESIGN_WORKSPACES_PATH } from '../providers/opendesign.ts';
import type { AgentModelInfo, AgentModelSource } from './pi-contract.ts';
import type { ProviderService } from '../providers/store.ts';

// Allow one regional round trip. Even a stalled catalog or account lookup
// must not hold the composer for a second. Link still owns final admission.
const deadlineMs = 800;

export type PiSelection = { source: AgentModelSource; model: AgentModelInfo };
type Preview = { blocked: boolean; selection?: PiSelection };
type Route = { modelId: string; workspaceId?: string; selection?: PiSelection };

export function confirmedShortfall(data: unknown, workspaceId: string, modelId: string) {
  if (!data || typeof data !== 'object') return false;
  const row = data as Record<string, unknown>;
  const snapshot = row.fundingSnapshot as { validUntil?: string } | undefined;
  return row.schemaVersion === 1 && row.workspaceId === workspaceId && row.modelId === modelId &&
    typeof row.workspaceMemberId === 'string' && Boolean(row.workspaceMemberId.trim()) &&
    row.fundingCheck === 'insufficient' && row.taskCheck === 'insufficient' && row.funding === 'gateway' &&
    (snapshot === undefined || Date.parse(snapshot?.validUntil ?? '') > Date.now()) &&
    typeof row.balanceUsd === 'string' && /^-?\d+(\.\d+)?$/.test(row.balanceUsd) &&
    Number.isFinite(Number(row.balanceUsd)) && Number(row.balanceUsd) <= 0;
}

async function resolvePlatform(providers: ProviderService, requested: string, pi: boolean, signal: AbortSignal): Promise<Route | undefined> {
  if (requested === 'default') requested = '';
  const request = agentModelRequest(requested);
  if (request.providerId) return;
  // The picker already names the exact Link route. Admission needs only its
  // ID. Dispatch still resolves the live catalog and checks availability.
  if (pi && requested.startsWith('opendesign:')) {
    const profile = await providers.getAgentLinkProfile('turn');
    if (!profile?.runtimeKey) return;
    return { modelId: requested.slice('opendesign:'.length), workspaceId: profile.workspaceId };
  }
  if (pi) {
    if (requested && requested !== DEFAULT_MODEL_BY_MODALITY.text) return;
    const { createVelaModelSource, selectAgentModel } = await import('./pi-models.ts');
    signal.throwIfAborted();
    // Automatic routing needs the picker's scoped catalog to select the same default.
    const account = createVelaModelSource(providers.getAgentLinkProfile('turn'), loadOpenDesignCatalog);
    const { source, model } = await selectAgentModel(providers, requested, signal, account);
    if (source.id !== 'opentv-vela') return;
    return { modelId: model.id, workspaceId: await source.workspaceId?.(), selection: { source, model } };
  }
  const requestedModel = request.model || (await providers.getUserSettings()).defaultModels?.text;
  const { model, provider } = await providers.resolveModel(requestedModel, 'text', undefined, signal, {
    requireTextModel: Boolean(request.model && request.model !== DEFAULT_MODEL_BY_MODALITY.text),
  });
  if (provider.kind !== 'opendesign-account') return;
  return { modelId: model.id.replace(/^opendesign:/, ''), workspaceId: (await providers.getAgentLinkProfile('turn'))?.workspaceId };
}

async function check(providers: ProviderService, route: Route | undefined, scope: string | undefined, signal: AbortSignal) {
  if (!route?.workspaceId || !route.modelId || signal.aborted) return false;
  const { workspaceId, modelId } = route;
  const account = () => providers.getOpenDesignScopeOptions().then(options => getOpenDesignBearer(options, scope));
  const before = await account();
  if (before?.workspaceId !== workspaceId || signal.aborted) return false;
  const url = before.apiUrl + OPENDESIGN_WORKSPACES_PATH + '/' + encodeURIComponent(workspaceId) +
    '/billing/funding-check?modelId=' + encodeURIComponent(modelId);
  const result = await fetchOpenDesignJson(url, before.token, { workspaceId, signal });
  if (!result.ok || signal.aborted || !confirmedShortfall(result.data, workspaceId, modelId)) return false;
  const after = await account();
  return after?.workspaceId === workspaceId && after.token === before.token && !signal.aborted;
}

export async function previewDirectorFunding(
  providers: ProviderService, native: boolean, requested: string, pi: boolean, scope?: string,
): Promise<Preview> {
  if (!native) return { blocked: false };
  const controller = new AbortController();
  const deadline = Promise.withResolvers<Preview>();
  const preview: Preview = { blocked: false };
  const read = async () => {
    const route = await resolvePlatform(providers, requested, pi, controller.signal);
    if (controller.signal.aborted) return preview;
    preview.selection = route?.selection;
    return { ...preview, blocked: await check(providers, route, scope, controller.signal) };
  };
  const timer = setTimeout(() => { controller.abort(); deadline.resolve(preview); }, deadlineMs);
  try {
    return await Promise.race([read(), deadline.promise]);
  } catch {
    // fail-open: only a confirmed model-specific shortfall can block sending.
    return preview;
  } finally {
    clearTimeout(timer);
  }
}

// Creation and dispatch are separate requests. Hand the route to the matching
// first turn once, without persisting credentials or caching a denial.
export type FirstTurn = { requested: string; scope?: string; pi: boolean; selection?: PiSelection };

export async function prepareFirstTurn(
  pending: Map<string, FirstTurn>, id: string, providers: ProviderService, pi: boolean,
  scope: string | undefined, requested: string,
) {
  const preview = await previewDirectorFunding(providers, true, requested, pi, scope);
  if (preview.blocked) return true;
  const entry = { requested, scope, pi, selection: preview.selection };
  pending.set(id, entry);
  setTimeout(() => { if (pending.get(id) === entry) pending.delete(id); }, 10_000).unref();
  return false;
}

export async function consumeFirstTurn(
  pending: Map<string, FirstTurn>, id: string, providers: ProviderService, requested: string, pi: boolean, scope?: string,
): Promise<Preview> {
  const entry = pending.get(id);
  pending.delete(id);
  if (entry && entry.requested === requested && entry.scope === scope && entry.pi === pi) {
    return { blocked: false, selection: entry.selection };
  }
  return previewDirectorFunding(providers, true, requested, pi, scope);
}
