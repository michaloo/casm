// Cursor via its CLI's Agent Client Protocol server (`cursor-agent acp`): one
// process per open session, JSON-RPC 2.0 over stdio, one message per line.
// https://cursor.com/docs/cli/acp, https://agentclientprotocol.com
//
// - Sessions: `session/new` or `session/load` (the native id is Cursor's chat
//   id, the one `cursor-agent --resume` takes). Turns are `session/prompt`;
//   its result (`stopReason`) ends the turn. `session/cancel` interrupts.
// - Transcript: `session/load` replays the chat as `session/update`
//   notifications. History opens a short-lived process to load it, unless a
//   live session already holds the transcript (replay + what it saw since).
// - Permissions: `session/request_permission` goes through askPermission with
//   Cursor's own options (allow once / always / reject).
// - Models: casm asks for Cursor's parameterized model picker
//   (`clientCapabilities._meta.parameterizedModelPicker`), so models are plain
//   names (`gemini-4-neon`) with their own effort option. The catalog is
//   Cursor's `cursor/list_available_models`; a session applies the model and
//   effort with `session/set_config_option`, the mode with `session/set_mode`.
// - Authentication is Cursor's own: `cursor-agent login` once on the host (or
//   CURSOR_API_KEY in the agent's env). casm never handles the credentials.
//
// ACP has no steering: a message sent during a turn waits in this adapter and
// starts the next native turn as soon as the running one ends, within the same
// casm turn. User shell commands run in the agent's folder here; their output
// reaches the model with the next prompt.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import spawn from "cross-spawn";
import { shellCommand, stopProcess } from "../platform.ts";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import type { Catalog, Command, ImageData, Item, ModelInfo, ModeInfo, PermissionDecision, PlanEntry, QuestionRequest, Usage } from "@casm/protocol";
import { providerEnv } from "./env.ts";
import { outputDelta } from "./output.ts";
import type { OpenOptions, Provider, ProviderContext, ProviderSession } from "./types.ts";

const MAX_TOOL_OUTPUT = 8000;
const START_TIMEOUT_MS = 60_000;

type Rec = Record<string, unknown>;
type Tool = Extract<Item, { kind: "tool" }>;
type Notice = Extract<Item, { kind: "notice" }>;

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});

function truncate(text: string): string {
  return text.length > MAX_TOOL_OUTPUT ? text.slice(0, MAX_TOOL_OUTPUT) + "\n…(truncated)" : text;
}

export function cursorBin(): string {
  return process.env.CASM_CURSOR_PATH ?? "cursor-agent";
}

// CASM_CURSOR_ARGS: extra arguments before the `acp` subcommand (global options).
function cursorArgs(): string[] {
  return [...(process.env.CASM_CURSOR_ARGS ?? "").split(" ").filter(Boolean), "acp"];
}

// --- normalization (shared by history and live sessions)

// Text of an ACP content block (text, resource links, embedded resources).
function blockText(b: unknown): string {
  const c = rec(b);
  if (c.type === "text") return String(c.text ?? "");
  if (c.type === "resource_link") return String(c.uri ?? c.name ?? "");
  if (c.type === "resource") return String(rec(c.resource).text ?? rec(c.resource).uri ?? "");
  return "";
}

// A tool call's output: content blocks, diffs and terminals, else rawOutput.
export function toolOutput(update: Rec): string | undefined {
  const parts: string[] = [];
  if (Array.isArray(update.content)) {
    for (const entry of update.content as Rec[]) {
      if (entry.type === "content") parts.push(blockText(entry.content));
      else if (entry.type === "diff") parts.push(diffText(entry));
    }
  }
  const text = parts.filter(Boolean).join("\n");
  if (text) return truncate(text);
  const raw = update.rawOutput;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") return truncate(raw);
  const r = rec(raw);
  // Shell results ({ exitCode, stdout, stderr }) and reads ({ content }).
  if (["output", "stdout", "stderr", "content", "text"].some((k) => typeof r[k] === "string"))
    return truncate([r.output, r.stdout, r.content, r.text, r.stderr].filter((v) => typeof v === "string" && v).join("\n"));
  return truncate(JSON.stringify(raw, null, 2));
}

function diffText(d: Rec): string {
  const path = String(d.path ?? "");
  const oldText = typeof d.oldText === "string" ? d.oldText : null;
  const newText = String(d.newText ?? "");
  const lines = [`--- ${oldText === null ? "/dev/null" : path}`, `+++ ${path}`];
  for (const l of (oldText ?? "").split("\n")) if (oldText) lines.push(`-${l}`);
  for (const l of newText.split("\n")) lines.push(`+${l}`);
  return lines.join("\n");
}

// What casm shows as the tool's input: Cursor's raw input when it sends one,
// else the paths the call touches.
function toolInput(update: Rec, prev?: unknown): unknown {
  if (update.rawInput !== undefined && update.rawInput !== null) return update.rawInput;
  const locations = Array.isArray(update.locations) ? (update.locations as Rec[]).map((l) => str(l.path)).filter(Boolean) : [];
  if (locations.length === 1) return { path: locations[0] };
  if (locations.length > 1) return { paths: locations };
  return prev;
}

const TOOL_KINDS: Record<string, string> = {
  read: "Read", edit: "Edit", delete: "Delete", move: "Move", search: "Search",
  execute: "Shell", think: "Think", fetch: "Fetch", switch_mode: "Mode",
};

function toolName(update: Rec, prev?: Tool): string {
  return str(update.title) ?? prev?.name ?? TOOL_KINDS[String(update.kind)] ?? "tool";
}

function toolStatus(status: unknown, prev?: Tool["status"]): Tool["status"] {
  if (status === "completed") return "done";
  if (status === "failed") return "error";
  if (status === "pending" || status === "in_progress") return "running";
  return prev ?? "running";
}

export function planEntries(entries: unknown): PlanEntry[] {
  if (!Array.isArray(entries)) return [];
  return (entries as Rec[]).map((e): PlanEntry => {
    const s = String(e.status ?? "pending");
    return { text: String(e.content ?? e.text ?? ""), status: s === "in_progress" || s === "completed" ? s : "pending" };
  }).filter((e) => e.text);
}

// Turns `session/update` notifications into transcript items. Message chunks
// accumulate into one item until another kind of update arrives; tool calls
// upsert by their id. Used for replays (history) and live sessions alike.
export class Transcript {
  readonly items = new Map<string, Item>();
  private tools = new Map<string, Tool>();
  private current: { kind: "user" | "assistant" | "reasoning"; id: string; messageId?: string; text: string; images?: ImageData[] } | null = null;
  private seq = 0;
  private users = 0;
  private prefix: string;
  // User messages are `user:<chat id>:<n>`, numbered in chat order: the same in
  // every replay of that chat and distinct across an agent's chats (/restart),
  // so a sender recorded live (userMessageId) finds them again.
  chatId = "";

  constructor(prefix = "m", chatId = "") {
    this.prefix = prefix;
    this.chatId = chatId;
  }

  private userId() {
    return `user:${this.chatId}:${this.users++}`;
  }

  // Returns the items that changed, and text appended to a message as a delta.
  apply(update: Rec): { items: Item[]; delta?: { kind: "assistant" | "reasoning"; text: string } } {
    const kind = String(update.sessionUpdate);
    switch (kind) {
      case "user_message_chunk":
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const k = kind === "user_message_chunk" ? "user" : kind === "agent_message_chunk" ? "assistant" : "reasoning";
        const content = rec(update.content);
        // A new message: another kind, or Cursor's message id changed.
        const messageId = str(update.messageId);
        if (!this.current || this.current.kind !== k || (messageId && this.current.messageId !== messageId)) {
          this.current = { kind: k, id: k === "user" ? this.userId() : `${this.prefix}${++this.seq}`, ...(messageId ? { messageId } : {}), text: "" };
        }
        const cur = this.current;
        if (content.type === "image" && typeof content.data === "string") {
          (cur.images ??= []).push({ mediaType: String(content.mimeType ?? "image/png"), data: content.data });
          return { items: [this.put(cur)] };
        }
        const text = blockText(content);
        if (!text) return { items: [] };
        cur.text += text;
        return { items: [this.put(cur)], ...(k !== "user" ? { delta: { kind: k, text } } : {}) };
      }
      case "tool_call":
      case "tool_call_update": {
        this.current = null;
        const id = String(update.toolCallId);
        const prev = this.tools.get(id);
        const output = toolOutput(update);
        const tool: Tool = {
          kind: "tool",
          id,
          name: toolName(update, prev),
          input: toolInput(update, prev?.input),
          status: toolStatus(update.status, prev?.status),
          ...(output !== undefined ? { output } : prev?.output !== undefined ? { output: prev.output } : {}),
        };
        this.tools.set(id, tool);
        this.items.set(id, tool);
        return { items: [tool] };
      }
      case "plan": {
        const plan: Item = { kind: "plan", id: "plan", entries: planEntries(update.entries) };
        this.items.set(plan.id, plan);
        return { items: [plan] };
      }
    }
    return { items: [] };
  }

  // Closes the message being streamed: the next chunk starts a new item.
  break() {
    this.current = null;
  }

  // A notice or a casm-side item (user shell command) kept in order.
  add(item: Item) {
    this.current = null;
    this.items.set(item.id, item);
  }

  // A prompt sent live, under the manager's item id. Returns the id a replay
  // of the chat will give it.
  addPrompt(item: Extract<Item, { kind: "user" }>): string {
    this.add(item);
    return this.userId();
  }

  private put(cur: NonNullable<Transcript["current"]>): Item {
    const item: Item = cur.kind === "user"
      ? { kind: "user", id: cur.id, text: stripContext(cur.text).trim(), ...(cur.images?.length ? { images: cur.images } : {}) }
      : { kind: cur.kind, id: cur.id, text: cur.text };
    this.items.set(item.id, item);
    return item;
  }

  values(): Item[] {
    return [...this.items.values()].filter((i) => !(i.kind === "user" && !i.text && !i.images) && !((i.kind === "assistant" || i.kind === "reasoning") && !i.text.trim()));
  }
}

// --- catalog

type AcpMode = { id: string; name?: string; description?: string | null };
type ConfigOption = { id: string; category?: string; currentValue?: string; options?: { value: string; name?: string }[] };

// Cursor's modes (it accepts no others: `session/set_mode`).
export const CURSOR_MODES: ModeInfo[] = [
  { id: "agent", name: "Agent", description: "Full agent capabilities with tool access" },
  { id: "plan", name: "Plan", description: "Read-only mode for planning and designing before implementation" },
  { id: "ask", name: "Ask", description: "Q&A mode - no edits or command execution" },
];

// The effort option of a model or session: Cursor's `thought_level` category.
export function effortOption(options: unknown): ConfigOption | undefined {
  return Array.isArray(options) ? (options as ConfigOption[]).find((o) => o.category === "thought_level") : undefined;
}

// `cursor/list_available_models`: { models: [{ value, name, configOptions }] }.
// `default` is Cursor's Auto.
export function parseModels(result: Rec): ModelInfo[] {
  const list = Array.isArray(result.models) ? (result.models as Rec[]) : [];
  return list.filter((m) => str(m.value)).map((m): ModelInfo => {
    const efforts = effortOption(m.configOptions)?.options?.map((o) => o.value) ?? [];
    return {
      id: String(m.value),
      ...(str(m.name) ? { name: String(m.name) } : {}),
      ...(m.value === "default" ? { description: "Cursor picks the model" } : {}),
      ...(efforts.length ? { efforts } : {}),
    };
  });
}

// Modes from a `session/new` or `session/load` result.
export function sessionModes(result: Rec): ModeInfo[] {
  const list = rec(result.modes).availableModes;
  return Array.isArray(list) ? (list as AcpMode[]).map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}), ...(m.description ? { description: m.description } : {}) })) : [];
}

// A configured model as Cursor's model name: older variant ids
// (`gemini-4-neon[reasoning_effort=high]`, `default[]`) name the same model.
export function modelName(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}

// `available_commands_update` entries as casm commands.
export function parseCommands(list: unknown): Command[] {
  if (!Array.isArray(list)) return [];
  return (list as Rec[]).filter((c) => str(c.name)).map((c) => {
    const hint = str(rec(c.input).hint);
    return { name: String(c.name).replace(/^\//, ""), ...(str(c.description) ? { description: String(c.description) } : {}), ...(hint ? { argumentHint: hint } : {}), kind: "command" };
  });
}

// casm's MCP server config (Claude's shape) in ACP's: stdio servers take
// args/env as arrays, remote ones a type and headers.
export function acpMcpServers(servers: Record<string, unknown> | undefined): Rec[] {
  return Object.entries(servers ?? {}).map(([name, value]) => {
    const s = rec(value);
    const pairs = (v: unknown) => Object.entries(rec(v)).map(([n, val]) => ({ name: n, value: String(val) }));
    if (typeof s.url === "string") return { type: s.type === "sse" ? "sse" : "http", name, url: s.url, headers: pairs(s.headers) };
    return { name, command: String(s.command ?? ""), args: Array.isArray(s.args) ? s.args.map(String) : [], env: pairs(s.env) };
  });
}

// The permission option for a casm decision; undefined when Cursor offers none
// (the request is then cancelled). A one-time allow never picks a lasting one.
export function permissionOption(options: Rec[], decision: PermissionDecision): string | undefined {
  const pick = (...kinds: string[]) => kinds.map((k) => options.find((o) => o.kind === k)).find(Boolean)?.optionId;
  const id = decision === "allowAlways" ? pick("allow_always", "allow_once") : decision === "allow" ? pick("allow_once") : pick("reject_once", "reject_always");
  return id === undefined ? undefined : String(id);
}

// Cursor's `cursor/ask_question` ({ title?, questions: [{ id, prompt,
// options: [{ id, label }], allowMultiple }] }) as a casm question.
export function askQuestionRequest(id: string, params: Rec): QuestionRequest | null {
  const questions = Array.isArray(params.questions) ? (params.questions as Rec[]) : [];
  const prompts = questions.filter((q) => str(q.id) && str(q.prompt)).map((q) => ({
    id: String(q.id),
    text: String(q.prompt),
    kind: "select" as const,
    options: (Array.isArray(q.options) ? (q.options as Rec[]) : []).map((o) => ({ label: String(o.label ?? o.id) })),
    ...(q.allowMultiple === true ? { multiple: true } : {}),
  }));
  return prompts.length ? { id, ...(str(params.title) ? { title: String(params.title) } : {}), prompts } : null;
}

// casm's answers (option labels) as Cursor's, by option id; null skips.
export function askQuestionResponse(params: Rec, answers: Record<string, unknown> | null): Rec {
  if (!answers) return { outcome: { outcome: "skipped", reason: "The user dismissed the question" } };
  const questions = Array.isArray(params.questions) ? (params.questions as Rec[]) : [];
  return {
    outcome: {
      outcome: "answered",
      answers: questions.filter((q) => answers[String(q.id)] !== undefined).map((q) => {
        const picked = ([] as unknown[]).concat(answers[String(q.id)]).map(String);
        const options = Array.isArray(q.options) ? (q.options as Rec[]) : [];
        return { questionId: String(q.id), selectedOptionIds: options.filter((o) => picked.includes(String(o.label ?? o.id))).map((o) => String(o.id)) };
      }),
    },
  };
}

// casm adds context to a prompt (the agent's instructions on a chat's first
// prompt, the output of user shell commands) inside this marker; history
// strips it so the transcript shows what the user typed.
const CONTEXT_OPEN = "<casm-context>\n";
const CONTEXT_CLOSE = "\n</casm-context>\n\n";
export const withContext = (context: string, text: string) => (context ? `${CONTEXT_OPEN}${context}${CONTEXT_CLOSE}${text}` : text);
export function stripContext(text: string): string {
  if (!text.startsWith(CONTEXT_OPEN)) return text;
  const end = text.indexOf(CONTEXT_CLOSE);
  return end < 0 ? text : text.slice(end + CONTEXT_CLOSE.length);
}

// --- JSON-RPC over stdio

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

export class AcpProcess {
  readonly proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private seq = 0;
  private pending = new Map<number, Pending>();
  private stderr = "";
  private exited = false;
  onNotification: (method: string, params: Rec) => void = () => {};
  onRequest: (method: string, params: Rec) => Promise<unknown> = async () => { throw Object.assign(new Error("Method not found"), { code: -32601 }); };
  onExit: (error?: string) => void = () => {};

  constructor(cwd: string, env?: Record<string, string>) {
    this.proc = spawn(cursorBin(), cursorArgs(), { cwd, env: providerEnv(env), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (c: string) => this.read(c));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (c: string) => (this.stderr = (this.stderr + c).slice(-2000)));
    this.proc.stdin.on("error", () => {});
    this.proc.on("error", (e) => this.exit(e.message));
    this.proc.on("exit", (code, signal) => {
      const detail = this.stderr.trim() ? `: ${this.stderr.trim()}` : "";
      this.exit(code ? `cursor-agent exited with code ${code}${detail}` : signal ? `cursor-agent killed by ${signal}` : undefined);
    });
  }

  private exit(error?: string) {
    if (this.exited) return;
    this.exited = true;
    for (const p of this.pending.values()) p.reject(new Error(error ?? "cursor-agent exited"));
    this.pending.clear();
    this.onExit(error);
  }

  get alive() {
    return !this.exited;
  }

  // Splits on LF only: readline would also split on U+2028/U+2029 inside JSON strings.
  private read(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let m: Rec;
      try {
        m = JSON.parse(line) as Rec;
      } catch {
        continue;
      }
      this.handle(m);
    }
  }

  private handle(m: Rec) {
    if (typeof m.method === "string") {
      const params = rec(m.params);
      if (m.id === undefined || m.id === null) return this.onNotification(m.method, params);
      const id = m.id;
      this.onRequest(m.method, params).then(
        (result) => this.write({ jsonrpc: "2.0", id, result: result ?? null }),
        (e: Error & { code?: number }) => this.write({ jsonrpc: "2.0", id, error: { code: e.code ?? -32603, message: e.message } }),
      );
      return;
    }
    const p = this.pending.get(Number(m.id));
    if (!p) return;
    this.pending.delete(Number(m.id));
    const err = rec(m.error);
    if (m.error) p.reject(Object.assign(new Error(String(err.message ?? "cursor-agent error")), { code: err.code, data: err.data }));
    else p.resolve(m.result);
  }

  private write(msg: Rec) {
    if (this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  request<T = Rec>(method: string, params: Rec, timeoutMs?: number): Promise<T> {
    if (this.exited) return Promise.reject(new Error("cursor-agent exited"));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cursor-agent did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs) : undefined;
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v as T)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Rec) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  // initialize + authenticate with the host's Cursor login.
  async start(): Promise<Rec> {
    const init = await this.request<Rec>("initialize", {
      protocolVersion: 1,
      // Models by name with separate parameters (effort), not one id per variant.
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: { parameterizedModelPicker: true } },
      clientInfo: { name: "casm", version: "1" },
    }, START_TIMEOUT_MS);
    const methods = Array.isArray(init.authMethods) ? (init.authMethods as Rec[]) : [];
    if (methods.some((m) => m.id === "cursor_login")) {
      await this.request("authenticate", { methodId: "cursor_login" }, START_TIMEOUT_MS).catch((e: Error) => {
        throw new Error(`Cursor is not signed in on this host (run \`cursor-agent login\`): ${e.message}`);
      });
    }
    return init;
  }

  async close() {
    if (this.exited) return;
    const exited = new Promise<void>((r) => this.proc.once("exit", () => r()));
    this.proc.stdin.end();
    const timer = setTimeout(() => stopProcess(this.proc), 3000);
    await exited;
    clearTimeout(timer);
  }
}

// --- shared state: live transcripts, history reads, commands

// Live sessions and cached replays are keyed by chat, folder and the
// credentials the agent's env selects, so agents on different Cursor accounts
// never read each other's transcripts.
const liveSessions = new Map<string, CursorSession>();
// Replays of closed chats, kept briefly so paging through one transcript loads
// it once. A live session's turn drops its entry.
const HISTORY_TTL_MS = 30_000;
const historyCache = new Map<string, { sessionId: string; at: number; items: Promise<Item[]> }>();
// Commands Cursor announced, per working folder.
const commandsByCwd = new Map<string, Command[]>();

export function sessionKey(sessionId: string, cwd: string, env?: Record<string, string>): string {
  const account = ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"].map((k) => env?.[k] ?? "").join("\0");
  return JSON.stringify([sessionId, cwd, account ? createHash("sha256").update(account).digest("hex").slice(0, 16) : ""]);
}

function dropHistory(sessionId: string) {
  for (const [key, entry] of historyCache) if (entry.sessionId === sessionId) historyCache.delete(key);
}

// Loads a chat in a short-lived process and returns its replayed transcript.
async function loadHistory(sessionId: string, cwd: string, context?: ProviderContext): Promise<Item[]> {
  const acp = new AcpProcess(cwd, context?.env);
  const transcript = new Transcript("h", sessionId);
  acp.onNotification = (method, params) => {
    if (method === "session/update") transcript.apply(rec(params.update));
  };
  try {
    await acp.start();
    await acp.request("session/load", { sessionId, cwd, mcpServers: [] }, START_TIMEOUT_MS);
    return transcript.values();
  } finally {
    await acp.close().catch(() => {});
  }
}

// Cursor lists the account's models without a session.
async function fetchCatalog(): Promise<Catalog> {
  const acp = new AcpProcess(tmpdir());
  try {
    await acp.start();
    return { models: parseModels(await acp.request<Rec>("cursor/list_available_models", {}, START_TIMEOUT_MS)), modes: CURSOR_MODES };
  } finally {
    await acp.close().catch(() => {});
  }
}

// --- live session

type Message = { text: string; itemId: string; images?: ImageData[] };

class CursorSession implements ProviderSession {
  private acp: AcpProcess;
  private opts: OpenOptions;
  private sessionId: string | null = null;
  private liveKey: string | null = null;
  private ready: Promise<void>;
  private transcript = new Transcript("m");
  private loading = false;
  private running = false;
  private casmTurnId?: string;
  private interrupted = false;
  private turnAbort = new AbortController();
  // Messages steered into a turn: ACP has no steering, so each starts the next
  // native turn when the running one ends.
  private queued: Message[] = [];
  // Context for the next prompt: the agent's instructions on a new chat, the
  // output of user shell commands.
  private context: string[] = [];
  private shellProc: ReturnType<typeof spawn> | null = null;
  private toolText = new Map<string, string>();
  // Assistant and reasoning text already sent as complete items.
  private emitted = new Map<string, string>();
  private model: string | undefined;
  private mode: string | undefined;
  private seq = 0;

  constructor(opts: OpenOptions) {
    this.opts = opts;
    this.acp = new AcpProcess(opts.cwd, opts.config.env);
    this.acp.onNotification = (method, params) => this.notification(method, params);
    this.acp.onRequest = (method, params) => this.request(method, params);
    let openError: string | undefined;
    this.acp.onExit = (error) => {
      if (this.liveKey && liveSessions.get(this.liveKey) === this) liveSessions.delete(this.liveKey);
      this.turnAbort.abort();
      this.dropQueued("the Cursor process ended before the message was sent");
      // The manager ends the running turn and drops the session on `closed`.
      this.running = false;
      opts.emit({ type: "closed", error: openError ?? error });
    };
    this.ready = this.open();
    // A session that fails to open is closed: the next message opens a new one.
    this.ready.catch((e: Error) => {
      openError = e.message;
      stopProcess(this.acp.proc);
    });
  }

  private async open() {
    const { cwd, config, resumeId, emit } = this.opts;
    await this.acp.start();
    const mcpServers = acpMcpServers(config.mcpServers);
    let result: Rec;
    if (resumeId) {
      this.transcript.chatId = resumeId;
      this.loading = true;
      try {
        result = await this.acp.request<Rec>("session/load", { sessionId: resumeId, cwd, mcpServers }, START_TIMEOUT_MS);
      } finally {
        this.loading = false;
        this.transcript.break();
        // The replay is history, never live output.
        for (const item of this.transcript.values()) if (item.kind === "assistant" || item.kind === "reasoning") this.emitted.set(item.id, item.text);
      }
      this.sessionId = resumeId;
    } else {
      result = await this.acp.request<Rec>("session/new", { cwd, mcpServers }, START_TIMEOUT_MS);
      this.sessionId = String(result.sessionId);
      this.transcript.chatId = this.sessionId;
    }
    // ACP has no system prompt: the current instructions go with the first
    // prompt after every open, so a resumed chat gets changed ones too.
    if (config.systemPrompt) this.context.push(config.systemPrompt);
    // An explicit mode must hold before any prompt: plan and ask restrict tools.
    const modes = sessionModes(result ?? {});
    const currentMode = str(rec(result?.modes).currentModeId);
    if (config.mode && config.mode !== currentMode) {
      if (!modes.some((m) => m.id === config.mode)) throw new Error(`Cursor has no mode "${config.mode}" (available: ${modes.map((m) => m.id).join(", ") || "none"})`);
      await this.acp.request("session/set_mode", { sessionId: this.sessionId, modeId: config.mode }, START_TIMEOUT_MS);
    }
    this.mode = config.mode ?? currentMode;
    await this.applyModel(result ?? {});
    this.liveKey = sessionKey(this.sessionId, cwd, config.env);
    liveSessions.set(this.liveKey, this);
    dropHistory(this.sessionId);
    emit({ type: "sessionId", id: this.sessionId });
  }

  // Model, then its effort (the options depend on the model). Cursor keeps the
  // chosen model as its default for later sessions too, as its own /model does.
  private async applyModel(result: Rec) {
    const { config } = this.opts;
    const set = async (configId: string, value: string) => {
      const r = await this.acp.request<Rec>("session/set_config_option", { sessionId: this.sessionId, configId, value }, START_TIMEOUT_MS);
      if (Array.isArray(r?.configOptions)) options = r.configOptions as ConfigOption[];
    };
    let options = Array.isArray(result.configOptions) ? (result.configOptions as ConfigOption[]) : [];
    const current = options.find((o) => o.id === "model")?.currentValue ?? str(rec(result.models).currentModelId);
    const model = config.model ? modelName(config.model) : current;
    if (model && model !== current) await set("model", model);
    this.reportModel(model);
    // Only an explicit effort is applied; without one the model's default
    // stays inherited (nothing is reported back as the agent's effort).
    if (!config.effort) return;
    const effort = effortOption(options);
    if (!effort?.options?.some((o) => o.value === config.effort))
      throw new Error(`Cursor's ${model ?? "model"} has no effort "${config.effort}" (available: ${effort?.options?.map((o) => o.value).join(", ") || "none"})`);
    if (config.effort !== effort.currentValue) await set(effort.id, config.effort);
  }

  private reportModel(model: string | undefined) {
    if (model && model !== this.model) {
      this.model = model;
      this.opts.emit({ type: "model", model });
    }
  }

  // The transcript as Cursor replayed it on load plus what this session saw.
  transcriptItems(): Item[] {
    return this.transcript.values();
  }

  private notification(method: string, params: Rec) {
    if (method !== "session/update") return;
    const update = rec(params.update);
    const kind = String(update.sessionUpdate);
    if (kind === "available_commands_update") {
      commandsByCwd.set(this.opts.cwd, parseCommands(update.availableCommands));
      this.opts.emit({ type: "commandsChanged" });
      return;
    }
    if (kind === "current_mode_update") {
      const mode = str(update.currentModeId) ?? str(update.modeId);
      if (mode && mode !== this.mode) {
        this.mode = mode;
        if (!this.loading) this.opts.emit({ type: "mode", mode });
      }
      return;
    }
    if (kind === "usage_update") {
      const usage: Usage = {};
      if (typeof update.used === "number") usage.contextTokens = update.used;
      if (typeof update.size === "number") usage.contextWindow = update.size;
      const cost = rec(update.cost);
      if (typeof cost.amount === "number" && (cost.currency ?? "USD") === "USD") usage.costUsd = cost.amount;
      if (Object.keys(usage).length) this.opts.emit({ type: "usage", usage });
      return;
    }
    // Live prompts are recorded when sent, with the manager's item ids.
    if (kind === "user_message_chunk" && !this.loading) return;
    const { items, delta } = this.transcript.apply(update);
    if (this.loading) return;
    if (delta) this.opts.emit({ type: "delta", ...delta });
    for (const item of items) {
      if (item.kind === "assistant" || item.kind === "reasoning") continue; // emitted when complete
      if (item.kind === "tool") this.streamToolOutput(item);
      this.opts.emit({ type: "item", item });
    }
    if (kind === "tool_call" || kind === "tool_call_update" || kind === "plan") this.flushMessages();
  }

  // Running tools show their output as it grows; the final item replaces it.
  private streamToolOutput(item: Tool) {
    if (item.status !== "running" || !item.output) return;
    const prev = this.toolText.get(item.id) ?? "";
    const delta = outputDelta(prev, item.output);
    this.toolText.set(item.id, item.output);
    if (delta) this.opts.emit({ type: "toolOutput", itemId: item.id, text: delta });
  }

  // Assistant and reasoning text is streamed as deltas; the full item follows
  // once the message ends (a tool call, a plan or the end of the turn).
  private flushMessages() {
    for (const item of this.transcript.values()) {
      if (item.kind !== "assistant" && item.kind !== "reasoning") continue;
      if (this.emitted.get(item.id) === item.text) continue;
      this.emitted.set(item.id, item.text);
      this.opts.emit({ type: "item", item });
    }
  }

  private async request(method: string, params: Rec): Promise<unknown> {
    if (method === "session/request_permission") return this.permission(params);
    if (method === "cursor/ask_question") return this.question(params);
    if (method === "cursor/create_plan") return this.planApproval(params);
    throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }

  private async permission(params: Rec): Promise<unknown> {
    const call = rec(params.toolCall);
    const options = Array.isArray(params.options) ? (params.options as Rec[]) : [];
    const id = String(call.toolCallId ?? `permission-${++this.seq}`);
    const prev = this.transcript.items.get(id);
    const name = str(call.title) ?? (prev?.kind === "tool" ? prev.name : undefined) ?? TOOL_KINDS[String(call.kind)] ?? "tool";
    try {
      const signal = this.turnAbort.signal;
      if (signal.aborted) throw new Error("aborted");
      const answer = await this.opts.askPermission({
        id,
        toolName: name,
        input: toolInput(call, prev?.kind === "tool" ? prev.input : undefined),
        title: name,
        canAlwaysAllow: options.some((o) => o.kind === "allow_always"),
      }, signal);
      const optionId = permissionOption(options, answer.decision);
      return optionId === undefined ? { outcome: { outcome: "cancelled" } } : { outcome: { outcome: "selected", optionId } };
    } catch {
      return { outcome: { outcome: "cancelled" } };
    }
  }

  private async question(params: Rec): Promise<unknown> {
    const req = askQuestionRequest(String(params.toolCallId ?? `question-${++this.seq}`), params);
    if (!req) return askQuestionResponse(params, null);
    try {
      return askQuestionResponse(params, await this.opts.askQuestion(req, this.turnAbort.signal));
    } catch {
      return { outcome: { outcome: "cancelled" } };
    }
  }

  // A plan Cursor wants approved (plan mode), as a permission card.
  private async planApproval(params: Rec): Promise<unknown> {
    const id = String(params.toolCallId ?? `plan-${++this.seq}`);
    try {
      const answer = await this.opts.askPermission({
        id, toolName: "Plan", title: str(params.name) ?? "Approve the plan", canAlwaysAllow: false,
        input: { ...(str(params.overview) ? { description: params.overview } : {}), plan: params.plan },
      }, this.turnAbort.signal);
      return answer.decision === "deny" ? { outcome: { outcome: "rejected", reason: "The user rejected the plan" } } : { outcome: { outcome: "accepted" } };
    } catch {
      return { outcome: { outcome: "cancelled" } };
    }
  }

  private notice(level: Notice["level"], text: string) {
    const item: Notice = { kind: "notice", id: `notice:${Date.now()}:${++this.seq}`, text, level };
    this.transcript.add(item);
    this.opts.emit({ type: "item", item });
  }

  // Messages that never reached Cursor go back to the manager, which keeps them.
  private dropQueued(error: string) {
    for (const m of this.queued.splice(0)) this.opts.emit({ type: "sendFailed", itemId: m.itemId, error });
  }

  private endTurn(outcome: "completed" | "interrupted" | "failed", error?: string, turnId = this.casmTurnId) {
    if (!this.running || turnId !== this.casmTurnId) return;
    this.flushMessages();
    this.transcript.break();
    this.running = false;
    this.interrupted = false;
    this.dropQueued("the turn ended before the message was sent");
    this.turnAbort.abort();
    if (this.sessionId) dropHistory(this.sessionId);
    this.opts.emit({ type: "turnEnded", outcome, ...(outcome === "failed" && error ? { error } : {}), ...(turnId ? { turnId } : {}) });
  }

  send(text: string, itemId: string, images?: ImageData[], turnId?: string) {
    if (this.running) {
      if (this.shellProc) this.opts.emit({ type: "sendFailed", itemId, error: "a shell command is running" });
      else this.queued.push({ text, itemId, images });
      return;
    }
    this.casmTurnId = turnId;
    this.running = true;
    this.interrupted = false;
    this.turnAbort = new AbortController();
    void this.prompt({ text, itemId, images }, turnId);
  }

  private async prompt(msg: Message, turnId?: string) {
    try {
      await this.ready;
      // Stopped while the session was opening: nothing was sent.
      if (this.interrupted) return this.endTurn("interrupted", undefined, turnId);
      const context = this.context.splice(0).join("\n\n");
      const blocks: Rec[] = [{ type: "text", text: withContext(context, msg.text) }];
      for (const i of msg.images ?? []) if (i.data) blocks.push({ type: "image", mimeType: i.mediaType, data: i.data });
      const nativeId = this.transcript.addPrompt({ kind: "user", id: msg.itemId, text: msg.text, ...(msg.images?.length ? { images: msg.images } : {}) });
      this.opts.emit({ type: "userMessageId", itemId: msg.itemId, nativeId });
      const result = await this.acp.request<Rec>("session/prompt", { sessionId: this.sessionId, prompt: blocks });
      if (turnId !== this.casmTurnId || !this.running) return;
      this.flushMessages();
      this.transcript.break();
      const stop = String(result?.stopReason ?? "end_turn");
      if (stop === "cancelled" || this.interrupted) return this.endTurn("interrupted", undefined, turnId);
      if (stop === "max_tokens") this.notice("warning", "The response hit the output token limit and was cut off.");
      else if (stop === "refusal") this.notice("warning", "Cursor refused to continue this request.");
      else if (stop === "max_turn_requests") this.notice("warning", "Cursor stopped after the maximum number of model requests for one turn.");
      const next = this.queued.shift();
      if (next) return void this.prompt(next, turnId);
      this.endTurn("completed", undefined, turnId);
    } catch (e) {
      // A dead process reports through `closed`.
      if (turnId !== this.casmTurnId || !this.acp.alive) return;
      if (this.interrupted) return this.endTurn("interrupted", undefined, turnId);
      const message = (e as Error).message;
      this.notice("error", message);
      this.endTurn("failed", message, turnId);
    }
  }

  // ACP has no user shell commands: run it here, in the agent's folder, and
  // hand the output to the model with the next prompt. Cursor's history never
  // has it, so the item is kept as a history supplement.
  shell(command: string, itemId: string, turnId?: string) {
    this.casmTurnId = turnId;
    this.running = true;
    this.interrupted = false;
    this.turnAbort = new AbortController();
    // The session must be open first: the manager keeps the item under its id.
    this.ready.then(() => {
      if (turnId !== this.casmTurnId) return;
      if (this.interrupted) return this.endTurn("interrupted", undefined, turnId);
      this.runShell(command, itemId, turnId);
    }, () => {});
  }

  private runShell(command: string, itemId: string, turnId?: string) {
    const item: Tool = { kind: "tool", id: itemId, name: "shell", origin: "user", input: { command }, status: "running" };
    this.transcript.add(item);
    this.opts.emit({ type: "item", item });
    const [bin, args] = shellCommand(command);
    const proc = spawn(bin, args, { cwd: this.opts.cwd, env: providerEnv(this.opts.config.env), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.shellProc = proc;
    let output = "";
    const append = (c: Buffer) => {
      const text = c.toString("utf8");
      output += text;
      this.opts.emit({ type: "toolOutput", itemId, text });
    };
    proc.stdout!.on("data", append);
    proc.stderr!.on("data", append);
    const done = (code: number | null, error?: string) => {
      if (this.shellProc !== proc) return;
      this.shellProc = null;
      const out = truncate(error ?? output);
      const finished: Tool = { ...item, status: code === 0 && !this.interrupted ? "done" : "error", output: out };
      this.transcript.add(finished);
      this.opts.emit({ type: "item", item: finished, history: {} });
      this.context.push(`The user ran a shell command in the working directory.\n$ ${command}\n${out}${code === null ? "" : `\n(exit code ${code})`}`);
      this.endTurn(this.interrupted ? "interrupted" : "completed", undefined, turnId);
    };
    proc.on("error", (e) => done(null, e.message));
    proc.on("close", (code) => done(code));
  }

  async interrupt() {
    if (!this.running) return;
    this.interrupted = true;
    this.dropQueued("interrupted before the message was sent");
    this.turnAbort.abort();
    if (this.shellProc) {
      stopProcess(this.shellProc);
      return;
    }
    if (this.sessionId) this.acp.notify("session/cancel", { sessionId: this.sessionId });
  }

  async close() {
    if (this.liveKey && liveSessions.get(this.liveKey) === this) liveSessions.delete(this.liveKey);
    if (this.shellProc) stopProcess(this.shellProc);
    await this.acp.close();
  }
}

export function cursorProvider(): Provider {
  return {
    id: "cursor",
    open: (opts) => new CursorSession(opts),
    async history(sessionId, cwd, context) {
      const live = liveSessions.get(sessionKey(sessionId, cwd, context?.env));
      if (live) return live.transcriptItems();
      const key = sessionKey(sessionId, cwd, context?.env);
      const now = Date.now();
      for (const [k, v] of historyCache) if (now - v.at > HISTORY_TTL_MS) historyCache.delete(k);
      let entry = historyCache.get(key);
      if (!entry) {
        const mine = { sessionId, at: now, items: loadHistory(sessionId, cwd, context) };
        mine.items.catch(() => historyCache.get(key) === mine && historyCache.delete(key));
        historyCache.set(key, (entry = mine));
      }
      return entry.items;
    },
    catalog: fetchCatalog,
    // Cursor's ACP keeps no usage readable after the fact; live sessions
    // report it as it changes.
    async usage() {
      return null;
    },
    // What Cursor announced in the folder's most recent session.
    async commands(cwd) {
      return commandsByCwd.get(cwd) ?? [];
    },
  };
}
