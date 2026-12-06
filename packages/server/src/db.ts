// The only persistent state: projects, agents (config + native session id),
// client tokens, peers and message sender metadata. Transcripts live in each provider's own store;
// history_supplements retains only events the provider does not persist (approval reviews).
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ProviderContext } from "./providers/types.ts";
import type { HistorySupplement } from "./history-supplements.ts";
import type { Agent, AgentConfig, AgentParent, MessageSender, ImageData, Project, ProviderId, ProviderLimits, Schedule } from "@casm/protocol";

export type StoredAgent = Omit<Agent, "status" | "deferred" | "pending"> & { titlePending: boolean };

export type PendingReason = "queued" | "limit" | "failed";

// A message waiting for its agent: behind a running turn ("queued"), until a
// usage limit resets ("limit"), or kept after its turn failed early ("failed").
export type Pending = {
  id: string;
  agentId: string;
  seq: number;
  text: string;
  images?: ImageData[];
  sender?: MessageSender;
  reason: PendingReason;
  notBefore: string | null;
  note: string | null;
  attempts: number;
  createdAt: string;
};

// The project is derived from the target, not stored.
export type StoredSchedule = Omit<Schedule, "projectId">;

function toSchedule(r: Row): StoredSchedule {
  return {
    id: r.id as string,
    name: r.name as string,
    enabled: r.enabled === 1,
    cadence: JSON.parse(r.cadence as string),
    target: JSON.parse(r.target as string),
    prompt: r.prompt as string,
    nextRunAt: (r.next_run_at as string | null) ?? null,
    lastRun: r.last_run ? JSON.parse(r.last_run as string) : null,
    createdAt: r.created_at as string,
  };
}

function toPending(r: Row): Pending {
  return {
    id: r.id as string,
    agentId: r.agent_id as string,
    seq: r.seq as number,
    text: r.text as string,
    images: r.images ? JSON.parse(r.images as string) : undefined,
    sender: r.sender ? JSON.parse(r.sender as string) : undefined,
    reason: r.reason as PendingReason,
    notBefore: (r.not_before as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    attempts: r.attempts as number,
    createdAt: r.created_at as string,
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS provider_availability (
  provider TEXT PRIMARY KEY,
  limits TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  group_name TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  sort REAL NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  title_pending INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL,
  cwd TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  native_session_id TEXT,
  effective_model TEXT,
  parent TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  cadence TEXT NOT NULL,
  target TEXT NOT NULL,
  prompt TEXT NOT NULL,
  next_run_at TEXT,
  last_run TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  seq REAL NOT NULL,
  text TEXT NOT NULL,
  images TEXT,
  reason TEXT NOT NULL,
  not_before TEXT,
  note TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS message_senders (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  PRIMARY KEY (agent_id, item_id)
);
CREATE TABLE IF NOT EXISTS history_supplements (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  native_session_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item TEXT NOT NULL,
  before_item_id TEXT,
  PRIMARY KEY (agent_id, native_session_id, item_id)
);
-- Native sessions an agent left behind on /restart, oldest first (rowid order).
CREATE TABLE IF NOT EXISTS past_sessions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  native_session_id TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  reader_context TEXT,
  PRIMARY KEY (agent_id, native_session_id)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  name TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_devices (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT NOT NULL,
  origin TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS peers (
  name TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  token TEXT NOT NULL,
  server_id TEXT,
  created_at TEXT NOT NULL
);
`;

// A browser's Web Push subscription (see push.ts).
export type StoredPushDevice = {
  id: string; endpoint: string; p256dh: string; auth: string; label: string; origin: string | null;
  createdAt: string; lastUsedAt: string | null;
};

function toPushDevice(r: Row): StoredPushDevice {
  return {
    id: r.id as string, endpoint: r.endpoint as string, p256dh: r.p256dh as string, auth: r.auth as string,
    label: r.label as string, origin: (r.origin as string | null) ?? null,
    createdAt: r.created_at as string, lastUsedAt: (r.last_used_at as string | null) ?? null,
  };
}

// Another casm server. The token is ours to use on it (outbound), so it is
// stored in clear, unlike client tokens.
export type StoredPeer = { name: string; url: string; token: string; serverId: string | null; createdAt: string };

type Row = Record<string, unknown>;

const now = () => new Date().toISOString();
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function toProject(r: Row): Project {
  return {
    id: r.id as string,
    name: r.name as string,
    path: r.path as string,
    group: (r.group_name as string | null) ?? null,
    tags: JSON.parse(r.tags as string),
    sort: r.sort as number,
    archivedAt: (r.archived_at as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}

function toAgent(r: Row): StoredAgent {
  return {
    id: r.id as string,
    projectId: r.project_id as string,
    name: r.name as string,
    titlePending: r.title_pending === 1,
    provider: r.provider as ProviderId,
    cwd: r.cwd as string,
    config: JSON.parse(r.config as string),
    nativeSessionId: (r.native_session_id as string | null) ?? null,
    effectiveModel: (r.effective_model as string | null) ?? null,
    parent: r.parent ? JSON.parse(r.parent as string) : null,
    tags: JSON.parse(r.tags as string),
    archivedAt: (r.archived_at as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    // A fresh database gets the current schema; an existing one gets the
    // columns added since (databases older than 800edae are not supported).
    this.db.exec(SCHEMA);
    this.addColumn("past_sessions", "reader_context", "TEXT");
    this.addColumn("agents", "effective_model", "TEXT");
    this.addColumn("agents", "title_pending", "INTEGER NOT NULL DEFAULT 0");
    this.addColumn("pending", "sender", "TEXT");
    this.addColumn("tokens", "last_used_at", "TEXT");
    // casm's own MCP tools (config.casmTools) are gone; agents use the casm CLI.
    this.db.exec(`UPDATE agents SET config = json_remove(config, '$.casmTools') WHERE json_type(config, '$.casmTools') IS NOT NULL;
      UPDATE schedules SET target = json_remove(target, '$.config.casmTools') WHERE json_type(target, '$.config.casmTools') IS NOT NULL`);
  }

  // Columns added after release; CREATE TABLE IF NOT EXISTS leaves older tables as they were.
  private addColumn(table: string, column: string, type: string) {
    const cols = (this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((c) => c.name);
    if (!cols.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  close() {
    this.db.close();
  }

  // --- projects

  listProjects(includeArchived = false): Project[] {
    const sql = includeArchived
      ? "SELECT * FROM projects ORDER BY sort, name"
      : "SELECT * FROM projects WHERE archived_at IS NULL ORDER BY sort, name";
    return (this.db.prepare(sql).all() as Row[]).map(toProject);
  }

  getProject(id: string): Project | undefined {
    const r = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined;
    return r && toProject(r);
  }

  createProject(p: { name: string; path: string; group?: string | null; tags?: string[] }): Project {
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO projects (id, name, path, group_name, tags, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, p.name, p.path, p.group || null, JSON.stringify(p.tags ?? []), now());
    return this.getProject(id)!;
  }

  updateProject(
    id: string,
    patch: { name?: string; path?: string; group?: string | null; tags?: string[]; sort?: number; archived?: boolean },
  ): Project | undefined {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (patch.name !== undefined) (sets.push("name = ?"), vals.push(patch.name));
    if (patch.path !== undefined) (sets.push("path = ?"), vals.push(patch.path));
    if (patch.group !== undefined) (sets.push("group_name = ?"), vals.push(patch.group || null));
    if (patch.tags !== undefined) (sets.push("tags = ?"), vals.push(JSON.stringify(patch.tags)));
    if (patch.sort !== undefined) (sets.push("sort = ?"), vals.push(patch.sort));
    if (patch.archived !== undefined) (sets.push("archived_at = ?"), vals.push(patch.archived ? now() : null));
    if (sets.length) this.db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    return this.getProject(id);
  }

  deleteProject(id: string): boolean {
    return this.db.prepare("DELETE FROM projects WHERE id = ?").run(id).changes > 0;
  }

  // --- agents

  listAgents(opts: { projectId?: string; includeArchived?: boolean } = {}): StoredAgent[] {
    const where: string[] = [];
    const vals: string[] = [];
    if (opts.projectId) (where.push("project_id = ?"), vals.push(opts.projectId));
    if (!opts.includeArchived) where.push("archived_at IS NULL");
    const sql = `SELECT * FROM agents ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC`;
    return (this.db.prepare(sql).all(...vals) as Row[]).map(toAgent);
  }

  getAgent(id: string): StoredAgent | undefined {
    const r = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as Row | undefined;
    return r && toAgent(r);
  }

  createAgent(a: {
    projectId: string;
    name: string;
    titlePending?: boolean;
    provider: ProviderId;
    cwd: string;
    config: AgentConfig;
    parent?: AgentParent | null;
    tags?: string[];
  }): StoredAgent {
    const id = randomUUID();
    const t = now();
    this.db
      .prepare(
        `INSERT INTO agents (id, project_id, name, title_pending, provider, cwd, config, parent, tags, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        a.projectId,
        a.name,
        a.titlePending ? 1 : 0,
        a.provider,
        a.cwd,
        JSON.stringify(a.config),
        a.parent ? JSON.stringify(a.parent) : null,
        JSON.stringify(a.tags ?? []),
        t,
        t,
      );
    return this.getAgent(id)!;
  }

  updateAgent(
    id: string,
    patch: {
      name?: string;
      projectId?: string;
      config?: AgentConfig;
      tags?: string[];
      archived?: boolean;
      nativeSessionId?: string | null;
      effectiveModel?: string | null;
    },
  ): StoredAgent | undefined {
    const sets: string[] = ["updated_at = ?"];
    const vals: (string | null)[] = [now()];
    if (patch.name !== undefined) (sets.push("name = ?", "title_pending = 0"), vals.push(patch.name));
    if (patch.projectId !== undefined) (sets.push("project_id = ?"), vals.push(patch.projectId));
    if (patch.config !== undefined) (sets.push("config = ?"), vals.push(JSON.stringify(patch.config)));
    if (patch.tags !== undefined) (sets.push("tags = ?"), vals.push(JSON.stringify(patch.tags)));
    if (patch.archived !== undefined) (sets.push("archived_at = ?"), vals.push(patch.archived ? now() : null));
    if (patch.nativeSessionId !== undefined) (sets.push("native_session_id = ?"), vals.push(patch.nativeSessionId));
    if (patch.effectiveModel !== undefined) (sets.push("effective_model = ?"), vals.push(patch.effectiveModel));
    this.db.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    return this.getAgent(id);
  }

  finishAutoTitle(id: string, title?: string): boolean {
    return this.db.prepare(`UPDATE agents SET name = COALESCE(?, name), title_pending = 0
      WHERE id = ? AND title_pending = 1 AND archived_at IS NULL`).run(title ?? null, id).changes > 0;
  }

  deleteAgent(id: string): boolean {
    return this.db.prepare("DELETE FROM agents WHERE id = ?").run(id).changes > 0;
  }

  // --- schedules

  listSchedules(): StoredSchedule[] {
    return (this.db.prepare("SELECT * FROM schedules ORDER BY created_at").all() as Row[]).map(toSchedule);
  }

  getSchedule(id: string): StoredSchedule | undefined {
    const r = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as Row | undefined;
    return r && toSchedule(r);
  }

  saveSchedule(x: StoredSchedule) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO schedules (id, name, enabled, cadence, target, prompt, next_run_at, last_run, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        x.id,
        x.name,
        x.enabled ? 1 : 0,
        JSON.stringify(x.cadence),
        JSON.stringify(x.target),
        x.prompt,
        x.nextRunAt,
        x.lastRun ? JSON.stringify(x.lastRun) : null,
        x.createdAt,
      );
  }

  deleteSchedule(id: string): boolean {
    return this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id).changes > 0;
  }

  // --- pending messages, in send order (seq) per agent

  listPending(agentId?: string): Pending[] {
    const rows = agentId
      ? this.db.prepare("SELECT * FROM pending WHERE agent_id = ? ORDER BY seq").all(agentId)
      : this.db.prepare("SELECT * FROM pending ORDER BY agent_id, seq").all();
    return (rows as Row[]).map(toPending);
  }

  // Keeps `id` when given (a message put back keeps its identity), else makes one.
  addPending(p: Omit<Pending, "id" | "seq" | "createdAt" | "attempts"> & { id?: string; attempts?: number; front?: boolean }): Pending {
    const id = p.id ?? randomUUID();
    const edge = this.db
      .prepare(`SELECT ${p.front ? "MIN(seq) - 1" : "MAX(seq) + 1"} AS s FROM pending WHERE agent_id = ?`)
      .get(p.agentId) as Row;
    this.db
      .prepare(
        "INSERT INTO pending (id, agent_id, seq, text, images, sender, reason, not_before, note, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        p.agentId,
        (edge.s as number | null) ?? 0,
        p.text,
        p.images?.length ? JSON.stringify(p.images) : null,
        p.sender ? JSON.stringify(p.sender) : null,
        p.reason,
        p.notBefore,
        p.note,
        p.attempts ?? 0,
        now(),
      );
    return toPending(this.db.prepare("SELECT * FROM pending WHERE id = ?").get(id) as Row);
  }

  saveMessageSender(agentId: string, itemId: string, sender: MessageSender) {
    this.db.prepare("INSERT OR REPLACE INTO message_senders (agent_id, item_id, sender) VALUES (?, ?, ?)").run(agentId, itemId, JSON.stringify(sender));
  }

  messageSender(agentId: string, itemId: string): MessageSender | undefined {
    const row = this.db.prepare("SELECT sender FROM message_senders WHERE agent_id = ? AND item_id = ?").get(agentId, itemId) as Row | undefined;
    return row ? JSON.parse(row.sender as string) : undefined;
  }

  addPastSession(agentId: string, nativeSessionId: string, context?: ProviderContext) {
    this.db.prepare("INSERT OR IGNORE INTO past_sessions (agent_id, native_session_id, ended_at, reader_context) VALUES (?, ?, ?, ?)").run(agentId, nativeSessionId, now(), context ? JSON.stringify(context) : null);
  }

  saveHistorySupplement(agentId: string, nativeSessionId: string, entry: HistorySupplement) {
    this.db.prepare(`INSERT INTO history_supplements (agent_id, native_session_id, item_id, item, before_item_id) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (agent_id, native_session_id, item_id) DO UPDATE SET item = excluded.item, before_item_id = excluded.before_item_id`)
      .run(agentId, nativeSessionId, entry.item.id, JSON.stringify(entry.item), entry.beforeItemId ?? null);
  }

  historySupplements(agentId: string, nativeSessionId: string): HistorySupplement[] {
    return (this.db.prepare("SELECT item, before_item_id FROM history_supplements WHERE agent_id = ? AND native_session_id = ? ORDER BY rowid").all(agentId, nativeSessionId) as Row[])
      .map(r => ({ item: JSON.parse(r.item as string), ...(r.before_item_id ? { beforeItemId: r.before_item_id as string } : {}) }));
  }

  pastSessions(agentId: string): { nativeSessionId: string; endedAt: string; context?: ProviderContext }[] {
    return (this.db.prepare("SELECT native_session_id, ended_at, reader_context FROM past_sessions WHERE agent_id = ? ORDER BY rowid").all(agentId) as Row[])
      .map((r) => ({ nativeSessionId: r.native_session_id as string, endedAt: r.ended_at as string, ...(r.reader_context ? { context: JSON.parse(r.reader_context as string) } : {}) }));
  }

  // An authoritative healthy account refresh makes limit-deferred work due.
  releaseLimited(agentId: string): number {
    return Number(this.db.prepare("UPDATE pending SET reason = 'queued', not_before = NULL WHERE agent_id = ? AND reason = 'limit'").run(agentId).changes);
  }

  getPending(id: string): Pending | undefined {
    const row = this.db.prepare("SELECT * FROM pending WHERE id = ?").get(id) as Row | undefined;
    return row ? toPending(row) : undefined;
  }

  // Puts a message at a queue position (seq) it had before.
  movePending(id: string, seq: number) {
    this.db.prepare("UPDATE pending SET seq = ? WHERE id = ?").run(seq, id);
  }

  // Clears what held a message back (a failure, a limit): it goes in its turn.
  requeuePending(id: string): boolean {
    return this.db.prepare("UPDATE pending SET reason = 'queued', not_before = NULL, note = NULL WHERE id = ?").run(id).changes > 0;
  }

  editPending(id: string, text: string): boolean {
    return this.db.prepare("UPDATE pending SET text = ? WHERE id = ?").run(text, id).changes > 0;
  }

  removePending(id: string): boolean {
    return this.db.prepare("DELETE FROM pending WHERE id = ?").run(id).changes > 0;
  }

  // Removes an agent's pending messages, optionally only some reasons; returns how many.
  clearPending(agentId: string, reasons?: PendingReason[]): number {
    if (!reasons) return Number(this.db.prepare("DELETE FROM pending WHERE agent_id = ?").run(agentId).changes);
    const marks = reasons.map(() => "?").join(", ");
    return Number(this.db.prepare(`DELETE FROM pending WHERE agent_id = ? AND reason IN (${marks})`).run(agentId, ...reasons).changes);
  }

  // A stable id for this server, created on first use.
  // Persist the full window snapshot: expiry and recovery use the same policy
  // before and after restart, including synthetic limits without account data.
  providerAvailability(): ProviderLimits[] {
    return this.db.prepare("SELECT limits FROM provider_availability").all().map((r) => JSON.parse(r.limits as string));
  }

  saveProviderAvailability(limits: ProviderLimits) {
    this.db.prepare("INSERT OR REPLACE INTO provider_availability (provider, limits) VALUES (?, ?)").run(limits.provider, JSON.stringify(limits));
  }

  serverId(): string {
    const r = this.db.prepare("SELECT value FROM meta WHERE key = 'server_id'").get() as Row | undefined;
    if (r) return r.value as string;
    const id = randomUUID();
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('server_id', ?)").run(id);
    return id;
  }

  // --- tokens

  createToken(name: string): string {
    const token = "casm_" + randomBytes(24).toString("base64url");
    this.db.prepare("INSERT INTO tokens (name, hash, created_at) VALUES (?, ?, ?)").run(name, hashToken(token), now());
    return token;
  }

  listTokens(): { name: string; createdAt: string; lastUsedAt: string | null }[] {
    return (this.db.prepare("SELECT name, created_at, last_used_at FROM tokens ORDER BY name").all() as Row[]).map((r) => ({
      name: r.name as string,
      createdAt: r.created_at as string,
      lastUsedAt: (r.last_used_at as string | null) ?? null,
    }));
  }

  revokeToken(name: string): boolean {
    return this.db.prepare("DELETE FROM tokens WHERE name = ?").run(name).changes > 0;
  }

  // Returns the token's name when valid.
  // Records when it was last used (at most once a minute, so frequent connects don't write each time).
  checkToken(token: string): string | undefined {
    const r = this.db.prepare("SELECT name, last_used_at FROM tokens WHERE hash = ?").get(hashToken(token)) as Row | undefined;
    if (!r) return undefined;
    const last = r.last_used_at ? Date.parse(r.last_used_at as string) : 0;
    if (Date.now() - last > 60_000) this.db.prepare("UPDATE tokens SET last_used_at = ? WHERE name = ?").run(now(), r.name as string);
    return r.name as string;
  }

  // Still valid (not revoked), without recording a use.
  hasToken(token: string): boolean {
    return this.db.prepare("SELECT 1 FROM tokens WHERE hash = ?").get(hashToken(token)) !== undefined;
  }

  // --- peers

  setPeer(p: { name: string; url: string; token: string; serverId: string | null }) {
    this.db
      .prepare(
        `INSERT INTO peers (name, url, token, server_id, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET url = excluded.url, token = excluded.token, server_id = excluded.server_id`,
      )
      .run(p.name, p.url, p.token, p.serverId, now());
  }

  listPeers(): StoredPeer[] {
    return (this.db.prepare("SELECT * FROM peers ORDER BY name").all() as Row[]).map((r) => ({
      name: r.name as string,
      url: r.url as string,
      token: r.token as string,
      serverId: (r.server_id as string | null) ?? null,
      createdAt: r.created_at as string,
    }));
  }

  removePeer(name: string): boolean {
    return this.db.prepare("DELETE FROM peers WHERE name = ?").run(name).changes > 0;
  }

  // --- push devices

  listPushDevices(): StoredPushDevice[] {
    return (this.db.prepare("SELECT * FROM push_devices ORDER BY created_at").all() as Row[]).map(toPushDevice);
  }

  // Upserts by endpoint: a renewed subscription keeps its id and created date.
  savePushDevice(d: Omit<StoredPushDevice, "id" | "createdAt" | "lastUsedAt">): StoredPushDevice {
    this.db
      .prepare(
        `INSERT INTO push_devices (id, endpoint, p256dh, auth, label, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, origin = excluded.origin`,
      )
      .run(randomUUID(), d.endpoint, d.p256dh, d.auth, d.label, d.origin, now());
    return toPushDevice(this.db.prepare("SELECT * FROM push_devices WHERE endpoint = ?").get(d.endpoint) as Row);
  }

  touchPushDevice(id: string) {
    this.db.prepare("UPDATE push_devices SET last_used_at = ? WHERE id = ?").run(now(), id);
  }

  removePushDevice(id: string): boolean {
    return this.db.prepare("DELETE FROM push_devices WHERE id = ?").run(id).changes > 0;
  }
}
