import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Item } from "@casm/protocol";
import {
  acpMcpServers,
  askQuestionRequest,
  askQuestionResponse,
  cursorProvider,
  stripContext,
  withContext,
  effortOption,
  modelName,
  parseCommands,
  parseModels,
  permissionOption,
  sessionModes,
  sessionKey,
  toolOutput,
  Transcript,
} from "../src/providers/cursor.ts";
import type { ProviderEvent, ProviderSession } from "../src/providers/types.ts";

test("message chunks accumulate into one item per message; tool calls upsert by id", () => {
  const t = new Transcript("m");
  t.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } });
  const thought = t.apply({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "think" } });
  assert.deepEqual(thought.delta, { kind: "reasoning", text: "think" });
  t.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } });
  t.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } });
  t.apply({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read file", kind: "read", status: "pending", locations: [{ path: "/a.txt" }] });
  t.apply({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "body" } }] });
  t.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
  t.apply({ sessionUpdate: "plan", entries: [{ content: "step", status: "in_progress", priority: "high" }, { content: "", status: "pending" }] });
  const items = t.values();
  assert.deepEqual(items.map((i) => i.kind), ["user", "reasoning", "assistant", "tool", "assistant", "plan"]);
  assert.equal((items[2] as Extract<Item, { kind: "assistant" }>).text, "Hello");
  assert.deepEqual(items[3], { kind: "tool", id: "t1", name: "Read file", input: { path: "/a.txt" }, status: "done", output: "body" });
  assert.deepEqual(items[5], { kind: "plan", id: "plan", entries: [{ text: "step", status: "in_progress" }] });
});

test("tool output: diffs, raw shell output and failures", () => {
  assert.equal(toolOutput({ content: [{ type: "diff", path: "/f", oldText: "a", newText: "b" }] }), "--- /f\n+++ /f\n-a\n+b");
  assert.equal(toolOutput({ content: [{ type: "diff", path: "/n", oldText: null, newText: "x" }] }), "--- /dev/null\n+++ /n\n+x");
  assert.equal(toolOutput({ rawOutput: { stdout: "out", stderr: "err", exitCode: 1 } }), "out\nerr");
  assert.equal(toolOutput({}), undefined);
  const t = new Transcript();
  t.apply({ sessionUpdate: "tool_call", toolCallId: "x", kind: "execute", rawInput: { command: "ls" } });
  const [failed] = t.apply({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "failed" }).items;
  assert.deepEqual(failed, { kind: "tool", id: "x", name: "Shell", input: { command: "ls" }, status: "error" });
});

test("catalog: Cursor's models by name with their efforts; session modes; older variant ids", () => {
  // Shapes from cursor-agent 2026.11.22 (cursor/list_available_models).
  const models = parseModels({ models: [
    { value: "default", name: "Auto", configOptions: [] },
    { value: "gemini-4-neon", name: "Gemini 4 Neon", configOptions: [
      { id: "context", category: "model_config", currentValue: "300k", options: [{ value: "300k" }, { value: "1m" }] },
      { id: "reasoning_effort", name: "Effort", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
    ] },
    { value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
    { name: "no value" },
  ] });
  assert.deepEqual(models, [
    { id: "default", name: "Auto", description: "Cursor picks the model" },
    { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
  ]);
  assert.deepEqual(parseModels({}), []);
  assert.equal(effortOption([{ id: "effort", category: "thought_level" }])?.id, "effort");
  assert.equal(effortOption(undefined), undefined);
  assert.deepEqual(sessionModes({ modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent", description: "Full access" }, { id: "plan", name: "Plan" }] } }),
    [{ id: "agent", name: "Agent", description: "Full access" }, { id: "plan", name: "Plan" }]);
  assert.deepEqual(sessionModes({}), []);
  assert.equal(modelName("gemini-4-neon[context=300k,reasoning_effort=high]"), "gemini-4-neon");
  assert.equal(modelName("default[]"), "default");
  assert.equal(modelName("gpt-5.6-sol"), "gpt-5.6-sol");
  assert.equal(toolOutput({ rawOutput: { exitCode: 0, stdout: "", stderr: "" } }), "");
  assert.equal(toolOutput({ rawOutput: { content: "hello-casm\n" } }), "hello-casm\n");
});

test("permissions map to Cursor's options; MCP servers and commands convert", () => {
  const options = [{ optionId: "a1", kind: "allow_once" }, { optionId: "a2", kind: "allow_always" }, { optionId: "r1", kind: "reject_once" }];
  assert.equal(permissionOption(options, "allow"), "a1");
  assert.equal(permissionOption(options, "allowAlways"), "a2");
  assert.equal(permissionOption(options, "deny"), "r1");
  assert.equal(permissionOption([{ optionId: "a1", kind: "allow_once" }], "allowAlways"), "a1");
  // A one-time allow never grants a lasting permission.
  assert.equal(permissionOption([{ optionId: "a2", kind: "allow_always" }, { optionId: "r1", kind: "reject_once" }], "allow"), undefined);
  assert.equal(permissionOption([], "deny"), undefined);
  assert.deepEqual(acpMcpServers({
    local: { command: "node", args: ["s.js"], env: { A: "1" } },
    remote: { type: "http", url: "https://x/mcp", headers: { Authorization: "t" } },
  }), [
    { name: "local", command: "node", args: ["s.js"], env: [{ name: "A", value: "1" }] },
    { type: "http", name: "remote", url: "https://x/mcp", headers: [{ name: "Authorization", value: "t" }] },
  ]);
  assert.deepEqual(parseCommands([{ name: "/review", description: "Review", input: { hint: "<file>" } }, { name: "" }]), [
    { name: "review", description: "Review", argumentHint: "<file>", kind: "command" },
  ]);
  const ask = { title: "T", questions: [
    { id: "c", prompt: "Pick", options: [{ id: "x", label: "X" }, { id: "y", label: "Y" }], allowMultiple: false },
    { id: "m", prompt: "Several", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], allowMultiple: true },
  ] };
  assert.deepEqual(askQuestionRequest("q", ask), {
    id: "q", title: "T", prompts: [
      { id: "c", text: "Pick", kind: "select", options: [{ label: "X" }, { label: "Y" }] },
      { id: "m", text: "Several", kind: "select", options: [{ label: "A" }, { label: "B" }], multiple: true },
    ],
  });
  assert.deepEqual(askQuestionResponse(ask, { c: "Y", m: ["A", "B"] }), {
    outcome: { outcome: "answered", answers: [{ questionId: "c", selectedOptionIds: ["y"] }, { questionId: "m", selectedOptionIds: ["a", "b"] }] },
  });
  assert.equal((askQuestionResponse(ask, null).outcome as { outcome: string }).outcome, "skipped");
  assert.equal(stripContext(withContext("rules", "hello")), "hello");
  assert.equal(withContext("", "hello"), "hello");
});

// A fake `cursor-agent acp`: answers the session methods, streams a reply with
// a tool call that asks for permission, and replays a chat on session/load.
const FAKE = String.raw`
const write = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const update = (sessionId, u) => write({ method: "session/update", params: { sessionId, update: u } });
let seq = 1000, pendingPrompt = null, permission = null;
const log = (m) => process.env.FAKE_LOG && require("node:fs").appendFileSync(process.env.FAKE_LOG, JSON.stringify(m) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.method === "initialize" && process.env.FAKE_SLOW_INIT) return void setTimeout(() => write({ id: m.id, result: { protocolVersion: 1, authMethods: [] } }), 300);
  if (m.method === "initialize") return write({ id: m.id, result: { protocolVersion: 1, authMethods: [{ id: "cursor_login" }], agentCapabilities: { loadSession: true } } });
  if (m.method === "authenticate") return write({ id: m.id, result: {} });
  const effort = (current) => ({ id: "reasoning_effort", category: "thought_level", currentValue: current, options: [{ value: "low" }, { value: "high" }] });
  const session = { models: { currentModelId: "default", availableModels: [{ modelId: "default" }, { modelId: "gemini" }] }, modes: { currentModeId: "agent", availableModes: [{ id: "agent" }, { id: "plan" }] },
    configOptions: [{ id: "mode", category: "mode", currentValue: "agent" }, { id: "model", category: "model", currentValue: "default" }] };
  if (m.method === "cursor/list_available_models") return write({ id: m.id, result: { models: [{ value: "default", name: "Auto", configOptions: [] }, { value: "gemini", name: "Gemini", configOptions: [effort("high")] }] } });
  if (m.method === "session/new") return write({ id: m.id, result: { sessionId: "chat-1", ...session } });
  if (m.method === "session/load") {
    update(m.params.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
    update(m.params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old answer" } });
    return write({ id: m.id, result: session });
  }
  if (m.method === "session/set_mode") return write({ id: m.id, result: {} });
  if (m.method === "session/set_config_option") {
    if (m.params.configId === "model") return write({ id: m.id, result: { configOptions: [{ id: "model", category: "model", currentValue: m.params.value }, effort("high")] } });
    return write({ id: m.id, result: { configOptions: [{ id: "model", category: "model", currentValue: "gemini" }, effort(m.params.value)] } });
  }
  if (m.method === "session/cancel") {
    if (pendingPrompt) write({ id: pendingPrompt, result: { stopReason: "cancelled" } }), (pendingPrompt = null);
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text.replace(/^<casm-context>[\s\S]*?<\/casm-context>\n\n/, "");
    const sid = m.params.sessionId;
    if (text === "die") process.exit(3);
    if (text === "hang") return void (pendingPrompt = m.id);
    if (text === "tool") {
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Writing" } });
      update(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit a.txt", kind: "edit", status: "pending", rawInput: { path: "a.txt" } });
      permission = { prompt: m.id, sid };
      return write({ id: ++seq, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "t1" }, options: [{ optionId: "ok", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
    }
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo: " + text } });
    return write({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.result && permission) {
    const { prompt, sid } = permission;
    permission = null;
    const allowed = m.result.outcome.optionId === "ok";
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: allowed ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: allowed ? "written" : "denied" } }] });
    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
    return write({ id: prompt, result: { stopReason: "end_turn" } });
  }
});
`;

async function fakeCursor(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "casm-cursor-test-"));
  const bin = join(dir, "fake-cursor.cjs");
  await writeFile(bin, FAKE);
  const log = join(dir, "log.jsonl");
  const saved = { path: process.env.CASM_CURSOR_PATH, args: process.env.CASM_CURSOR_ARGS, log: process.env.FAKE_LOG };
  // node <fake> acp: works the same on every platform.
  process.env.CASM_CURSOR_PATH = process.execPath;
  process.env.CASM_CURSOR_ARGS = bin;
  process.env.FAKE_LOG = log;
  const sessions: ProviderSession[] = [];
  t.after(async () => {
    // Close sessions first: on Windows a running process keeps its folder busy.
    await Promise.all(sessions.map((s) => s.close().catch(() => {})));
    for (const [k, v] of [["CASM_CURSOR_PATH", saved.path], ["CASM_CURSOR_ARGS", saved.args], ["FAKE_LOG", saved.log]] as const)
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await rm(dir, { recursive: true, force: true });
  });
  const track = (s: ProviderSession) => (sessions.push(s), s);
  return { dir, log, track };
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(cond(), "condition not met in time");
};

test("a session: model and mode applied, streamed reply, permission, queued message, interrupt", async (t) => {
  const { dir, log, track } = await fakeCursor(t);
  const { readFile } = await import("node:fs/promises");
  const events: ProviderEvent[] = [];
  const asked: string[] = [];
  const provider = cursorProvider();
  const session = track(provider.open({
    cwd: dir, config: { model: "gemini", mode: "plan", effort: "low" }, resumeId: null, emit: (e) => events.push(e),
    askPermission: async (req) => (asked.push(`${req.toolName}:${JSON.stringify(req.input)}`), { decision: "allow" }),
    askQuestion: async () => null,
  }));
  const ended = () => events.filter((e) => e.type === "turnEnded") as Extract<ProviderEvent, { type: "turnEnded" }>[];

  session.send("tool", "u1", undefined, "turn-1");
  await until(() => ended().length === 1);
  assert.deepEqual(events.find((e) => e.type === "sessionId"), { type: "sessionId", id: "chat-1" });
  assert.deepEqual(events.find((e) => e.type === "model"), { type: "model", model: "gemini" });
  assert.deepEqual(asked, ['Edit a.txt:{"path":"a.txt"}']);
  assert.deepEqual(ended()[0], { type: "turnEnded", outcome: "completed", turnId: "turn-1" });
  const sent = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(sent.some((m) => m.method === "initialize" && m.params.clientCapabilities._meta.parameterizedModelPicker === true));
  assert.ok(sent.some((m) => m.method === "session/set_config_option" && m.params.configId === "model" && m.params.value === "gemini"));
  assert.ok(sent.some((m) => m.method === "session/set_config_option" && m.params.configId === "reasoning_effort" && m.params.value === "low"));
  // An effort is applied, never reported back (Default stays inherited).
  assert.ok(!events.some((e) => e.type === "effort"));
  assert.ok(sent.some((m) => m.method === "session/set_mode" && m.params.modeId === "plan"));
  const items = events.filter((e) => e.type === "item").map((e) => (e as { item: Item }).item);
  assert.deepEqual(items.filter((i) => i.kind === "assistant").map((i) => (i as { text: string }).text), ["Writing", "Done"]);
  assert.equal(items.findLast((i) => i.kind === "tool")?.kind === "tool" && (items.findLast((i) => i.kind === "tool") as { status: string }).status, "done");

  // A message sent during a turn starts the next native turn in the same casm turn.
  session.send("hang", "u2", undefined, "turn-2");
  await new Promise((r) => setTimeout(r, 150));
  session.send("later", "u3", undefined, "turn-2");
  await new Promise((r) => setTimeout(r, 150));
  await session.interrupt();
  await until(() => ended().length === 2);
  assert.deepEqual(ended()[1], { type: "turnEnded", outcome: "interrupted", turnId: "turn-2" });
  // The message that never reached Cursor goes back to the manager.
  assert.deepEqual(events.filter((e) => e.type === "sendFailed").map((e) => (e as { itemId: string }).itemId), ["u3"]);

  session.send("again", "u4", undefined, "turn-3");
  await until(() => ended().length === 3);
  assert.equal(ended()[2].outcome, "completed");

  // The live session serves its transcript.
  const history = await provider.history("chat-1", dir);
  assert.deepEqual(history.filter((i) => i.kind === "assistant").map((i) => (i as { text: string }).text), ["Writing", "Done", "echo: again"]);
  await session.close();
  assert.ok(events.some((e) => e.type === "closed"));
});

test("history replays a closed chat through session/load; resume skips the replay as live output", async (t) => {
  const { dir, track } = await fakeCursor(t);
  const provider = cursorProvider();
  const history = await provider.history("chat-9", dir);
  assert.deepEqual(history.map((i) => [i.kind, (i as { text: string }).text]), [["user", "old question"], ["assistant", "old answer"]]);

  const events: ProviderEvent[] = [];
  const session = track(provider.open({ cwd: dir, config: { systemPrompt: "Rules v2" }, resumeId: "chat-9", emit: (e) => events.push(e), askPermission: async () => ({ decision: "deny" }), askQuestion: async () => null }));
  session.send("new", "u1", undefined, "t1");
  await until(() => events.some((e) => e.type === "turnEnded"));
  assert.ok(!events.some((e) => e.type === "item" && (e.item as { text?: string }).text === "old answer"));
  assert.deepEqual(events.find((e) => e.type === "model"), { type: "model", model: "default" });
  // The prompt's id in a later replay (the second user message), for its sender.
  assert.deepEqual(events.find((e) => e.type === "userMessageId"), { type: "userMessageId", itemId: "u1", nativeId: "user:chat-9:1" });
  assert.equal(history[0].id, "user:chat-9:0");
  const live = await provider.history("chat-9", dir);
  assert.deepEqual(live.map((i) => [i.id, (i as { text: string }).text]).slice(2), [["u1", "new"], [live[3].id, "echo: new"]]);
  assert.deepEqual(live.slice(0, 2).map((i) => (i as { text: string }).text), ["old question", "old answer"]);
  // Another account's agent never reads this live transcript.
  const other = await provider.history("chat-9", dir, { env: { CURSOR_API_KEY: "other" } });
  assert.deepEqual(other.map((i) => (i as { text: string }).text), ["old question", "old answer"]);
  assert.notEqual(sessionKey("c", "/d", { CURSOR_API_KEY: "a" }), sessionKey("c", "/d", { CURSOR_API_KEY: "b" }));
  await session.close();
});

test("a resumed chat gets the current instructions; a shell command waits for the session", async (t) => {
  const { dir, log, track } = await fakeCursor(t);
  const { readFile } = await import("node:fs/promises");
  const events: ProviderEvent[] = [];
  const session = track(cursorProvider().open({ cwd: dir, config: { systemPrompt: "Rules v2" }, resumeId: "chat-9", emit: (e) => events.push(e), askPermission: async () => ({ decision: "deny" }), askQuestion: async () => null }));
  session.shell("echo hi", "s1", "t1");
  await until(() => events.some((e) => e.type === "turnEnded"));
  const order = events.map((e) => e.type);
  assert.ok(order.indexOf("sessionId") < order.indexOf("item"), "the session id comes before the shell item");
  session.send("after", "u1", undefined, "t2");
  await until(() => events.filter((e) => e.type === "turnEnded").length === 2);
  const prompt = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).find((m) => m.method === "session/prompt").params.prompt[0].text as string;
  assert.ok(prompt.startsWith("<casm-context>\nRules v2\n\nThe user ran a shell command"), prompt);
  assert.ok(prompt.endsWith("\n</casm-context>\n\nafter"));
});

test("catalog lists the account's models without a session", async (t) => {
  await fakeCursor(t);
  const catalog = await cursorProvider().catalog();
  assert.deepEqual(catalog.models, [{ id: "default", name: "Auto", description: "Cursor picks the model" }, { id: "gemini", name: "Gemini", efforts: ["low", "high"] }]);
  assert.deepEqual(catalog.modes.map((m) => m.id), ["agent", "plan", "ask"]);
});

test("the agent's instructions reach the first prompt of a new chat, hidden from history", async (t) => {
  const { dir, log, track } = await fakeCursor(t);
  const { readFile } = await import("node:fs/promises");
  const events: ProviderEvent[] = [];
  const session = track(cursorProvider().open({ cwd: dir, config: { systemPrompt: "Use casm." }, resumeId: null, emit: (e) => events.push(e), askPermission: async () => ({ decision: "deny" }), askQuestion: async () => null }));
  session.send("one", "u1", undefined, "t1");
  await until(() => events.some((e) => e.type === "turnEnded"));
  session.send("two", "u2", undefined, "t2");
  await until(() => events.filter((e) => e.type === "turnEnded").length === 2);
  const prompts = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l)).filter((m) => m.method === "session/prompt").map((m) => m.params.prompt[0].text);
  assert.deepEqual(prompts, ["<casm-context>\nUse casm.\n</casm-context>\n\none", "two"]);
  const replay = new Transcript("h");
  replay.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: prompts[0] } });
  assert.equal((replay.values()[0] as { text: string }).text, "one");
});

test("Stop while the session opens sends nothing; a dead process only reports closed", async (t) => {
  const { dir, log, track } = await fakeCursor(t);
  const { readFile } = await import("node:fs/promises");
  process.env.FAKE_SLOW_INIT = "1";
  t.after(() => void delete process.env.FAKE_SLOW_INIT);
  const events: ProviderEvent[] = [];
  const open = () => track(cursorProvider().open({ cwd: dir, config: {}, resumeId: null, emit: (e) => events.push(e), askPermission: async () => ({ decision: "deny" }), askQuestion: async () => null }));
  const slow = open();
  slow.send("hello", "u1", undefined, "t1");
  await slow.interrupt();
  await until(() => events.some((e) => e.type === "turnEnded"));
  assert.deepEqual(events.find((e) => e.type === "turnEnded"), { type: "turnEnded", outcome: "interrupted", turnId: "t1" });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!(await readFile(log, "utf8")).includes("session/prompt"));
  delete process.env.FAKE_SLOW_INIT;

  events.length = 0;
  const dying = open();
  dying.send("die", "u2", undefined, "t2");
  await until(() => events.some((e) => e.type === "closed"));
  assert.ok(!events.some((e) => e.type === "turnEnded"));
});

test("an explicit mode Cursor lacks fails the session instead of running in another mode", async (t) => {
  const { dir, log, track } = await fakeCursor(t);
  const { readFile } = await import("node:fs/promises");
  const events: ProviderEvent[] = [];
  const session = track(cursorProvider().open({ cwd: dir, config: { mode: "ask" }, resumeId: null, emit: (e) => events.push(e), askPermission: async () => ({ decision: "deny" }), askQuestion: async () => null }));
  session.send("hello", "u1", undefined, "t1");
  await until(() => events.some((e) => e.type === "closed"));
  assert.match(String((events.find((e) => e.type === "closed") as { error?: string }).error), /no mode "ask"/);
  assert.ok(!(await readFile(log, "utf8")).includes("session/prompt"));
});

test("user message ids name the chat and ignore Cursor's chunk message ids", () => {
  const a = new Transcript("h", "chat-a");
  a.apply({ sessionUpdate: "user_message_chunk", messageId: "native-1", content: { type: "text", text: "one" } });
  a.apply({ sessionUpdate: "user_message_chunk", messageId: "native-1", content: { type: "text", text: " more" } });
  a.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } });
  a.apply({ sessionUpdate: "user_message_chunk", messageId: "native-2", content: { type: "text", text: "two" } });
  assert.deepEqual(a.values().filter((i) => i.kind === "user").map((i) => [i.id, (i as { text: string }).text]), [["user:chat-a:0", "one more"], ["user:chat-a:1", "two"]]);
  const b = new Transcript("m", "chat-b");
  assert.equal(b.addPrompt({ kind: "user", id: "casm-1", text: "hi" }), "user:chat-b:0");
});

test("an explicit effort the model lacks fails the session; Default sends no effort", async (t) => {
  const { dir, log, track } = await fakeCursor(t);
  const { readFile } = await import("node:fs/promises");
  const events: ProviderEvent[] = [];
  // The fake's "default" model has no effort option.
  const session = track(cursorProvider().open({ cwd: dir, config: { effort: "high" }, resumeId: null, emit: (e) => events.push(e), askPermission: async () => ({ decision: "deny" }), askQuestion: async () => null }));
  session.send("hello", "u1", undefined, "t1");
  await until(() => events.some((e) => e.type === "closed"));
  assert.match(String((events.find((e) => e.type === "closed") as { error?: string }).error), /no effort "high"/);
  const sent = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(!sent.some((m) => m.method === "session/prompt"));

  const plain: ProviderEvent[] = [];
  const other = track(cursorProvider().open({ cwd: dir, config: { model: "gemini" }, resumeId: null, emit: (e) => plain.push(e), askPermission: async () => ({ decision: "deny" }), askQuestion: async () => null }));
  other.send("hello", "u2", undefined, "t2");
  await until(() => plain.some((e) => e.type === "turnEnded"));
  const after = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(!after.some((m) => m.method === "session/set_config_option" && m.params.configId === "reasoning_effort"));
  assert.ok(!plain.some((e) => e.type === "effort"));
});
