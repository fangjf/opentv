import type { HostInstallRecord } from './hosts.ts';
import { authorization, isStudioEndpoint, type McpSession } from './session.ts';

export type McpHostConnectionStatus =
  | 'connected'
  | 'outdated'
  | 'not_installed'
  | 'external_conflict'
  | 'handoff_ready';

export interface McpHostStatusSummary {
  host: string;
  status: McpHostConnectionStatus;
  transport?: 'stdio' | 'http';
  configFile?: string;
  configExists: boolean;
  skillsDirectory?: string;
  installedSkills: string[];
  availableSkills: string[];
  skillsUpToDate: boolean;
  launcherUpToDate: boolean;
  autoConnected?: boolean;
  dismissed?: boolean;
  updatedAt?: string;
  reason?: string;
}

export interface InspectMcpHostsResult {
  translocated: boolean;
  launcherPath: string;
  launcherExists: boolean;
  launcherUpToDate: boolean;
  availableSkills: string[];
  appVersion: string;
  lastSyncedAt?: string;
  lastAutoConnectAt?: string;
  autoConnectedHosts: string[];
  dismissedHosts: string[];
  hosts: Record<string, McpHostStatusSummary>;
  clientEndpoints?: Record<string, string>;
}

// Never publish arbitrary stored URLs or copy an external client's configuration.
// Keep the same local endpoint rules used by Studio's session checks.
export function clientEndpoints(
  saved: Record<string, HostInstallRecord>,
  statuses: InspectMcpHostsResult['hosts'],
): Record<string, string> {
  const endpoints = new Map<string, string>();
  for (const [host, record] of Object.entries(saved)) {
    const status = statuses[host];
    if (!status || status.transport !== 'http' || status.status === 'external_conflict') continue;
    if (record.transport !== 'http' || !record.chosenEndpoint) continue;
    if (typeof record.endpoint !== 'string' || !isStudioEndpoint(record.endpoint)) continue;
    endpoints.set(host, new URL(record.endpoint).origin + '/mcp');
  }
  if (!statuses.dsh && endpoints.has('deepseek')) endpoints.set('dsh', endpoints.get('deepseek')!);
  return Object.fromEntries(endpoints);
}

export function clientHttpSettings(
  endpoint: string,
  session?: McpSession,
  overrides: Record<string, string> = {},
) {
  const entry = (host: string) => {
    const url = overrides[host] ?? endpoint;
    const headers = authorization(url, session);
    return { url, ...(headers.Authorization ? { headers } : {}) };
  };
  const command = (host: string) => {
    const custom = overrides[host];
    return 'npm run setup -- --host ' + host + ' --transport http' +
      (custom ? ' --endpoint ' + JSON.stringify(custom) : '');
  };
  return { entry, command };
}
