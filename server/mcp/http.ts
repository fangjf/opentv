import { BRAND } from '../../shared/brand.ts';
import type { McpSession } from './session.ts';
import { clientHttpSettings, type InspectMcpHostsResult } from './client-settings.ts';
import { stringify as stringifyYaml } from 'yaml';
import { mediaType, trustedSource, type Peer } from '../request-guard.ts';
import { sessions, fallbackState, createSession, type HttpSessionRecord } from './http-sessions.ts';
import path from 'node:path';
import { buildCursorMcpDeeplink, buildVsCodeMcpDeeplink } from '../../shared/external-urls.ts';
import { closeEventStreamOnAbort } from '../events.ts';
import { mcpArgs } from '../paths.ts';
import type { AgentRuntime } from '../agents/runtime.ts';
import type { ProjectStore } from '../projects/store.ts';
import type { TemplateStore } from '../projects/templates.ts';
import type { ProviderService } from '../providers/store.ts';
import type { SkillStore } from '../skills/store.ts';
import type { WorkflowExecutor } from '../workflows/executor.ts';
import type { AdaptService } from '../remake/adapt.ts';
import {
  DEFAULT_MCP_TOOL_TIMEOUT_SEC,
  isMacAppTranslocated,
  OPENTV_INSTALLER_APP_VERSION,
  resolveExternalNodeRuntime,
  type McpHostStatusSummary,
} from './hosts.ts';
import { resolveOpenTvHome } from './runtime-state.ts';
import { extractRequestTrackingContext, type OpenTvTracker } from '../tracking.ts';
import {
  callOpenTvMcpTool,
  listMcpResourceCatalog,
  listMcpResourceCatalogAsync,
  listMcpToolCatalog,
  listMcpToolSchemas,
  mcpClientApp,
  mcpServerInfo,
  OPENTV_MCP_INSTRUCTIONS,
  readMcpResourceByUri,
  type McpDeps,
  type McpResourceCatalogEntry,
  type McpToolCatalogEntry,
} from './tools.ts';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export interface McpClientNativePlugin {
  pathHint: string;
  startCommand: string;
  configText: string;
}

export interface McpClientSnippet {
  id: string;
  hostId: string;
  name: string;
  format: 'json' | 'toml' | 'yaml';
  pathHint: string;
  setupCommand: string;
  stdioSetupCommand: string;
  httpSetupCommand: string;
  supportsOneClickSetup?: boolean;
  deeplinkUrl?: string;
  stdioDeeplinkUrl?: string;
  httpDeeplinkUrl?: string;
  pluginInstallCommand?: string;
  connection?: McpHostStatusSummary;
  nativePlugin?: McpClientNativePlugin;
  configText: string;
  stdioConfigText: string;
  httpConfigText: string;
  httpEndpoint?: string;
}

export interface McpClientConfigsResult {
  endpoint: string;
  stdioCommand: string;
  managedLauncherPath: string;
  recommendedTimeoutSec: number;
  translocated?: boolean;
  appVersion?: string;
  availableSkills?: string[];
  lastSyncedAt?: string;
  hostStatuses?: Record<string, McpHostStatusSummary>;
  clients: McpClientSnippet[];
  tools: McpToolCatalogEntry[];
  resources: McpResourceCatalogEntry[];
}

export function getClientConfigs(
  baseUrl: string,
  repoDir: string,
  resourcesOverride?: McpResourceCatalogEntry[], session?: McpSession,
  install?: Pick<InspectMcpHostsResult, 'launcherPath' | 'clientEndpoints'>,
): McpClientConfigsResult {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const endpoint = `${normalizedBase}/mcp`;
  const http = clientHttpSettings(endpoint, session, install?.clientEndpoints);
  const args = mcpArgs(repoDir);
  const managedLauncherPath = install?.launcherPath ?? path.join(resolveOpenTvHome(), 'run-mcp.mjs');
  const externalNode = resolveExternalNodeRuntime();
  const stdioCommand = `node ${args.map(arg => arg.startsWith('--') ? arg : `"${arg}"`).join(' ')}`;
  const codexEnvBlock = externalNode.env
    ? `\n\n[mcp_servers.opentv.env]\n${Object.entries(externalNode.env)
        .map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`)
        .join('\n')}`
    : '';

  const claudeStdio = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          type: 'stdio',
          command: externalNode.command,
          args: [managedLauncherPath],
          ...(externalNode.env ? { env: externalNode.env } : {}),
        },
      },
    },
    null, 2,
  );
  const claudeHttp = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          type: 'http',
          ...http.entry('claude'),
        },
      },
    },
    null, 2,
  );

  const codexStdio = `[mcp_servers.opentv]\ncommand = ${JSON.stringify(externalNode.command)}\nargs = ${JSON.stringify([managedLauncherPath])}\ntool_timeout_sec = ${DEFAULT_MCP_TOOL_TIMEOUT_SEC}${codexEnvBlock}`;
  const codex = http.entry('codex');
  const codexHttp = `[mcp_servers.opentv]\nurl = ${JSON.stringify(codex.url)}${codex.headers ? '\nhttp_headers = { Authorization = ' + JSON.stringify(codex.headers.Authorization) + ' }' : ''}\ntool_timeout_sec = ${DEFAULT_MCP_TOOL_TIMEOUT_SEC}`;

  const agyStdio = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          command: externalNode.command,
          args: [managedLauncherPath],
          ...(externalNode.env ? { env: externalNode.env } : {}),
          timeoutSeconds: DEFAULT_MCP_TOOL_TIMEOUT_SEC,
        },
      },
    },
    null, 2,
  );
  const agyHttp = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          ...http.entry('agy'),
          timeoutSeconds: DEFAULT_MCP_TOOL_TIMEOUT_SEC,
        },
      },
    },
    null, 2,
  );

  const cursorStdioEntry = {
    command: externalNode.command,
    args: [managedLauncherPath],
    ...(externalNode.env ? { env: externalNode.env } : {}),
  };
  const cursorHttpEntry = http.entry('cursor');
  const cursorStdio = JSON.stringify(
    {
      mcpServers: {
        opentv: cursorStdioEntry,
      },
    },
    null, 2,
  );
  const cursorHttp = JSON.stringify(
    {
      mcpServers: {
        opentv: cursorHttpEntry,
      },
    },
    null,
    2,
  );
  const cursorStdioDeeplink = buildCursorMcpDeeplink('opentv', cursorStdioEntry);
  const cursorHttpDeeplink = cursorHttpEntry.headers ? '' : buildCursorMcpDeeplink('opentv', cursorHttpEntry);

  const claudeDesktopStdio = JSON.stringify(
    {
      mcpServers: {
        opentv: cursorStdioEntry,
      },
    },
    null,
    2,
  );
  const claudeDesktopHttp = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          ...http.entry('claude-desktop'),
        },
      },
    },
    null,
    2,
  );

  const vscodeStdioEntry = {
    name: 'opentv',
    type: 'stdio',
    command: externalNode.command,
    args: [managedLauncherPath],
    ...(externalNode.env ? { env: externalNode.env } : {}),
  };
  const vscodeHttpEntry = { name: 'opentv', type: 'http', ...http.entry('vscode') };
  const vscodeStdio = JSON.stringify(
    {
      servers: {
        opentv: {
          type: 'stdio',
          command: externalNode.command,
          args: [managedLauncherPath],
          ...(externalNode.env ? { env: externalNode.env } : {}),
        },
      },
    },
    null,
    2,
  );
  const vscodeHttp = JSON.stringify(
    {
      servers: {
        opentv: {
          type: 'http',
          ...http.entry('vscode'),
        },
      },
    },
    null,
    2,
  );
  const vscodeStdioDeeplink = buildVsCodeMcpDeeplink(vscodeStdioEntry);
  const vscodeHttpDeeplink = vscodeHttpEntry.headers ? '' : buildVsCodeMcpDeeplink(vscodeHttpEntry);
  const claudeDesktopPathHint =
    process.platform === 'win32'
      ? '%APPDATA%\\Claude\\claude_desktop_config.json'
      : process.platform === 'linux'
        ? '~/.config/Claude/claude_desktop_config.json'
        : '~/Library/Application Support/Claude/claude_desktop_config.json';

  const hermesStdio = stringifyYaml({ mcp_servers: { opentv: {
    command: externalNode.command, args: [managedLauncherPath], ...(externalNode.env ? { env: externalNode.env } : {}),
  } } });
  const opencodeStdio = JSON.stringify(
    {
      mcp: {
        opentv: {
          type: 'local',
          command: [externalNode.command, managedLauncherPath],
          ...(externalNode.env ? { environment: externalNode.env } : {}),
          enabled: true,
        },
      },
    },
    null,
    2,
  );
  const opencodeHttp = JSON.stringify(
    {
      mcp: {
        opentv: {
          type: 'remote',
          ...http.entry('opencode'),
          enabled: true,
        },
      },
    },
    null,
    2,
  );

  const workbuddyStdio = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          command: externalNode.command,
          args: [managedLauncherPath],
          ...(externalNode.env ? { env: externalNode.env } : {}),
        },
      },
    },
    null,
    2,
  );
  const workbuddyHttp = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          type: 'http',
          ...http.entry('workbuddy'),
        },
      },
    },
    null,
    2,
  );

  const deepseekStdio = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          command: externalNode.command,
          args: [managedLauncherPath],
          ...(externalNode.env ? { env: externalNode.env } : {}),
          toolCallTimeoutMs: DEFAULT_MCP_TOOL_TIMEOUT_SEC * 1000,
        },
      },
    },
    null,
    2,
  );
  const deepseekHttp = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          type: 'http',
          ...http.entry('dsh'),
          toolCallTimeoutMs: DEFAULT_MCP_TOOL_TIMEOUT_SEC * 1000,
        },
      },
    },
    null,
    2,
  );

  const chatgptStdio = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          command: externalNode.command,
          args: [managedLauncherPath],
          ...(externalNode.env ? { env: externalNode.env } : {}),
        },
      },
    },
    null,
    2,
  );
  const chatgptHttp = JSON.stringify(
    {
      mcpServers: {
        opentv: {
          type: 'http',
          ...http.entry('chatgpt'),
          tool_timeout_sec: DEFAULT_MCP_TOOL_TIMEOUT_SEC,
        },
      },
    },
    null,
    2,
  );

  const clients: McpClientSnippet[] = [
    {
      id: 'claude-code',
      hostId: 'claude',
      name: 'Claude Code',
      format: 'json',
      pathHint: '~/.claude.json',
      setupCommand: 'npm run setup -- --host claude',
      stdioSetupCommand: 'npm run setup -- --host claude',
      httpSetupCommand: http.command('claude'),
      pluginInstallCommand:
        `claude plugin marketplace add ${BRAND.repositorySlug} && claude plugin install opentv@opentv`,
      supportsOneClickSetup: true,
      configText: claudeStdio,
      stdioConfigText: claudeStdio,
      httpConfigText: claudeHttp,
    },
    {
      id: 'codex',
      hostId: 'codex',
      name: 'Codex CLI',
      format: 'toml',
      pathHint: '~/.codex/config.toml',
      setupCommand: 'npm run setup -- --host codex',
      stdioSetupCommand: 'npm run setup -- --host codex',
      httpSetupCommand: http.command('codex'),
      pluginInstallCommand:
        `codex plugin marketplace add https://github.com/${BRAND.repositorySlug} && codex plugin add opentv@opentv`,
      supportsOneClickSetup: true,
      configText: codexStdio,
      stdioConfigText: codexStdio,
      httpConfigText: codexHttp,
    },
    {
      id: 'antigravity',
      hostId: 'agy',
      name: 'Antigravity',
      format: 'json',
      pathHint: '~/.gemini/config/mcp_config.json',
      setupCommand: 'npm run setup -- --host agy',
      stdioSetupCommand: 'npm run setup -- --host agy',
      httpSetupCommand: http.command('agy'),
      supportsOneClickSetup: true,
      configText: agyStdio,
      stdioConfigText: agyStdio,
      httpConfigText: agyHttp,
    },
    {
      id: 'cursor',
      hostId: 'cursor',
      name: 'Cursor',
      format: 'json',
      pathHint: '~/.cursor/mcp.json',
      setupCommand: 'npm run setup -- --host cursor',
      stdioSetupCommand: 'npm run setup -- --host cursor',
      httpSetupCommand: http.command('cursor'),
      deeplinkUrl: cursorStdioDeeplink,
      stdioDeeplinkUrl: cursorStdioDeeplink,
      httpDeeplinkUrl: cursorHttpDeeplink,
      supportsOneClickSetup: true,
      configText: cursorStdio,
      stdioConfigText: cursorStdio,
      httpConfigText: cursorHttp,
    },
    {
      id: 'claude-desktop',
      hostId: 'claude-desktop',
      name: 'Claude Desktop',
      format: 'json',
      pathHint: claudeDesktopPathHint,
      setupCommand: 'npm run setup -- --host claude-desktop',
      stdioSetupCommand: 'npm run setup -- --host claude-desktop',
      httpSetupCommand: http.command('claude-desktop'),
      supportsOneClickSetup: true,
      configText: claudeDesktopStdio,
      stdioConfigText: claudeDesktopStdio,
      httpConfigText: claudeDesktopHttp,
    },
    {
      id: 'vscode',
      hostId: 'vscode',
      name: 'VS Code',
      format: 'json',
      pathHint: '.vscode/mcp.json (or User mcp.json)',
      setupCommand: 'npm run setup -- --host vscode',
      stdioSetupCommand: 'npm run setup -- --host vscode',
      httpSetupCommand: http.command('vscode'),
      deeplinkUrl: vscodeStdioDeeplink,
      stdioDeeplinkUrl: vscodeStdioDeeplink,
      httpDeeplinkUrl: vscodeHttpDeeplink,
      supportsOneClickSetup: false,
      configText: vscodeStdio,
      stdioConfigText: vscodeStdio,
      httpConfigText: vscodeHttp,
    },
    {
      id: 'dsh',
      hostId: 'dsh',
      name: 'DeepSeek Harness (DSH)',
      format: 'json',
      pathHint: 'DSH MCP Config / ~/.dsh/profiles/web/cordis.patch.yml',
      setupCommand: 'npm run setup -- --host dsh',
      stdioSetupCommand: 'npm run setup -- --host dsh',
      httpSetupCommand: http.command('dsh'),
      supportsOneClickSetup: false,
      configText: deepseekStdio,
      stdioConfigText: deepseekStdio,
      httpConfigText: deepseekHttp,
      nativePlugin: {
        pathHint: '~/.dsh/profiles/web/cordis.patch.yml (or integrations/dsh/)',
        startCommand: `node --experimental-strip-types ${JSON.stringify(path.join(repoDir, 'integrations', 'dsh', 'start.ts'))}`,
        configText: `# 1) Install the native ${BRAND.displayName} DSH Cordis plugin (Sidebar + Canvas + MCP + Action Cards):
# npm run pack --prefix ${JSON.stringify(path.join(repoDir, 'integrations', 'dsh'))}
# dsh plugin --profile web add ${JSON.stringify(path.join(repoDir, 'integrations', 'dsh', 'dist', 'opentv-dsh-0.1.0.tgz'))}
#
# 2) Add to ~/.dsh/profiles/web/cordis.patch.yml:
- insert:
    - id: opentv-workspace
      name: opentv-dsh
      config:
        root: ${JSON.stringify(repoDir)}`,
      },
    },
    {
      id: 'hermes',
      hostId: 'hermes',
      name: 'Hermes Agent',
      format: 'yaml',
      pathHint: 'Hermes active profile / config.yaml',
      setupCommand: 'npm run setup -- --host hermes',
      stdioSetupCommand: 'npm run setup -- --host hermes',
      httpSetupCommand: http.command('hermes'),
      supportsOneClickSetup: true,
      configText: hermesStdio,
      stdioConfigText: hermesStdio,
      httpConfigText: stringifyYaml({ mcp_servers: { opentv: { ...http.entry('hermes') } } }),
    },
    {
      id: 'opencode',
      hostId: 'opencode',
      name: 'OpenCode',
      format: 'json',
      pathHint: '~/.config/opencode/opencode.json',
      setupCommand: 'npm run setup -- --host opencode',
      stdioSetupCommand: 'npm run setup -- --host opencode',
      httpSetupCommand: http.command('opencode'),
      supportsOneClickSetup: true,
      configText: opencodeStdio,
      stdioConfigText: opencodeStdio,
      httpConfigText: opencodeHttp,
    },
    {
      id: 'workbuddy',
      hostId: 'workbuddy',
      name: 'WorkBuddy',
      format: 'json',
      pathHint: 'WorkBuddy MCP Settings (Stdio / HTTP)',
      setupCommand: 'npm run setup -- --host workbuddy',
      stdioSetupCommand: 'npm run setup -- --host workbuddy',
      httpSetupCommand: http.command('workbuddy'),
      supportsOneClickSetup: false,
      configText: workbuddyStdio,
      stdioConfigText: workbuddyStdio,
      httpConfigText: workbuddyHttp,
    },
    {
      id: 'chatgpt',
      hostId: 'chatgpt',
      name: 'ChatGPT / Generic',
      format: 'json',
      pathHint: 'Any Streamable HTTP or Stdio MCP Host',
      setupCommand: 'npm run setup -- --host chatgpt',
      stdioSetupCommand: 'npm run setup -- --host chatgpt',
      httpSetupCommand: http.command('chatgpt'),
      supportsOneClickSetup: false,
      configText: chatgptHttp,
      stdioConfigText: chatgptStdio,
      httpConfigText: chatgptHttp,
    },
  ];

  return {
    endpoint,
    stdioCommand,
    managedLauncherPath,
    recommendedTimeoutSec: DEFAULT_MCP_TOOL_TIMEOUT_SEC,
    translocated: isMacAppTranslocated({ repoRoot: repoDir }),
    appVersion: OPENTV_INSTALLER_APP_VERSION,
    clients: clients.map(client => ({ ...client, httpEndpoint: install?.clientEndpoints?.[client.hostId] })),
    tools: listMcpToolCatalog(),
    resources: resourcesOverride ?? listMcpResourceCatalog(),
  };
}

function corsHeaders(
  allowedOrigin?: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    ...(allowedOrigin
      ? {
          'Access-Control-Allow-Origin': allowedOrigin,
          Vary: 'Origin',
        }
      : {}),
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Accept',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function jsonResponse(
  status: number,
  body: unknown,
  allowedOrigin?: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders(allowedOrigin, {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    }),
  });
}

async function handleJsonRpcMessage(
  message: any,
  deps: McpDeps,
): Promise<Record<string, unknown> | null> {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: message?.id ?? null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  // JSON-RPC notifications (e.g. notifications/initialized) have no id and return no payload.
  if (message.id === undefined || message.id === null) {
    return null;
  }

  const ok = (result: unknown) => ({
    jsonrpc: '2.0',
    id: message.id,
    result,
  });

  const err = (code: number, msg: string) => ({
    jsonrpc: '2.0',
    id: message.id,
    error: { code, message: msg },
  });

  switch (message.method) {
    case 'initialize': {
      const requested = message.params?.protocolVersion;
      const protocolVersion =
        typeof requested === 'string' &&
        (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
      return ok({
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: mcpServerInfo(),
        instructions: OPENTV_MCP_INSTRUCTIONS,
      });
    }

    case 'ping':
      return ok({});

    case 'tools/list':
      return ok({
        tools: listMcpToolSchemas(Boolean(deps.turn)),
      });

    case 'tools/call': {
      const name = message.params?.name;
      if (typeof name !== 'string' || !name) {
        return err(-32602, 'Invalid params: tool name is required');
      }
      const args = message.params?.arguments ?? {};
      const result = await callOpenTvMcpTool(name, args, deps);
      return ok(result);
    }

    case 'resources/list': {
      const resources = await listMcpResourceCatalogAsync(deps.skillStore);
      return ok({ resources });
    }

    case 'resources/templates/list':
      return ok({
        resourceTemplates: [
          {
            uriTemplate: 'opentv://skills/{slug}',
            name: 'opentv-skills',
            title: `${BRAND.displayName} Skill Playbooks`,
            description: `Dynamic ${BRAND.displayName} skill playbooks (SKILL.md) enabled in the Skill Marketplace.`,
            mimeType: 'text/markdown',
          },
        ],
      });

    case 'resources/read': {
      const uri = message.params?.uri;
      if (typeof uri !== 'string' || !uri) {
        return err(-32602, 'Invalid params: resource uri is required');
      }
      try {
        const resolved = await readMcpResourceByUri(uri, deps);
        if (!resolved) {
          return err(-32602, `Resource not found: ${uri}`);
        }
        return ok({
          contents: [
            {
              uri: resolved.uri,
              mimeType: resolved.mimeType,
              text: resolved.text,
            },
          ],
        });
      } catch (error) {
        return err(
          -32603,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    default:
      return err(-32601, `Method not found: ${message.method}`);
  }
}

export async function handleMcpHttp(
  req: Request,
  serverDeps: {
    studioOrigin?: string;
    onFailure?: McpDeps['onFailure'];
    peer?: Peer;
    eventsShutdown?: AbortSignal;
    store: ProjectStore;
    canAccessProject?: McpDeps['canAccessProject'];
    executor: WorkflowExecutor;
    providers: ProviderService;
    templateStore?: TemplateStore;
    adaptService?: AdaptService;
    onProjectCreated?: (projectId: string) => void | Promise<void>;
    skillStore?: SkillStore;
    agentRuntime?: Pick<AgentRuntime, 'getMcpTurn'>;
    tracker?: OpenTvTracker;
  },
): Promise<Response> {
  // This endpoint serves local agents even when Studio uses hosted REST routes.
  if (!trustedSource(req, serverDeps.peer, false)) {
    return Response.json({ error: 'Forbidden request source' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  const allowedOrigin = req.headers.get('origin') ?? undefined;
  if (req.method === 'POST' && mediaType(req) !== 'application/json') {
    return jsonResponse(415, { error: 'Content-Type must be application/json' }, allowedOrigin);
  }

  if (req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: corsHeaders(allowedOrigin, { Allow: 'GET, POST, DELETE, OPTIONS' }),
    });
  }

  const sessionHeader = req.headers.get('mcp-session-id')?.trim() || '';

  const turnKey = new URL(req.url).searchParams.get('turn') ?? undefined;
  const turn = turnKey ? serverDeps.agentRuntime?.getMcpTurn(turnKey) : undefined;
  if ((turnKey !== undefined && !turn) || (sessionHeader && sessions.get(sessionHeader)?.turnKey !== turnKey)) {
    return jsonResponse(404, { error: 'Invalid or expired Studio turn.' }, allowedOrigin);
  }

  if (req.method === 'DELETE') {
    if (!sessionHeader || !sessions.has(sessionHeader)) {
      return new Response(null, { status: 404, headers: corsHeaders(allowedOrigin) });
    }
    for (const pending of sessions.get(sessionHeader)!.pending.values()) pending.abort();
    sessions.delete(sessionHeader);
    return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
  }

  if (req.method === 'GET') {
    let session: HttpSessionRecord | undefined;
    if (sessionHeader) {
      session = sessions.get(sessionHeader);
      if (!session) {
        return jsonResponse(404, { error: 'MCP session not found' }, allowedOrigin);
      }
      session.lastActiveAt = Date.now();
    }

    if (serverDeps.eventsShutdown?.aborted) {
      return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
    }
    const encoder = new TextEncoder();
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    const cleanup = () => {
      clearInterval(pingTimer);
      pingTimer = undefined;
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `event: ready\ndata: ${JSON.stringify({
              sessionId: session?.id ?? null,
              transport: 'streamable-http',
            })}\n\n`,
          ),
        );
        pingTimer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            cleanup();
          }
        }, 20_000);
        closeEventStreamOnAbort(req.signal, serverDeps.eventsShutdown, controller, cleanup);
      },
      cancel: cleanup,
    });

    return new Response(stream, {
      status: 200,
      headers: corsHeaders(allowedOrigin, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...(session ? { 'Mcp-Session-Id': session.id } : {}),
      }),
    });
  }

  if (req.method !== 'POST') {
    return jsonResponse(
      405,
      {
        error: 'Method not allowed; use GET, POST, or DELETE',
      },
      allowedOrigin,
    );
  }

  let rawBody = '';
  try {
    const buf = Buffer.from(await req.arrayBuffer());
    if (buf.byteLength > MAX_BODY_BYTES) {
      return jsonResponse(
        413,
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'MCP request body exceeds 2 MiB limit' },
        },
        allowedOrigin,
      );
    }
    rawBody = buf.toString('utf8').trim();
  } catch {
    return jsonResponse(
      400,
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Failed to read request body' },
      },
      allowedOrigin,
    );
  }

  let payload: unknown;
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return jsonResponse(
      400,
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      },
      allowedOrigin,
    );
  }

  const isBatch = Array.isArray(payload);
  const messages: unknown[] = isBatch ? (payload as unknown[]) : [payload];
  if (isBatch && messages.length === 0) {
    return jsonResponse(
      400,
      {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      },
      allowedOrigin,
    );
  }

  let session: HttpSessionRecord | undefined;
  if (sessionHeader) session = sessions.get(sessionHeader);
  if (session) session.lastActiveAt = Date.now();
  const init = messages.find((m): m is { params?: { clientInfo?: { name?: unknown } } } =>
    !!m && typeof m === 'object' && 'method' in m && m.method === 'initialize');
  if (!session && init) {
    session = createSession();
    session.turnKey = turnKey;
    session.clientApp = mcpClientApp(init.params?.clientInfo?.name);
  }

  const mcpDeps: McpDeps = {
    onFailure: serverDeps.onFailure,
    projectStore: serverDeps.store,
    canAccessProject: serverDeps.canAccessProject,
    executor: serverDeps.executor,
    providers: serverDeps.providers,
    templateStore: serverDeps.templateStore,
    ...(serverDeps.adaptService ? { adaptService: serverDeps.adaptService } : {}),
    ...(serverDeps.onProjectCreated ? { onProjectCreated: serverDeps.onProjectCreated } : {}),
    skillStore: serverDeps.skillStore,
    turn,
    // Sessionless hosted requests can come from unrelated accounts.
    state: session?.state ?? (turn || serverDeps.canAccessProject ? {} : fallbackState),
    ...(serverDeps.tracker ? { tracker: serverDeps.tracker } : {}),
    transport: 'http', studioOrigin: serverDeps.studioOrigin,
    clientApp: session?.clientApp,
    dshPanel: req.headers.get('X-OpenTV-Host') === 'dsh',
    locale: turn?.locale ?? req.headers.get('accept-language')?.split(',')[0]?.split(';')[0]?.trim(),
    trackingContext: turn?.trackingContext ?? extractRequestTrackingContext(req, 'external_mcp'),
  };

  const responses: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    const rpc = msg as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: { requestId?: unknown; name?: unknown } } | null;
    const id = rpc?.id;
    if (!turn && rpc?.jsonrpc === '2.0' && rpc.method === 'notifications/cancelled' && id === undefined) {
      const target = rpc.params?.requestId;
      if (typeof target === 'number' || typeof target === 'string') session?.pending.get(target)?.abort();
      continue;
    }
    if (!turn && rpc?.jsonrpc === '2.0' && rpc.method === 'tools/call' &&
      (rpc.params?.name === 'opentv_run_node' || rpc.params?.name === 'opentv_import_asset') &&
      (typeof id === 'number' || typeof id === 'string')) {
      if (session?.pending.has(id)) {
        responses.push({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Request ID already active' } });
        continue;
      }
      const controller = new AbortController();
      session?.pending.set(id, controller);
      try {
        const signal = AbortSignal.any([req.signal, controller.signal]);
        const reply = await handleJsonRpcMessage(msg, { ...mcpDeps, signal });
        if (reply) responses.push(reply);
      } finally {
        session?.pending.delete(id);
      }
    } else {
      const reply = await handleJsonRpcMessage(msg, mcpDeps);
      if (reply) responses.push(reply);
    }
  }

  const extraHeaders: Record<string, string> = session
    ? { 'Mcp-Session-Id': session.id }
    : {};

  if (responses.length === 0) {
    return new Response(null, {
      status: 202,
      headers: corsHeaders(allowedOrigin, extraHeaders),
    });
  }

  const resultPayload = isBatch ? responses : responses[0];
  const accept = req.headers.get('accept') || '';
  const prefersSse =
    accept.includes('text/event-stream') && !accept.includes('application/json');
  if (prefersSse) {
    return new Response(
      `event: message\ndata: ${JSON.stringify(resultPayload)}\n\n`,
      {
        status: 200,
        headers: corsHeaders(allowedOrigin, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          ...extraHeaders,
        }),
      },
    );
  }

  return jsonResponse(200, resultPayload, allowedOrigin, extraHeaders);
}
