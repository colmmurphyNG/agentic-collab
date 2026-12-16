/**
 * Shared types for orchestrator and proxy communication.
 */

// ── Agent ──

export type AgentState = 'void' | 'spawning' | 'resuming' | 'suspending' | 'active' | 'idle' | 'suspended' | 'failed';

export type EngineType = 'claude' | 'codex' | 'opencode';

/** Launch-time environment variables injected into the agent process. */
export type LaunchEnv = Record<string, string>;

// ── Hook Schema ──

/** A single action in a send sequence. Exactly one of keystroke/text/paste must be set. */
export type SendAction =
  | { keystroke: string; post_wait_ms?: number }
  | { text: string; post_wait_ms?: number }
  | { paste: string; post_wait_ms?: number };

/** Preset hook: use engine adapter default with optional overrides. */
export type PresetHook = {
  preset: string;
  options?: {
    model?: string;
    thinking?: string;
    permissions?: string;
  };
};

/** Shell hook: paste a command, auto-prefixed with env vars. */
export type ShellHook = {
  shell: string;
  env?: LaunchEnv;
};

/** Send hook: ordered sequence of tmux send-keys/paste actions. */
export type SendHook = {
  send: SendAction[];
};

/** Keystrokes hook: ordered sequence of tmux send-keys/paste actions (preferred name for SendHook). */
export type KeystrokesHook = {
  keystrokes: SendAction[];
};

/** Structured hook value — discriminated by which key is present. */
export type StructuredHook = PresetHook | ShellHook | SendHook | KeystrokesHook;

// ── Pipeline Steps ──

/** A single step in a composable hook pipeline. */
export type PipelineStep =
  | { type: 'keystrokes'; actions: SendAction[] }
  | { type: 'keystroke'; key: string }
  | { type: 'shell'; command: string; env?: LaunchEnv }
  | { type: 'capture'; lines: number; regex: string; var: string; attempts?: number; intervalMs?: number }
  | { type: 'wait'; ms: number };

/** A hook field value: flat string (legacy), structured object, or pipeline (array of steps). */
export type HookValue = string | StructuredHook | PipelineStep[] | null;

// ── Indicators ──

export type IndicatorAction = PipelineStep[];

export type IndicatorDefinition = {
  id: string;
  regex: string;
  badge: string;
  style: 'warning' | 'danger' | 'info';
  actions?: Record<string, IndicatorAction>;
  /** Constrain regex evaluation to the last N lines of the pane snapshot.
   *  Without this, stale spinner-line text (etc.) persisting in scrollback
   *  matches indefinitely even after the agent goes idle, producing
   *  false-persistent badges. Use ~5–10 lines for spinner/footer-area
   *  indicators; omit (full-snapshot eval) for indicators that should
   *  match anywhere in the pane (e.g. "Not logged in"). */
  lines?: number;
};

export type ActiveIndicator = {
  id: string;
  badge: string;
  style: string;
  actions?: Record<string, IndicatorAction>;
};

// ── Detection ──

export type DetectionPattern = string | { pattern: string; lines?: number };

export type DetectionConfig = {
  idlePatterns?: DetectionPattern[];
  activePatterns?: DetectionPattern[];
  contextPattern?: string;
  idleThreshold?: number;
  activeGraceMs?: number;
  snapshotLines?: number;
  /** When true, automatically recover failed agents by starting a fresh session
   *  with a reconstruction prompt instead of leaving them in 'failed' state. */
  autoRecover?: boolean;
};

// ── Files (orchestrator-native file registry) ──

export type FileRecord = {
  id: string;
  name: string;
  size: number;
  mime: string;
  path: string;
  createdAt: string;
  expiresAt: string | null;
};

// ── Pages ──

export type PageRecord = {
  slug: string;
  title: string | null;
  agent: string | null;
  fileCount: number;
  totalBytes: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
};

// ── Destinations ──

export type DestinationRecord = {
  name: string;
  type: string;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

// ── Data Stores ──

export type DataStoreRecord = {
  name: string;
  agent: string | null;
  createdAt: string;
  updatedAt: string;
};

export type EngineConfigRecord = {
  name: string;
  engine: string;
  model: string | null;
  thinking: string | null;
  permissions: string | null;
  hookStart: string | null;
  hookResume: string | null;
  hookCompact: string | null;
  hookExit: string | null;
  hookInterrupt: string | null;
  hookReload: string | null;
  hookSubmit: string | null;
  indicators: string | null;
  detection: string | null;
  customButtons: string | null;
  launchEnv: Record<string, string> | null;
  createdAt: string;
};

export type AgentRecord = {
  name: string;
  engine: EngineType;
  model: string | null;
  thinking: string | null; // 'low' | 'medium' | 'high' | null
  cwd: string;
  persona: string | null;
  permissions: string | null; // 'skip' | null
  agentGroup: string | null; // grouping label from persona frontmatter
  launchEnv: LaunchEnv | null; // launch-time env injected on spawn/resume/reload
  account: string | null; // named credential account for HOME isolation
  route: string | null; // 'gateway' | 'openrouter' sends the agent through that route on its next launch; null = seat
  routeModel: string | null; // model id used on an overlay route instead of the persona model; null = persona model
  sortOrder: number; // manual ordering within group
  /** Hook value for starting the agent (preset/file/inline). */
  hookStart: string | null;
  /** Hook value for resuming the agent. */
  hookResume: string | null;
  /** Hook value for compacting the agent. */
  hookCompact: string | null;
  /** Hook value for exiting the agent. */
  hookExit: string | null;
  /** Hook value for interrupting the agent. */
  hookInterrupt: string | null;
  /** Hook value for reloading the agent (exit + fresh start). */
  hookReload: string | null;
  /** Hook value for submitting messages to the agent. */
  hookSubmit: string | null;
  state: AgentState;
  stateBeforeShutdown: string | null;
  currentSessionId: string | null;
  tmuxSession: string | null;
  proxyId: string | null; // which proxy owns this agent
  lastActivity: string | null;
  lastContextPct: number | null;
  /** Context size (tokens) at the start of the current session; null until the first reading. */
  baselineTokens: number | null;
  reloadQueued: number;
  reloadTask: string | null;
  failedAt: string | null;
  failureReason: string | null;
  capturedVars: Record<string, string> | null;
  customButtons: string | null;
  indicators: string | null;
  icon: string | null;
  version: number;
  spawnCount: number;
  createdAt: string;
};

// ── Events ──

export type EventRecord = {
  id: number;
  agentName: string;
  event: string;
  messageId: string | null;
  meta: string | null;
  createdAt: string;
};

// ── Dashboard Messages ──

export type MessageDirection = 'to_agent' | 'from_agent';

export type DashboardMessage = {
  id: number;
  agent: string;
  direction: MessageDirection;
  sourceAgent: string | null;
  targetAgent: string | null;
  topic: string | null;
  message: string;
  queueId: number | null;
  deliveryStatus: string | null;
  withdrawn: boolean;
  createdAt: string;
  fileIds: string[] | null;
};

// ── Message Queue ──

export type PendingMessageStatus = 'pending' | 'delivered' | 'failed';

export type PendingMessage = {
  id: number;
  sourceAgent: string | null; // who sent it (null = dashboard)
  targetAgent: string;
  envelope: string;
  status: PendingMessageStatus;
  retryCount: number;
  error: string | null;
  lastAttemptAt: string | null;
  nextAttemptAt: string | null;
  createdAt: string;
  deliveredAt: string | null;
};

// ── Reminders ──

export type ReminderStatus = 'pending' | 'completed';

export type Reminder = {
  id: number;
  agentName: string;
  createdBy: string | null;
  prompt: string;
  cadenceMinutes: number;
  skipIfActive: boolean;
  sortOrder: number;
  status: ReminderStatus;
  lastDeliveredAt: string | null;
  completedAt: string | null;
  createdAt: string;
};

// ── Decisions ──

export type DecisionStatus = 'open' | 'answered' | 'withdrawn';

export type DecisionOption = { key: string; label: string; steps?: string | null };

export type Decision = {
  id: number;
  agentName: string;
  topic: string;
  question: string;
  options: DecisionOption[];
  recommended: string | null;
  blocking: boolean;
  status: DecisionStatus;
  answer: string | null;
  createdAt: string;
  answeredAt: string | null;
};

// ── Updates ──
// Finished work an agent hands to the operator (a page, a PR, a report). Nothing to answer.

export type UpdateStatus = 'open' | 'done';

export type Update = {
  id: number;
  agentName: string;
  title: string;
  summary: string | null;
  link: string;
  topic: string | null;
  status: UpdateStatus;
  createdAt: string;
  seenAt: string | null;
  doneAt: string | null;
};

// ── To-dos ──
// Actions for the operator that came out of a decision: choosing an option that carries steps
// opens one. He marks it done, and that notifies the agent that raised the decision. Dismissing
// closes it without that notice, for a to-do that went stale and was never actually done.

export type TodoStatus = 'open' | 'done' | 'dismissed';

export type Todo = {
  id: number;
  agentName: string;
  title: string;
  steps: string | null;
  decisionId: number | null;
  topic: string | null;
  status: TodoStatus;
  createdAt: string;
  doneAt: string | null;
};

// ── Jobs (JJ) ──
// Recurring cron-scheduled prompts fired at agents as if inbound messages.
// Distinct from Reminders: fire-and-continue (no manual completion).

export type JobStatus = 'active' | 'paused';

export type Job = {
  id: number;
  agentName: string;
  createdBy: string | null;
  prompt: string;
  /** 5-field cron expression — minute hour DOM month DOW. See src/shared/cron.ts for supported syntax. */
  cronExpr: string;
  /** When true (default), skip firing if the target agent is in `active` state at tick time. */
  skipIfActive: boolean;
  status: JobStatus;
  /** ISO timestamp of last successful fire, or null if never fired yet. */
  lastFiredAt: string | null;
  /** ISO timestamp of the next scheduled fire, recomputed on each fire and on pause/resume. */
  nextFireAt: string;
  createdAt: string;
};

// ── Proxy Registration ──

export type ProxyRegistration = {
  proxyId: string;
  token: string;
  host: string; // hostname:port of the proxy
  version: string | null;
  versionMatch: boolean; // true if proxy version matches orchestrator
  lastHeartbeat: string;
  registeredAt: string;
};

// ── WebSocket Events (Orchestrator → Dashboard) ──

export type WsInitEvent = {
  type: 'init';
  agents: AgentRecord[];
  engineConfigs: EngineConfigRecord[];
  threads: Record<string, DashboardMessage[]>;
  proxies: ProxyRegistration[];
  unreadCounts: Record<string, number>;
  indicators?: Record<string, ActiveIndicator[]>;
  stores?: DataStoreRecord[];
};

export type WsAgentUpdateEvent = {
  type: 'agent_update';
  agent: AgentRecord;
};

export type WsMessageEvent = {
  type: 'message';
  msg: DashboardMessage;
};

export type WsProxyEvent = {
  type: 'proxy_update';
  proxies: ProxyRegistration[];
};

export type WsQueueUpdateEvent = {
  type: 'queue_update';
  message: PendingMessage;
};

export type WsIndicatorUpdateEvent = {
  type: 'indicator_update';
  agentName: string;
  indicators: ActiveIndicator[];
};

export type WsStoresUpdateEvent = {
  type: 'stores_update';
  stores: DataStoreRecord[];
};

export type WsDestinationsUpdateEvent = {
  type: 'destinations_update';
  destinations: DestinationRecord[];
};

export type WsNotificationEvent = {
  type: 'notification';
  agent: string | null;
  message: string;
  priority: string;
};

export type WsEvent = WsInitEvent | WsAgentUpdateEvent | WsMessageEvent | WsProxyEvent | WsQueueUpdateEvent | WsIndicatorUpdateEvent | WsStoresUpdateEvent | WsDestinationsUpdateEvent | WsNotificationEvent;

// ── Proxy API ──

export type ProxyCommand =
  | { action: 'create_session'; sessionName: string; cwd: string; /** Per-persona override of the proxy's AGENT_CPU_PRIORITY default. */ cpuPriority?: 'utility' | 'normal' }
  | { action: 'paste'; sessionName: string; text: string; pressEnter: boolean; typedPrefix?: string }
  | { action: 'capture'; sessionName: string; lines: number }
  | { action: 'kill_session'; sessionName: string }
  | { action: 'list_sessions' }
  | { action: 'has_session'; sessionName: string }
  | { action: 'pane_activity'; sessionName: string }
  | { action: 'send_keys'; sessionName: string; keys: string }
  | { action: 'send_keys_raw'; sessionName: string; keys: string[] }
  | { action: 'display_message'; sessionName: string; format: string }
  | { action: 'write_codex_profile'; profileName: string; developerInstructions: string }
  | { action: 'remove_codex_profile'; profileName: string }
  | { action: 'exec'; command: string; cwd?: string; timeoutMs?: number }
  | { action: 'resize_pane'; sessionName: string; width: number; height: number }
  | { action: 'clear_history'; sessionName: string }
  | { action: 'materialise_mcp_config'; agentName: string; allowlist: string[]; cwd: string };

/** Response payload for the materialise_mcp_config action. */
export type MaterialiseMcpConfigResult = {
  /** Absolute host path of the per-agent MCP config file (or null if no MCPs to materialise). */
  path: string | null;
  /** Names from the allowlist that could not be resolved against the merged config sources. */
  missing: string[];
};

export type ProxyResponse = {
  ok: boolean;
  data?: unknown;
  error?: string;
  /** True when the proxy never answered, so the error says nothing about the agent. */
  unreachable?: boolean;
};
