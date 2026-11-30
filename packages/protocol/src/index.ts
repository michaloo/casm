// Wire protocol shared by the casm server, the CLI and (via JSON Schema codegen) the Swift apps.
// JSON-RPC 2.0 over one WebSocket. Requests are listed in `methods`; server
// notifications in `notifications`. A request with a `host` (a peer's name or
// server id) is forwarded to that peer server; notifications relayed from it
// carry the same `host`. A peer's host-level notifications (agent.status,
// agent.changed, project.changed…) reach every client, with `host` its name.
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------
// Domain

export const ProviderId = z.enum(["claude", "codex", "pi", "opencode", "cursor"]);
export type ProviderId = z.infer<typeof ProviderId>;

// A hand-picked folder. `group` is only a visual grouping label for clients.
export const Project = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  group: z.string().nullable(),
  tags: z.array(z.string()),
  sort: z.number(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type Project = z.infer<typeof Project>;

export const AgentConfig = z.object({
  model: z.string().optional(),
  mode: z.string().optional(),
  effort: z.string().optional(),
  systemPrompt: z.string().optional(),
  mcpServers: z.record(z.string(), z.unknown()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type AgentConfig = z.infer<typeof AgentConfig>;

// The agent that created this one, possibly on another server. `serverId`
// matches `server.info` id, so clients can map it to one of their hosts;
// `host` is only a display hint.
export const AgentParent = z.object({ serverId: z.string(), agentId: z.string(), host: z.string().optional() });
export type AgentParent = z.infer<typeof AgentParent>;

// Another casm server this one can call on behalf of its agents. The peer's
// token is never sent to clients.
export const Peer = z.object({
  name: z.string(),
  url: z.string(),
  // The peer's `server.info` id, recorded when it was added.
  serverId: z.string().nullable(),
  // Only present when `peer.list` was asked to probe: whether it answered
  // server.info within the peer timeout, how long that took (connect
  // included), and whether that was slow (a loaded host, not a lost one).
  reachable: z.boolean().optional(),
  latencyMs: z.number().optional(),
  slow: z.boolean().optional(),
  error: z.string().optional(),
});
export type Peer = z.infer<typeof Peer>;

// Derived from the live process, never stored.
export const AgentStatus = z.enum(["idle", "running", "waiting"]);
export type AgentStatus = z.infer<typeof AgentStatus>;

export const Agent = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  provider: ProviderId,
  cwd: z.string(),
  config: AgentConfig,
  nativeSessionId: z.string().nullable(),
  // The model the agent's session runs, as the provider last reported it. Set
  // when config.model is unset too (the provider's own default, e.g. Codex's
  // config.toml), so clients show it instead of guessing from the catalog.
  // Null until a session reports one, and again after config.model changes.
  effectiveModel: z.string().nullable().optional(),
  parent: AgentParent.nullable(),
  tags: z.array(z.string()),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  status: AgentStatus,
  // Whether a provider process is open for the agent. False while idle without
  // one: not opened since the server started, or unloaded after idling longer
  // than the host's idleUnloadMinutes. The next message opens one and resumes
  // the same native session. Absent from older servers.
  loaded: z.boolean().optional(),
  // A prompt waiting for a provider limit to reset; the server sends it then.
  deferred: z.object({ until: z.string(), reason: z.string() }).nullable().optional(),
  // Messages waiting to be sent (see agent.pending): how many, and when the
  // next one is due if they wait for a limit reset.
  pending: z.object({
    count: z.number(), next: z.string().optional(),
    // What holds the queue at its head; `retryAt`: a failed message that is
    // retried automatically then.
    held: z.object({ reason: z.enum(["failed", "limit"]), note: z.string().optional(), retryAt: z.string().optional() }).optional(),
  }).optional(),
  // Provider-internal subagents (Item.subagent) running in the agent's live
  // session, background ones included: they can run while the agent is idle.
  subagents: z.object({ running: z.number() }).optional(),
});
export type Agent = z.infer<typeof Agent>;

// One normalized transcript entry. History and live events use the same shape;
// clients upsert by `id`.
export const ImageData = z.object({
  mediaType: z.string(),
  // Base64. History may omit it for very large images.
  data: z.string().optional(),
});
export type ImageData = z.infer<typeof ImageData>;

export const PlanEntry = z.object({
  text: z.string(),
  status: z.enum(["pending", "in_progress", "completed"]),
});
export type PlanEntry = z.infer<typeof PlanEntry>;

// Context and cost, as far as the agent reports them.
export const Usage = z.object({
  model: z.string().optional(),
  contextTokens: z.number().optional(),
  contextWindow: z.number().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  costUsd: z.number().optional(),
  // Totals for one subagent run (Item.subagent.usage).
  totalTokens: z.number().optional(),
  toolUses: z.number().optional(),
  durationMs: z.number().optional(),
});
export type Usage = z.infer<typeof Usage>;

// A message waiting for its agent to become available: behind a running turn
// ("queued") or until a usage limit resets ("limit"). Each agent's queue goes
// strictly in order, one message per turn; only Send now (agent.steerPending)
// and Retry now (agent.retryPending) take one out of turn. A "limit" entry at
// the front holds the queue until `notBefore`. Time-based sends are schedules.
// "failed": the prompt of a turn that failed before the agent produced
// anything (say its session could not be resumed, the provider logged out or
// unreachable), so it may never have reached the agent's own history. `note`
// has the error. It is kept at the front and holds the queue. A transient
// failure (`retry` set) is resent automatically at `notBefore`, with backoff,
// a few times; a permanent one (or one out of retries) waits for
// agent.retryPending or agent.cancelPending. A retry keeps the message's id.
// Snapshot of the agent that authored a prompt. Absent for human/legacy sends.
export const MessageSender = z.object({
  serverId: z.string(),
  // Schedule sends use "schedule:<id>" for older clients that require agentId.
  agentId: z.string(),
  name: z.string().optional(),
  host: z.string().optional(),
  schedule: z.object({ id: z.string(), name: z.string() }).optional(),
});
export type MessageSender = z.infer<typeof MessageSender>;

export const PendingMessage = z.object({
  sender: MessageSender.optional(),
  id: z.string(),
  agentId: z.string(),
  text: z.string(),
  imageCount: z.number().optional(),
  reason: z.enum(["queued", "limit", "failed"]),
  notBefore: z.string().optional(),
  note: z.string().optional(),
  // A failed message from a transient failure (the server stopped, the agent
  // process died, the provider was overloaded) that is retried automatically
  // at `notBefore`: which attempt that is, of how many. Without it a failed
  // message holds the queue until Retry or Cancel.
  retry: z.object({ attempt: z.number(), of: z.number() }).optional(),
  createdAt: z.string(),
});
export type PendingMessage = z.infer<typeof PendingMessage>;

// A project's job: on a cadence, message an existing agent or start a new
// agent from a preset. A message to a busy or limited agent becomes pending.
export const ScheduleCadence = z.discriminatedUnion("type", [
  // 5-field cron in the server's local time.
  z.object({ type: z.literal("cron"), expr: z.string() }),
  z.object({ type: z.literal("every"), minutes: z.number().int().positive() }),
  // One run at a time (ISO). A run that goes through deletes the schedule; a
  // failed or skipped one leaves it disabled with its last run.
  z.object({ type: z.literal("once"), at: z.string() }),
]);
export type ScheduleCadence = z.infer<typeof ScheduleCadence>;

export const ScheduleTarget = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("agent"),
    agentId: z.string(),
    // When the agent is busy or limited: queue the message (default) or skip this run.
    whenBusy: z.enum(["queue", "skip"]).optional(),
  }),
  z.object({
    type: z.literal("newAgent"),
    projectId: z.string(),
    provider: ProviderId,
    config: AgentConfig.optional(),
    // Name for the new agents; the run time is appended.
    name: z.string().optional(),
  }),
]);
export type ScheduleTarget = z.infer<typeof ScheduleTarget>;

export const ScheduleRun = z.object({
  at: z.string(),
  outcome: z.enum(["sent", "queued", "skipped", "created", "failed"]),
  agentId: z.string().optional(),
  error: z.string().optional(),
});
export type ScheduleRun = z.infer<typeof ScheduleRun>;

export const Schedule = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  cadence: ScheduleCadence,
  target: ScheduleTarget,
  // The project the schedule belongs to, derived by the server from the target
  // (the agent's project, or the new agent's).
  projectId: z.string(),
  prompt: z.string(),
  nextRunAt: z.string().nullable(),
  lastRun: ScheduleRun.nullable(),
  createdAt: z.string(),
});
export type Schedule = z.infer<typeof Schedule>;

// A subagent the agent spawned itself (Claude Task/Agent tool, including
// background ones, Codex sub-agents, OpenCode child sessions). Upserted by id
// as it runs; its own transcript is read with agent.subagentHistory.
export const SubagentItem = z.object({
  kind: z.literal("subagent"),
  id: z.string(),
  at: z.string().optional(),
  title: z.string(),
  agentType: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  status: z.enum(["running", "done", "error"]),
  // Latest thing it did, e.g. the tool it is running.
  activity: z.string().optional(),
  summary: z.string().optional(),
  usage: Usage.optional(),
});
export type SubagentItem = z.infer<typeof SubagentItem>;

// A subagent as agent.subagents lists it: the provider's latest item plus where
// it comes from. `stale`: the provider last reported it running, but the
// session that ran it has ended, so no completion can arrive any more.
export const SubagentInfo = SubagentItem.omit({ kind: true }).extend({
  agentId: z.string(),
  // When this server first and last saw it (absent when read from the transcript only).
  startedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  stale: z.boolean().optional(),
});
export type SubagentInfo = z.infer<typeof SubagentInfo>;

// `at` (ISO): when the entry started, from the provider's transcript or when
// the server first emitted it. Absent where nothing recorded a time.
export const Item = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), id: z.string(), at: z.string().optional(), text: z.string(), images: z.array(ImageData).optional(), sender: MessageSender.optional() }),
  z.object({ kind: z.literal("assistant"), id: z.string(), at: z.string().optional(), text: z.string() }),
  z.object({ kind: z.literal("reasoning"), id: z.string(), at: z.string().optional(), text: z.string() }),
  z.object({
    kind: z.literal("tool"),
    origin: z.enum(["user", "agent"]).optional(),
    id: z.string(),
    at: z.string().optional(),
    // When it finished, if the provider recorded it.
    endedAt: z.string().optional(),
    name: z.string(),
    input: z.unknown(),
    status: z.enum(["running", "done", "error"]),
    output: z.string().optional(),
    images: z.array(ImageData).optional(),
    // A command the tool left running in the background (Claude's Bash with
    // run_in_background, Monitor). `status` then follows that process, ending
    // when the provider reports it; `output` is the tail of what it wrote so
    // far. `stopped`: it was killed or abandoned rather than finishing (status
    // "error").
    background: z.object({ taskId: z.string(), stopped: z.boolean().optional() }).optional(),
  }),
  SubagentItem,
  // Status lines: interrupts, retries, compaction, warnings. Upserted by id, so
  // a retry notice can update its countdown.
  // `restart`: the divider agent.history puts where a /restart began a new native
  // session; the items before it are not in the agent's context.
  z.object({ kind: z.literal("notice"), id: z.string(), at: z.string().optional(), text: z.string(), level: z.enum(["info", "warning", "error"]).optional(), restart: z.boolean().optional() }),
  // The agent's todo list / plan. Each update replaces the entries.
  z.object({ kind: z.literal("plan"), id: z.string(), at: z.string().optional(), entries: z.array(PlanEntry) }),
]);
export type Item = z.infer<typeof Item>;

// One occurrence agent.find found. `index`: the item's place in the agent's
// history (agent.history's `start`/`before` count the same way); `offset`: where
// the match starts in that field's text. `snippet` is the text around it, on
// one line, with the match at [start, end).
export const FindMatch = z.object({
  index: z.number(),
  itemId: z.string(),
  kind: z.enum(["user", "assistant", "reasoning", "tool", "subagent", "notice", "plan"]),
  field: z.enum(["text", "input", "output", "title", "summary"]),
  offset: z.number(),
  snippet: z.object({ text: z.string(), start: z.number(), end: z.number() }),
  at: z.string().optional(),
});
export type FindMatch = z.infer<typeof FindMatch>;

export const PermissionRequest = z.object({
  id: z.string(),
  // When the server received it (ISO).
  at: z.string().optional(),
  toolName: z.string(),
  input: z.unknown(),
  title: z.string().optional(),
  canAlwaysAllow: z.boolean(),
});
export type PermissionRequest = z.infer<typeof PermissionRequest>;

export const PermissionDecision = z.enum(["allow", "allowAlways", "deny"]);
export type PermissionDecision = z.infer<typeof PermissionDecision>;

// A question the agent asks the user (Claude AskUserQuestion, Codex
// requestUserInput, pi dialogs, OpenCode questions). One request can hold
// several prompts; the answer maps prompt id -> value.
export const QuestionPrompt = z.object({
  id: z.string(),
  text: z.string(),
  header: z.string().optional(),
  kind: z.enum(["select", "text", "confirm"]),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })).optional(),
  // select: allow picking several options.
  multiple: z.boolean().optional(),
  // select: allow a free-text answer instead of the options.
  allowOther: z.boolean().optional(),
  // text: multi-line input (editor) and an optional prefill.
  multiline: z.boolean().optional(),
  placeholder: z.string().optional(),
  // text: mask the input (passwords, tokens).
  secret: z.boolean().optional(),
});
export type QuestionPrompt = z.infer<typeof QuestionPrompt>;

export const QuestionRequest = z.object({
  id: z.string(),
  // Answerable while the agent continues its current turn; expires with that turn.
  nonBlocking: z.boolean().optional(),
  at: z.string().optional(),
  title: z.string().optional(),
  prompts: z.array(QuestionPrompt).min(1),
});
export type QuestionRequest = z.infer<typeof QuestionRequest>;

// select: option label(s) or free text; text: the text; confirm: boolean.
export const AnswerValue = z.union([z.string(), z.array(z.string()), z.boolean()]);
export type AnswerValue = z.infer<typeof AnswerValue>;
export const Answers = z.record(z.string(), AnswerValue);
export type Answers = z.infer<typeof Answers>;

export const ModelInfo = z.object({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  // Reasoning effort levels this model accepts (AgentConfig.effort).
  efforts: z.array(z.string()).optional(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

export const ModeInfo = z.object({ id: z.string(), name: z.string().optional(), description: z.string().optional() });
export type ModeInfo = z.infer<typeof ModeInfo>;

export const Catalog = z.object({ models: z.array(ModelInfo), modes: z.array(ModeInfo), defaults: AgentConfig.optional() });
export type Catalog = z.infer<typeof Catalog>;


// Subscription / account limits of an agent provider on this host (e.g. Claude's
// five-hour and weekly windows, Codex's primary and secondary windows).
export const LimitWindow = z.object({
  id: z.string(),
  label: z.string().optional(),
  usedPercent: z.number().optional(),
  resetsAt: z.string().optional(),
  windowMinutes: z.number().optional(),
  status: z.enum(["ok", "warning", "exhausted"]).optional(),
});
export type LimitWindow = z.infer<typeof LimitWindow>;

export const ProviderLimits = z.object({
  provider: ProviderId,
  plan: z.string().optional(),
  windows: z.array(LimitWindow),
  // When the provider last reported them.
  updatedAt: z.string(),
});
export type ProviderLimits = z.infer<typeof ProviderLimits>;

// Estimated cost an agent provider reported, summed per day (see provider.costs).
export const ProviderCosts = z.object({
  provider: ProviderId,
  // One per day of the window, oldest first, days without cost included.
  // `date`: the server's local calendar day, YYYY-MM-DD.
  days: z.array(z.object({ date: z.string(), costUsd: z.number() })),
  totalUsd: z.number(),
  // casm agents of this provider with any cost in the window.
  agents: z.number(),
  // Set when some sessions could not be read; the totals leave them out.
  error: z.string().optional(),
});
export type ProviderCosts = z.infer<typeof ProviderCosts>;

// A light read of this host's load, for spotting an overloaded, slow host.
export const HostStats = z.object({
  // Busy share of all cores (0-100) since the previous call, or over a ~250 ms sample when there was none in the last minute.
  cpuPercent: z.number().nullable(),
  cores: z.number().int(),
  // 1/5/15-minute load average; null on Windows.
  loadAverage: z.tuple([z.number(), z.number(), z.number()]).nullable(),
  // Bytes. `available` is memory that can be given out without swapping
  // (MemAvailable on Linux; free + inactive + speculative on macOS).
  memory: z.object({ total: z.number(), available: z.number(), used: z.number() }),
  swap: z.object({ total: z.number(), used: z.number() }).nullable(),
  uptimeSeconds: z.number(),
  // Resident set size of the casm server process, bytes.
  processRss: z.number(),
  runningAgents: z.number().int(),
  sampledAt: z.string(),
});
export type HostStats = z.infer<typeof HostStats>;

export const McpServer = z.object({
  name: z.string(),
  status: z.enum(["connected", "failed", "pending", "disabled", "needs-auth"]),
  tools: z.number().int().nonnegative(),
  toolsKnown: z.boolean().optional(),
  error: z.string().optional(),
  // False for a server this agent can't toggle although McpStatus.canToggle is
  // set (pi toggles only the servers casm adds to its session).
  canToggle: z.boolean().optional(),
});
export type McpServer = z.infer<typeof McpServer>;
export const McpStatus = z.object({
  servers: z.array(McpServer),
  reconnect: z.enum(["server", "all", "reload"]),
  canToggle: z.boolean(),
  message: z.string().optional(),
});
export type McpStatus = z.infer<typeof McpStatus>;
export const McpAction = z.object({ mode: z.enum(["native", "reload"]), message: z.string() });
export type McpAction = z.infer<typeof McpAction>;

export const Command = z.object({
  // Typed after "/" in the composer.
  name: z.string(),
  description: z.string().optional(),
  argumentHint: z.string().optional(),
  kind: z.enum(["command", "skill"]).optional(),
});
export type Command = z.infer<typeof Command>;

export const TurnOutcome = z.enum(["completed", "interrupted", "failed"]);
export type TurnOutcome = z.infer<typeof TurnOutcome>;

// One note in an agent's memory store. `id` is stable for update/delete
// (for file-backed stores, the path relative to `location`).
export const MemoryEntry = z.object({
  id: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  text: z.string(),
  updatedAt: z.string().optional(),
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

// The memories one agent keeps that apply to a project folder. "project"
// stores are keyed by the folder (Claude Code); "global" ones apply to every
// folder (Codex). Memories are read-only in casm; only AGENTS.md is editable.
export const AgentMemories = z.object({
  provider: ProviderId,
  scope: z.enum(["project", "global"]),
  location: z.string(),
  entries: z.array(MemoryEntry),
});
export type AgentMemories = z.infer<typeof AgentMemories>;

// A running tool's streamed output keeps its newest part, from a line start.
export const LIVE_OUTPUT_MAX = 64 * 1024;
export function outputTail(text: string, max = LIVE_OUTPUT_MAX): string {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const nl = cut.indexOf("\n");
  return `…\n${nl >= 0 ? cut.slice(nl + 1) : cut}`;
}

// Live events for one agent. `delta` streams text into a transient draft that
// the client drops when the next assistant/reasoning `item` arrives.
export const AgentEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("turnStarted"), turnId: z.string() }),
  z.object({ type: z.literal("item"), item: Item }),
  z.object({ type: z.literal("delta"), kind: z.enum(["assistant", "reasoning"]), text: z.string() }),
  // Appends to a running tool item's output; the final tool item replaces it.
  z.object({ type: z.literal("toolOutput"), itemId: z.string(), text: z.string() }),
  z.object({ type: z.literal("usage"), usage: Usage }),
  z.object({ type: z.literal("permission"), request: PermissionRequest }),
  z.object({ type: z.literal("permissionResolved"), requestId: z.string() }),
  z.object({ type: z.literal("question"), request: QuestionRequest }),
  z.object({ type: z.literal("questionResolved"), requestId: z.string() }),
  z.object({
    type: z.literal("turnEnded"),
    turnId: z.string(),
    outcome: TurnOutcome,
    error: z.string().optional(),
    // Set when the turn failed on a usage/rate limit; the prompt is deferred.
    limit: z.object({ message: z.string(), resetsAt: z.string().optional() }).optional(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

export const HostAgentsMdFile = z.object({
  path: z.string(),
  sources: z.array(z.object({ provider: ProviderId, path: z.string() })),
  content: z.string().nullable(),
  sha256: z.string().nullable(),
});
export type HostAgentsMdFile = z.infer<typeof HostAgentsMdFile>;

export const AgentPromptInfo = z.object({
  enabled: z.boolean(),
  content: z.string(),
  custom: z.boolean(),
  default: z.string(),
  // Where the custom prompt lives on the host; null when the server keeps no state directory.
  path: z.string().nullable(),
  placeholders: z.array(z.string()),
  rendered: z.string().nullable(),
});
export type AgentPromptInfo = z.infer<typeof AgentPromptInfo>;

// Host-wide settings kept in the host's config.json.
export const ServerSettings = z.object({
  // Stop the provider process of agents idle this long (minutes); 0 turns it
  // off. Agents running, waiting on you, or with pending messages stay loaded.
  idleUnloadMinutes: z.number().int().min(0),
});
export type ServerSettings = z.infer<typeof ServerSettings>;

export const FileType = z.enum(["file", "dir", "other"]);
export type FileType = z.infer<typeof FileType>;

// A browser push subscription on this server. Its endpoint and keys stay on
// the server; `service` is the push service's host (web.push.apple.com, …).
export const PushDevice = z.object({
  id: z.string(),
  label: z.string(),
  service: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  // push.list was given this device's endpoint.
  current: z.boolean().optional(),
});
export type PushDevice = z.infer<typeof PushDevice>;

// What push.notify shows. `url`: a path on the web client; `agentId`: the
// local agent it is about.
export const UserNotification = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  url: z.string().optional(),
  agentId: z.string().optional(),
  at: z.string(),
});
export type UserNotification = z.infer<typeof UserNotification>;

export const FileContent = z.object({
  openOnHost: z.boolean().optional(),
  path: z.string(),
  projectId: z.string(),
  type: FileType,
  size: z.number(),
  mtime: z.string(),
  // Guessed from the name (application/octet-stream when unknown).
  mime: z.string(),
  binary: z.boolean(),
  truncated: z.boolean(),
  content: z.string().nullable(),
});
export type FileContent = z.infer<typeof FileContent>;

// ---------------------------------------------------------------------------
// Browser (the casm browser extension; see docs/browser-extension.md)

// A tab the user shared from a browser running the casm extension. `id` is
// short and given by this server; it stays the same while the server runs and
// is unique across browsers, so it also names the browser.
// Only shared tabs exist here: the rest of the browser is never reported.
export const BrowserTab = z.object({
  id: z.string(),
  // The browser's name: the extension's label, made unique on this server.
  browser: z.string(),
  title: z.string(),
  url: z.string(),
  sharedAt: z.string(),
  // The shared tab that opened this one (window.open, target=_blank, an OAuth popup).
  openedBy: z.string().optional(),
});
export type BrowserTab = z.infer<typeof BrowserTab>;

export const BrowserInfo = z.object({ name: z.string(), connectedAt: z.string(), tabs: z.number() });
export type BrowserInfo = z.infer<typeof BrowserInfo>;

// Which shared tab a browser.* call acts on: `tab` (which implies its browser),
// else the most recently shared tab of `browser`, else of the only connected
// browser. With several browsers connected and neither given, the call fails
// and names them.
const BrowserTarget = z.object({ tab: z.string().optional(), browser: z.string().optional() });

// A JavaScript dialog (alert, confirm, prompt, beforeunload) open in a shared
// tab. It blocks the page until answered with browser.dialog; casm never
// answers one by itself.
export const BrowserDialog = z.object({
  type: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
  message: z.string(),
  defaultPrompt: z.string().optional(),
  url: z.string().optional(),
});
export type BrowserDialog = z.infer<typeof BrowserDialog>;

// What every command on a tab returns: the tab after it, a dialog it left
// open, and tabs that shared tabs opened since the browser last reported them.
const BrowserResult = z.object({ tab: BrowserTab, dialog: BrowserDialog.optional(), opened: z.array(BrowserTab).optional() });

// A download a shared tab started. `id` is "<tab>.<n>".
export const BrowserDownload = z.object({
  id: z.string(),
  tab: z.string(),
  url: z.string(),
  filename: z.string(),
  state: z.enum(["inProgress", "completed", "canceled", "interrupted"]),
  receivedBytes: z.number().optional(),
  totalBytes: z.number().optional(),
  startedAt: z.string(),
  // Why it's stuck or stopped: a save-as prompt waiting, paused, flagged as dangerous, a network error.
  note: z.string().optional(),
});
export type BrowserDownload = z.infer<typeof BrowserDownload>;

// Uploads and fetched downloads travel inside one message: at most this many bytes in total.
export const BROWSER_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const BrowserFile = z.object({ name: z.string().min(1), mimeType: z.string().optional(), data: z.string() });
export type BrowserFile = z.infer<typeof BrowserFile>;

// What the extension reports in browser.share: its own tab ids.
export const SharedTab = z.object({
  tabId: z.number().int(),
  title: z.string(),
  url: z.string(),
  sharedAt: z.string(),
  openerTabId: z.number().int().optional(),
});
export type SharedTab = z.infer<typeof SharedTab>;

// Requests the server sends to an extension connection (JSON-RPC requests
// from server to client, ids "browser:<n>"), one per browser.* call. The
// extension acts only on tabs it shares, and answers with a result or an
// error. Results may carry `dialog` and `opened` (Chrome tab ids).
export const BrowserCommand = z.discriminatedUnion("action", [
  // Without tabId: a new tab, in the casm group of `near`'s window (else the last shared tab's).
  z.object({ action: z.literal("open"), tabId: z.number().int().optional(), url: z.string(), near: z.number().int().optional() }),
  z.object({ action: z.literal("snapshot"), tabId: z.number().int() }),
  z.object({ action: z.literal("click"), tabId: z.number().int(), ref: z.string(), newTab: z.boolean().optional() }),
  z.object({ action: z.literal("type"), tabId: z.number().int(), ref: z.string(), text: z.string(), submit: z.boolean().optional() }),
  z.object({ action: z.literal("press"), tabId: z.number().int(), key: z.string() }),
  z.object({ action: z.literal("screenshot"), tabId: z.number().int() }),
  z.object({ action: z.literal("eval"), tabId: z.number().int(), expression: z.string() }),
  z.object({ action: z.literal("dialog"), tabId: z.number().int(), response: z.enum(["accept", "dismiss"]).optional(), text: z.string().optional() }),
  z.object({ action: z.literal("upload"), tabId: z.number().int(), ref: z.string(), files: z.array(BrowserFile) }),
  z.object({ action: z.literal("downloads") }),
  z.object({ action: z.literal("download"), tabId: z.number().int(), n: z.number().int(), maxBytes: z.number().int() }),
  z.object({ action: z.literal("cancelDownload"), tabId: z.number().int(), n: z.number().int() }),
]);
export type BrowserCommand = z.infer<typeof BrowserCommand>;
export const BROWSER_COMMAND_METHOD = "browser.command";

// ---------------------------------------------------------------------------
// Methods

const Empty = z.object({});
const ById = z.object({ id: z.string() });
const Ok = z.object({ ok: z.literal(true) });

function method<P extends z.ZodType, R extends z.ZodType>(params: P, result: R) {
  return { params, result };
}

export const methods = {
  // A connection opened without an Authorization header (browsers can't set
  // one) sends this first, within 10 seconds. Until it succeeds every other
  // method fails with Unauthorized and the socket is closed; a wrong token too.
  // On a connection that is already authenticated it does nothing.
  auth: method(z.object({ token: z.string() }), Ok),

  // Standard global provider instructions, grouped by resolved target. Writes
  // accept only paths discovered here and always require a version precondition.
  "host.agentsMd": method(Empty, z.object({ files: z.array(HostAgentsMdFile) })),
  "host.setAgentsMd": method(
    z.object({ path: z.string(), content: z.string(), expectedSha256: z.string().nullable() }),
    HostAgentsMdFile,
  ),

  // Read-only CPU, load and memory of this host, read on demand (nothing runs between calls).
  "host.stats": method(Empty, HostStats),

  "server.info": method(
    Empty,
    z.object({ id: z.string(), name: z.string(), version: z.string(), protocol: z.number(), providers: z.array(ProviderId), projectRoots: z.array(z.string()).optional() }),
  ),

  // The host's agent prompt: put ahead of every agent's config.systemPrompt
  // when its session opens (start or resume), for all providers. `content` is
  // the template in effect: <state dir>/agent-prompt.md when there is one
  // (`custom`), else `default`. {{placeholders}} are filled per agent; `rendered`
  // is the result for `agentId`, or for an example agent. Null when disabled.
  "server.agentPrompt": method(z.object({ agentId: z.string().optional() }), AgentPromptInfo),
  // `content` saves agent-prompt.md (null deletes it, back to the default);
  // `enabled` is "agentPrompt" in the host's config.json. Applies to sessions
  // opened afterwards.
  "server.setAgentPrompt": method(
    z.object({ content: z.string().nullable().optional(), enabled: z.boolean().optional() }),
    AgentPromptInfo,
  ),

  "server.settings": method(Empty, ServerSettings),
  // Saves the given settings; applies from the next idle check.
  "server.setSettings": method(ServerSettings.partial(), ServerSettings),

  // Peer servers (edited with `casm peer add|rm` on the server). `probe`
  // connects to each one to report `reachable`.
  "peer.list": method(z.object({ probe: z.boolean().optional() }), z.object({ peers: z.array(Peer) })),

  // Models and modes the agent offers on this host. Cached; `refresh` re-reads.
  "provider.catalog": method(z.object({ provider: ProviderId, refresh: z.boolean().optional() }), Catalog),
  "schedule.list": method(z.object({ agentId: z.string().optional(), projectId: z.string().optional() }), z.object({ schedules: z.array(Schedule) })),
  "schedule.create": method(
    z.object({ name: z.string().min(1).optional(), cadence: ScheduleCadence, target: ScheduleTarget, prompt: z.string().min(1), enabled: z.boolean().optional() }),
    Schedule,
  ),
  "schedule.update": method(
    z.object({
      id: z.string(),
      name: z.string().min(1).optional(),
      cadence: ScheduleCadence.optional(),
      target: ScheduleTarget.optional(),
      prompt: z.string().min(1).optional(),
      enabled: z.boolean().optional(),
    }),
    Schedule,
  ),
  "schedule.delete": method(ById, Ok),
  // Runs it now, without changing its cadence.
  "schedule.runNow": method(ById, ScheduleRun),

  // Everything waiting on this server: pending messages of every agent, and
  // agents blocked on a permission prompt or a question.
  "pending.list": method(
    Empty,
    z.object({
      messages: z.array(PendingMessage),
      blocked: z.array(z.object({ agentId: z.string(), permissions: z.number(), questions: z.number() })),
    }),
  ),
  // Latest known subscription limits per provider (all installed ones by default).
  // `refresh` asks providers that can be queried; others report what their
  // sessions last saw.
  "provider.limits": method(
    z.object({ provider: ProviderId.optional(), refresh: z.boolean().optional() }),
    z.object({ limits: z.array(ProviderLimits) }),
  ),

  // Estimated cost per day over the last `days` (default 7, today included) for
  // each installed provider whose agent records a per-call cost (OpenCode, pi),
  // summed over this host's casm agents from the agents' own session data: the
  // agent's catalog price × tokens, not a bill. Free, local and unpriced models
  // count as 0. Days are the server's local days (`timeZone`).
  "provider.costs": method(
    z.object({ days: z.number().int().min(1).max(90).optional() }),
    z.object({ today: z.string(), timeZone: z.string(), costs: z.array(ProviderCosts) }),
  ),

  // Files and directories under `cwd` (or the agent's cwd) matching `query`,
  // for @-mentions. Paths are relative; .gitignore is respected.
  "fs.search": method(
    z.object({ agentId: z.string().optional(), cwd: z.string().optional(), query: z.string(), limit: z.number().optional() }),
    z.object({ root: z.string(), entries: z.array(z.object({ path: z.string(), kind: z.enum(["file", "dir"]) })) }),
  ),

  // Read-only access to files inside project folders. Paths must stay inside a
  // project folder once symlinks and ".." are resolved; anything else is refused.
  // A file's info and, for text, its first `maxBytes` (default and at most
  // 1 MiB). `content` is null for binary files and directories.
  "fs.openOnHost": method(z.object({ path: z.string().min(1) }), Ok),
  "fs.read": method(z.object({ path: z.string(), maxBytes: z.number().int().positive().optional() }), FileContent),
  "fs.list": method(
    z.object({ path: z.string() }),
    z.object({ path: z.string(), truncated: z.boolean(), entries: z.array(z.object({ name: z.string(), path: z.string(), kind: z.enum(["file", "dir", "other"]) })) }),
  ),
  // A short-lived URL path (/dl/<signed token>, about 5 minutes, this one file)
  // the HTTP server streams the file from, relative to the server the client is
  // connected to. With `host` it is a peer's file, streamed through this server.
  // `inline` serves images for display instead of as an attachment.
  "fs.downloadLink": method(
    z.object({ path: z.string(), inline: z.boolean().optional() }),
    z.object({ url: z.string(), name: z.string(), size: z.number(), expiresAt: z.string() }),
  ),

  // File attachments: any file a message carries, sent in chunks so a big one
  // fits the socket's frame limit (16 MiB) and travels through a peer like any
  // other call. `upload.start` stages one file (at most MAX_ATTACHMENT_BYTES);
  // `upload.chunk` appends base64 `data` at `offset` (the bytes received so
  // far), at most `chunkSize` bytes each. A finished upload goes to
  // agent.send or agent.create as one of `attachments`, which saves it in the
  // root of the agent's project folder. Unused uploads expire after an hour.
  "upload.start": method(
    z.object({ name: z.string().min(1), size: z.number().int().nonnegative(), mediaType: z.string().optional() }),
    z.object({ uploadId: z.string(), chunkSize: z.number() }),
  ),
  "upload.chunk": method(
    z.object({ uploadId: z.string(), offset: z.number().int().nonnegative(), data: z.string() }),
    z.object({ received: z.number(), size: z.number() }),
  ),

  // Web Push (RFC 8030/8291/8292): notifications agents send on request
  // (push.notify) reach every browser subscribed on this server. `publicKey`:
  // the VAPID application server key (base64url) for PushManager.subscribe.
  // `endpoint` marks the caller's own device `current`.
  "push.list": method(z.object({ endpoint: z.string().optional() }), z.object({ publicKey: z.string(), devices: z.array(PushDevice) })),
  // Registers (or refreshes) a PushSubscription; the same endpoint keeps its id.
  // `origin`: the page's origin, used as the VAPID contact.
  "push.subscribe": method(
    z.object({
      subscription: z.object({ endpoint: z.url(), keys: z.object({ p256dh: z.string(), auth: z.string() }) }),
      label: z.string().max(80),
      origin: z.string().optional(),
    }),
    PushDevice,
  ),
  // By id (any device) or by the caller's own endpoint.
  "push.unsubscribe": method(z.object({ id: z.string().optional(), endpoint: z.string().optional() }), z.object({ removed: z.boolean() })),
  // Sends a test notification to one device now; fails with the push service's answer.
  "push.test": method(ById, Ok),
  // Notifies the user: a push to every device subscribed here (or the one whose
  // label or id is `device`).
  // `sender` (as in agent.send) attributes it: a local agent titles it
  // "<agent> · <project>" and links to the agent. `url` is a path on this
  // server's web client. At most 10 a minute per sender (Busy beyond that).
  "push.notify": method(
    z.object({
      message: z.string().min(1).max(1000),
      title: z.string().max(200).optional(),
      url: z.string().optional(),
      device: z.string().optional(),
      sender: MessageSender.optional(),
    }),
    z.object({
      notification: UserNotification,
      delivered: z.number(),
      devices: z.number(),
      failed: z.array(z.object({ device: z.string(), error: z.string() })),
    }),
  ),

  "project.list": method(z.object({ includeArchived: z.boolean().optional() }), z.object({ projects: z.array(Project) })),
  "project.create": method(
    z.object({
      // Absolute path on the server; the name defaults to its last segment.
      path: z.string().min(1),
      name: z.string().min(1).optional(),
      group: z.string().nullish(),
      tags: z.array(z.string()).optional(),
      // Create the folder (and any missing parents) when it does not exist.
      createFolder: z.boolean().optional(),
    }),
    Project,
  ),
  "project.update": method(
    z.object({
      id: z.string(),
      // The name and folder are fixed at creation: agents key their memories
      // and sessions by the folder path.
      // null removes the project from its group.
      group: z.string().nullish(),
      tags: z.array(z.string()).optional(),
      sort: z.number().optional(),
      archived: z.boolean().optional(),
    }),
    Project,
  ),
  "project.delete": method(ById, Ok),

  // <project path>/AGENTS.md, which Codex, OpenCode, pi and Claude Code read.
  // `content` is null when the file doesn't exist.
  "project.agentsMd": method(ById, z.object({ path: z.string(), content: z.string().nullable(), sha256: z.string().nullable() })),
  "project.setAgentsMd": method(z.object({ id: z.string(), content: z.string(), expectedSha256: z.string().nullable().optional() }), z.object({ path: z.string(), content: z.string() })),
  // Each installed agent's memories that apply to the project folder. Agents
  // with no memory store (or nothing stored) are left out.
  "project.memories": method(ById, z.object({ agents: z.array(AgentMemories) })),

  "agent.list": method(
    z.object({ projectId: z.string().optional(), includeArchived: z.boolean().optional() }),
    z.object({ agents: z.array(Agent) }),
  ),
  "agent.get": method(ById, Agent),
  // The working directory is the project's folder, or `cwd`: a folder inside
  // it (absolute, or relative to the project path), e.g. a git worktree under
  // .worktrees/<task>. It must exist and resolve inside the project after
  // symlinks are followed.
  "agent.create": method(
    z.object({
      projectId: z.string(),
      cwd: z.string().min(1).optional(),
      provider: ProviderId,
      name: z.string().optional(),
      // The supplied name is provisional until the first reply can name the chat.
      autoTitle: z.boolean().optional(),
      config: AgentConfig.optional(),
      parent: AgentParent.optional(),
      tags: z.array(z.string()).optional(),
      sender: MessageSender.optional(),
      prompt: z.string().optional(),
      images: z.array(ImageData).optional(),
      // Finished uploads (upload.start), saved like agent.send's.
      attachments: z.array(z.string()).optional(),
    }),
    Agent,
  ),
  // `config` fields merge into the current config ("" clears one) and apply
  // when the session is next opened: right away if idle, else after the turn.
  "agent.update": method(
    z.object({
      id: z.string(),
      // Agents stay in the project they were created in.
      name: z.string().min(1).optional(),
      config: AgentConfig.optional(),
      tags: z.array(z.string()).optional(),
      archived: z.boolean().optional(),
    }),
    Agent,
  ),
  "agent.delete": method(ById, Ok),
  // Reads the provider's native transcript. `before` is an item index from a
  // previous page; omitted means "the latest".
  "agent.history": method(
    z.object({ id: z.string(), before: z.number().optional(), limit: z.number().optional() }),
    z.object({ items: z.array(Item), start: z.number(), total: z.number() }),
  ),
  // Searches the agent's whole history (sessions left by /restart included):
  // message text, Thinking, tool inputs and outputs, subagents, notices and
  // plans. Substring match, case-insensitive unless the query has a capital
  // letter. Matches come oldest first; past `limit` (default 500) only the
  // latest are returned, and `total` counts them all. `kinds` keeps only those
  // item kinds.
  "agent.find": method(
    z.object({
      id: z.string(),
      query: z.string().min(1),
      limit: z.number().int().nonnegative().optional(),
      kinds: z.array(FindMatch.shape.kind).optional(),
    }),
    z.object({ total: z.number(), matches: z.array(FindMatch) }),
  ),
  // Subscribe to live events. Returns the in-flight turn so a client that
  // connects mid-turn can catch up.
  "agent.subscribe": method(
    ById,
    z.object({
      status: AgentStatus,
      turn: z.array(AgentEvent),
      permissions: z.array(PermissionRequest),
      questions: z.array(QuestionRequest),
    }),
  ),
  "agent.unsubscribe": method(ById, Ok),
  // `queue` (default) runs after the current turn; `steer` injects into it.
  // `messageId`: a client-chosen UUID for the message, used as its pending id and
  // its user item id, so the client can show it at once and match it by id.
  // Sending the same id again (say after a lost response) does not send it twice:
  // it returns `queued` with the pending id while it waits, else `queued: false`.
  "agent.send": method(
    z.object({
      id: z.string(),
      text: z.string(),
      messageId: z.string().uuid().optional(),
      sender: MessageSender.optional(),
      images: z.array(ImageData).optional(),
      // Finished uploads (upload.start). Each is saved in the root of the
      // agent's project folder when the message is accepted (queued ones too),
      // under its own name or "name (1).ext" when that is taken, and the text
      // gains one ATTACHMENT_LINE per file for the agent to read it from there.
      attachments: z.array(z.string()).optional(),
      whenBusy: z.enum(["queue", "steer"]).optional(),
      // While the provider is known to be over its limit: "queue" (default)
      // defers the prompt until the reset; "fail" rejects with code 1004.
      whenLimited: z.enum(["queue", "fail"]).optional(),
    }),
    z.object({ queued: z.boolean(), deferredUntil: z.string().optional(), pendingId: z.string().optional() }),
  ),
  // Latest known context/cost: from the live session, else read from the
  // provider's store. Null when the agent has not run yet.
  "agent.usage": method(ById, z.object({ usage: Usage.nullable() })),
  // Transcript of one subagent (Item.subagent id) from the provider's store.
  "agent.subagentHistory": method(
    z.object({ id: z.string(), subagentId: z.string(), limit: z.number().optional() }),
    z.object({ items: z.array(Item) }),
  ),
  // Subagents of one agent (`id`), or of every agent. Running ones first, then
  // the most recently seen. The live ones come from the running sessions; for
  // one agent, those its transcript records are added too. `limit` caps the
  // finished ones per agent (default 10).
  "agent.subagents": method(
    z.object({ id: z.string().optional(), limit: z.number().int().nonnegative().optional() }),
    z.object({ subagents: z.array(SubagentInfo) }),
  ),
  // Slash commands and skills the agent accepts. Send them as text ("/name args").
  "agent.mcpStatus": method(ById, McpStatus),
  "agent.mcpReconnect": method(ById.extend({ server: z.string().min(1).optional() }), McpAction),
  "agent.mcpToggle": method(ById.extend({ server: z.string().min(1), enabled: z.boolean() }), McpAction),
  "agent.commands": method(ById.extend({ refresh: z.boolean().optional() }), z.object({ commands: z.array(Command) })),
  // Runs a shell command in the agent's cwd as the user ("!cmd"). It shows as a
  // tool item with streamed output, and lands in the agent's own history and
  // context the way the agent does it natively. Rejected while a turn runs.
  "agent.shell": method(z.object({ id: z.string(), command: z.string().min(1) }), Ok),
  // Messages waiting to be sent to this agent, in order.
  "agent.pending": method(ById, z.object({ messages: z.array(PendingMessage) })),
  // Retry now: a message held back by a failure or a limit gets one attempt
  // right away when the agent is idle (another failure keeps it in its place);
  // while the agent is busy it stops holding the queue and goes after the turn.
  "agent.retryPending": method(
    z.object({ id: z.string(), messageId: z.string() }),
    z.object({ queued: z.boolean(), deferredUntil: z.string().optional(), pendingId: z.string().optional() }),
  ),
  // Sends one pending message now, with its images: steered into the running
  // turn, or as a new turn when the agent is idle.
  // Makes one explicit retry even during a usage-limit deferral; another limit
  // response defers it again. NotFound
  // when the message is gone (sent or cancelled meanwhile).
  "agent.steerPending": method(
    z.object({ id: z.string(), messageId: z.string() }),
    z.object({ queued: z.boolean(), deferredUntil: z.string().optional(), pendingId: z.string().optional() }),
  ),
  // Replaces the text of a pending message in place (its images, sender and
  // place in the queue stay). NotFound when it is gone (sent or cancelled meanwhile).
  "agent.editPending": method(z.object({ id: z.string(), messageId: z.string(), text: z.string() }), Ok),
  // Cancels one pending message, or all of them when `messageId` is omitted.
  // Cancelling the one that held the queue lets the rest go on.
  "agent.cancelPending": method(z.object({ id: z.string(), messageId: z.string().optional() }), z.object({ cancelled: z.number() })),
  // Interrupts the running turn. Pending messages stay; the next one goes
  // after it as usual.
  "agent.interrupt": method(ById, Ok),
  // Reload: new process, same native session. Restart: next turn starts a new session.
  "agent.reload": method(ById, Ok),
  "agent.restart": method(ById, Ok),
  // Omit `answers` to dismiss the question.
  "agent.answerQuestion": method(z.object({ id: z.string(), requestId: z.string(), answers: Answers.optional() }), Ok),
  "agent.respondPermission": method(
    z.object({ id: z.string(), requestId: z.string(), decision: PermissionDecision, message: z.string().optional() }),
    Ok,
  ),
  // The casm browser extension: agents act on tabs the user shared, through
  // the extension connected to this server. Each call fails at once when no
  // extension is connected (Unreachable), the tab isn't shared (NotFound), the
  // target is ambiguous (InvalidParams) or a dialog is waiting (Busy); nothing
  // is queued.
  // See BrowserTarget for which tab a call acts on.
  "browser.list": method(Empty, z.object({ browsers: z.array(BrowserInfo) })),
  "browser.tabs": method(z.object({ browser: z.string().optional() }), z.object({ tabs: z.array(BrowserTab), browsers: z.array(BrowserInfo) })),
  // Navigates a shared tab to an http(s) URL, or opens a new background tab
  // (`newTab`, or when the browser shares none yet) in the casm group of the
  // target tab's window, which it then reports in `opened` too.
  "browser.open": method(BrowserTarget.extend({ url: z.string(), newTab: z.boolean().optional() }), BrowserResult),
  // The page's accessibility tree as text, iframes included; [eN] marks refs
  // for click, type and upload, valid until the next snapshot or navigation.
  "browser.snapshot": method(BrowserTarget, BrowserResult.extend({ text: z.string() })),
  // `newTab`: a Control-click (Command on macOS), so a link opens in a new tab,
  // which joins the casm group and comes back in `opened`.
  "browser.click": method(BrowserTarget.extend({ ref: z.string(), newTab: z.boolean().optional() }), BrowserResult),
  // Focuses the element and inserts the text (replacing an input's value); `submit` presses Enter after.
  "browser.type": method(BrowserTarget.extend({ ref: z.string(), text: z.string(), submit: z.boolean().optional() }), BrowserResult),
  // A key ("Enter", "Tab", "ArrowDown", "a"), with modifiers as "Control+a", "Shift+Tab".
  "browser.press": method(BrowserTarget.extend({ key: z.string() }), BrowserResult),
  // The visible part of the page, base64 PNG. Fails when the tab isn't in
  // front: casm never switches tabs, the user does.
  "browser.screenshot": method(BrowserTarget, BrowserResult.extend({ mediaType: z.string(), data: z.string() })),
  // A JavaScript expression in the page (promises awaited); its JSON value.
  "browser.eval": method(BrowserTarget.extend({ expression: z.string() }), BrowserResult.extend({ value: z.unknown() })),
  // Without `response`: the open dialog, if any. With it: accepts (with
  // `text` for a prompt) or dismisses it.
  "browser.dialog": method(BrowserTarget.extend({ response: z.enum(["accept", "dismiss"]).optional(), text: z.string().optional() }), BrowserResult),
  // Sets files on a file input (`ref` is the input, an element holding one,
  // or anything when its frame has exactly one). BROWSER_FILE_MAX_BYTES in all.
  "browser.upload": method(BrowserTarget.extend({ ref: z.string(), files: z.array(BrowserFile).min(1) }), BrowserResult),
  // Downloads the shared tabs started, of every browser (or of `browser`).
  "browser.downloads": method(z.object({ browser: z.string().optional() }), z.object({ downloads: z.array(BrowserDownload) })),
  // A download's content, fetched again inside the page that started it (so
  // with its cookies), at most BROWSER_FILE_MAX_BYTES.
  "browser.download": method(z.object({ id: z.string() }), z.object({ download: BrowserDownload, mimeType: z.string(), data: z.string() })),
  // Cancels a download still in progress in the browser (chrome.downloads.cancel),
  // e.g. one waiting for the user at a save dialog after its content was fetched.
  "browser.cancelDownload": method(z.object({ id: z.string() }), z.object({ download: BrowserDownload })),
  // From the extension: this connection is a browser sharing exactly `tabs`.
  // Sent on connect and after every change; `browserId` is stable per install.
  "browser.share": method(z.object({ browserId: z.string().min(1), label: z.string().optional(), tabs: z.array(SharedTab) }), Ok),
  // Resolves when the agent is idle (or waiting for permission or an answer) or the timeout passes.
  // `lastTurn`: how the agent's last turn since the server started ended; `kept`: the
  // pending messages it kept as failed (prompts nothing came back for), oldest first.
  "agent.wait": method(
    z.object({ id: z.string(), timeoutMs: z.number().optional() }),
    z.object({
      status: AgentStatus,
      timedOut: z.boolean(),
      lastReply: z.string().nullable(),
      lastTurn: z
        .object({ outcome: z.enum(["completed", "interrupted", "failed"]), error: z.string().optional(), kept: z.array(z.string()).optional() })
        .nullable()
        .optional(),
    }),
  ),
} as const;

export type Methods = typeof methods;
export type MethodName = keyof Methods;
export type Params<M extends MethodName> = z.input<Methods[M]["params"]>;
export type Result<M extends MethodName> = z.infer<Methods[M]["result"]>;

export const notifications = {
  "agent.event": z.object({ agentId: z.string(), event: AgentEvent }),
  "agent.status": z.object({ agentId: z.string(), status: AgentStatus }),
  "agent.changed": z.object({ agent: Agent }),
  "agent.removed": z.object({ agentId: z.string() }),
  "project.changed": z.object({ project: Project }),
  "provider.limits": z.object({ limits: ProviderLimits }),
  "schedule.changed": z.object({ schedule: Schedule }),
  "schedule.removed": z.object({ scheduleId: z.string() }),
  "project.removed": z.object({ projectId: z.string() }),
  // The connection to a peer dropped; subscriptions made through it are gone.
  "peer.disconnected": z.object({ host: z.string() }),
  // The server's own connection to a peer was lost, or is back (after a loss
  // or a failed first connect): a client reloads that host's lists then, as
  // changes made meanwhile were missed. To every client.
  "peer.status": z.object({ host: z.string(), connected: z.boolean() }),
} as const;

export type Notifications = typeof notifications;
export type NotificationName = keyof Notifications;
export type NotificationParams<N extends NotificationName> = z.infer<Notifications[N]>;

// ---------------------------------------------------------------------------
// JSON-RPC envelope

// The largest file one attachment can be.
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

// A file attached to a message reaches the agent as a line of the message
// text, after a blank line: `Attached file: <name> (<media type>, <size>)
// saved at <absolute path>`. The text is the record (provider transcripts keep
// it), so clients show the lines as attachments by parsing them back.
export type Attachment = { name: string; mediaType: string; size: string; path?: string };
export function attachmentLine(a: Attachment): string {
  return `Attached file: ${a.name} (${a.mediaType}, ${a.size})${a.path ? ` saved at ${a.path}` : ""}`;
}
// The text a message is sent as: its own, a blank line, then the lines.
export function appendAttachmentLines(text: string, lines: string[]): string {
  if (!lines.length) return text;
  return text.trim() ? `${text.trimEnd()}\n\n${lines.join("\n")}` : lines.join("\n");
}
const ATTACHMENT_LINE = /^Attached file: (.+) \(([^\s,()]+), (\d+(?:\.\d+)? (?:B|KB|MB))\)(?: saved at (\/.*|[A-Za-z]:\\.*))?$/;
// Splits the attachment lines off the end of a message's text.
export function splitAttachments(text: string): { text: string; attachments: Attachment[] } {
  const lines = text.split("\n");
  const attachments: Attachment[] = [];
  let end = lines.length;
  while (end > 0) {
    const m = ATTACHMENT_LINE.exec(lines[end - 1]);
    if (!m) break;
    attachments.unshift({ name: m[1], mediaType: m[2], size: m[3], ...(m[4] ? { path: m[4] } : {}) });
    end--;
  }
  if (!attachments.length) return { text, attachments };
  return { text: lines.slice(0, end).join("\n").replace(/\n+$/, ""), attachments };
}
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  Internal: -32603,
  NotFound: 1001,
  Busy: 1002,
  Conflict: 1003,
  Limited: 1004,
  // A forwarded request's peer could not be reached or did not answer.
  Unreachable: 1005,
  // A missing, wrong or revoked token; the server then closes the socket (code 4401).
  Unauthorized: 1006,
} as const;

export type RpcRequest = { jsonrpc: "2.0"; id: number | string; method: string; params?: unknown; host?: string };
export type RpcResponse =
  | { jsonrpc: "2.0"; id: number | string; result: unknown }
  | { jsonrpc: "2.0"; id: number | string | null; error: { code: number; message: string; data?: unknown } };
export type RpcNotification = { jsonrpc: "2.0"; method: string; params: unknown; host?: string };
