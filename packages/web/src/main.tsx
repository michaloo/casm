import { createPortal } from "react-dom";
import { ImagePreviewContext, type ImageSelection } from "./image-preview";
import { Launcher, LauncherDestination, SearchGlyph, CloseGlyph, type LauncherAction } from "./launcher";
import { rememberAgent, readRecent, agentRecentKey } from "./launcher-search";
import "./register-service-worker";
import "./input-modality";
import { ComposerPickers } from "./composer-pickers";
import { ProjectOptions } from "./project-settings";
import { useSlashCommands, type CasmCommand } from "./slash-commands";
import { McpPanel } from "./mcp-panel";
import { evict, hold, leave, replaceHistory } from "./state";
import { offlineCache } from "./offline-idb";
import { reconcile, type OfflineCache } from "./offline-cache";
import { ConnectionBanner, offlineNote } from "./connection";
import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { Row, Images, FileChips, WorkDetails, type ToolTime } from "./transcript";
import { EntryTime, entryTimes } from "./entry-time";
import { swipeTimes } from "./swipe-times";
import type {
  Agent,
  Catalog,
  Item,
  ModelInfo,
  ProviderId,
} from "@casm/protocol";
import { onHostLatency } from "./host-stats";
import { ConnectionError, Rpc, chat, chats, event, key, syncPending, timing, type Host } from "./state";
import { filePathFromRoute, resolveView, viewPath, type Selection } from "./navigation";
import { FilePreview } from "./files";
import { FileLinksContext, insideRoot } from "./file-links";
import { CasmAgentsContext } from "./casm-tool";
import { findAgent } from "./casm-command";
import "./casm-tool.css";
import { restoreDraft, saveDraft, flushDrafts, onDraftFiles } from "./drafts";
import { ProviderIcon } from "./provider-icon";
import { HostSection } from "./host-section";
import { HostActions, HostIdentity, hostStateLabel, type HostState } from "./host-menu";
import { schedulesChanged } from "./project-schedules";
import { AgentActivity } from "./agent-activity-view";
import { AgentSummary } from "./agent-summary";
import { waitingAgents } from "./attention";
import { agentHierarchy, filterAgentHierarchy } from "./agent-hierarchy";
import { agentActivity, lastMessageTime, recentProjectAgents, RECENT_AGENT_COUNT } from "./recent-agents";
import { agentStatus } from "./agent-activity";
import { ChatOptions } from "./chat-options";
import { readSignals, saveSignals, signalKey, observeSignal, liveSignal, sampleSignal, type ChatSignals } from "./chat-signals";
import { modelLabels } from "./model-label";
import { projectKey, projectExpanded, readCollapsed, writeCollapsed, type CollapsedProjects } from "./project-collapse";
import { ViewportDebug } from "./viewport-debug";
import { PendingQueue } from "./pending-queue";
import { Question } from "./question";
import { ChatWorking } from "./chat-working";
import { RECALL_HINT_MS, newMessageId, recallable, sendMode, visiblePending } from "./outbox";
import { PendingRows } from "./pending-strip";
import { AttachGlyph, ChevronGlyph, PlusGlyph } from "./row-menu";
import { appendAttachmentLines, attachmentLine } from "@casm/protocol";
import { MAX_IMAGES, draftAttachment, droppedFiles, isImageFile, prepareImage, tooLarge, uploadFiles, type DraftFile } from "./attach";
import { NewAgentKeys, NewAgentWelcome } from "./new-agent";
import { SignOut } from "./sign-out";
import { DeviceSettings } from "./device-settings";
import { readChatAppearance, writeChatAppearance } from "./chat-appearance";
import { readNewChatProvider, writeNewChatProvider } from "./new-chat-provider";
import { readWorkView, writeWorkView, transcriptRows, rowAt, anchorRows, type WorkView, type RowAnchor } from "./work-details";
import { readChatMemory, recentChats, writeChatMemory, type ChatMemory } from "./chat-memory";
import { FindBar, FindGlyph, findPattern, revealMatch, useFindHighlights, type FindState } from "./find-in-chat";
import { pageAround, shownIndex, showPage, windowNewer, windowOlder, WINDOW_PAGE } from "./find-window";
import "./fonts/fonts.css";
import "./style.css";
import { SidebarResize, useSidebarWidth } from "./sidebar-resize";
// Same threshold the server uses for a slow peer probe.
const SLOW_HOST_MS = 2000;
const noModels: ModelInfo[] = [];
const coarsePointer = matchMedia("(pointer: coarse)");
// Memoized: transcript deltas re-render App often, and the sidebar can hold 100+ agents.
const AgentRow = memo(function AgentRow({ agent, host, depth, status, selected, online, models, unread, onChoose }: {
  agent: Agent; host: string; depth: number; status: string; selected: boolean; online: boolean; models: ModelInfo[]; unread: boolean;
  onChoose: (s: Selection) => void;
}) {
  return (
    <button
      className={`agent ${selected ? "selected" : ""}${unread ? " unread" : ""}`}
      data-depth={depth}
      aria-current={selected ? "page" : undefined}
      style={{ "--agent-depth": depth } as React.CSSProperties}
      onClick={() => onChoose({ host, project: agent.projectId, id: agent.id })}
    >
      <AgentSummary agent={agent} status={status} online={online} models={models} unread={unread} />
    </button>
  );
});
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
function App() {
  const [token, setToken] = useState(localStorage.getItem("casm.token") ?? "");
  const [entry, setEntry] = useState("");
  const [launcher, setLauncher] = useState(false);
  const [launcherAction, setLauncherAction] = useState<LauncherAction>();
  // Find in chat, for the chat `key`; `focus` changes to focus its input again.
  const [find, setFind] = useState<{ key: string; focus: number; state: FindState }>();
  const findReturn = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      // Keep the existing modal's focus/unsaved-edit guard in charge.
      if (token && !document.querySelector("dialog[open]:not(.launcher)")) setLauncher(true);
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [token]);


  useEffect(() => {
    // iOS keeps the layout viewport under the keyboard; size the app to what is visible.
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement.style;
    const update = () => {
      root.setProperty("--viewport-height", `${viewport.height}px`);
      root.setProperty("--viewport-top", `${viewport.offsetTop}px`);
      // The keyboard covers the home indicator: no bottom safe-area inset then,
      // and the app follows the visible viewport; otherwise it fills the screen.
      // innerHeight can shrink with the keyboard too (iOS Home Screen apps);
      // the root's client height is the layout viewport the fixed .app fills.
      const keyboard = Math.max(window.innerHeight, document.documentElement.clientHeight) - viewport.height > 120;
      if (keyboard) document.documentElement.dataset.keyboard = "open";
      else delete document.documentElement.dataset.keyboard;
    };
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
  const [path, setPath] = useState(location.pathname);
  const [routeError, setRouteError] = useState("");
  useEffect(() => {
    const pop = () => setPath(location.pathname);
    const hidden = () => {
      if (document.visibilityState === "hidden") flushDrafts();
    };
    window.addEventListener("popstate", pop);
    window.addEventListener("pagehide", flushDrafts);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      flushDrafts();
      window.removeEventListener("popstate", pop);
      window.removeEventListener("pagehide", flushDrafts);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, []);
  // online: the socket is open. fresh: everything shown has been fetched
  // over it since it opened. checking: a probe after a long silence runs.
  const [online, setOnline] = useState(false);
  const [fresh, setFresh] = useState(false);
  const freshRef = useRef(fresh);
  freshRef.current = fresh;
  const [checking, setChecking] = useState(false);
  const everOnline = useRef(false);
  // When what is shown while not fresh was last known current.
  const [savedAt, setSavedAt] = useState<number>();
  const [networkOffline, setNetworkOffline] = useState(!navigator.onLine);
  const cache = useRef<OfflineCache>(undefined);
  const [cacheReady, setCacheReady] = useState(false);
  const saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>()).current;
  // Saves a freshly loaded transcript to the offline copy, debounced.
  function persistChat(k: string, delay = 2000) {
    clearTimeout(saveTimers.get(k));
    saveTimers.set(k, setTimeout(() => saveChat(k), delay));
  }
  function saveChat(k: string) {
    clearTimeout(saveTimers.get(k));
    saveTimers.delete(k);
    const c = chats.get(k);
    // As of now: the save runs later, maybe after the chat was dropped.
    if (c?.loaded) void cache.current?.saveChat(k, { items: c.items, start: c.start, pending: c.pending }).catch(() => {});
  }
  const [hosts, setHosts] = useState<Host[]>([]);
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const [selection, select] = useState<{
    host: string;
    project: string;
    id?: string;
  }>();
  useEffect(() => {
    if (!hosts.length) return;
    const view = resolveView(path, hosts);
    setRouteError(view.error ?? "");
    select(view.selection);
  }, [path, hosts]);
  useEffect(() => {
    if (selection?.id) {
      rememberAgent(localStorage, selection.host, selection.id);
      knownVisits[agentRecentKey(selection.host, selection.id)] = Date.now();
    }
  }, [selection?.host, selection?.id]);
  // The open file preview: from a file link (host of the open chat) or the /f/ route.
  const [imagePreview, setImagePreview] = useState<ImageSelection>();
  const [preview, setPreview] = useState<{ host: string; path: string; route?: boolean }>();
  const routeFile = filePathFromRoute(path);
  useEffect(() => {
    if (!routeFile || !hosts.length) return;
    // The host whose projects hold it (?host= picks one), else this server, which explains a refusal.
    const named = new URLSearchParams(location.search).get("host");
    const owner = hosts.find((h) => named ? h.name === named : insideRoot(routeFile, h.projects.map((p) => p.path)));
    if (!owner && !named && hosts.some((h) => h.loading)) return;
    const next = { host: owner?.id ?? "", path: routeFile, route: true };
    setPreview((open) => open?.route && open.host === next.host && open.path === next.path ? open : next);
  }, [routeFile, hosts]);
  const closePreview = () => {
    if (preview?.route && location.pathname.startsWith("/f/")) {
      history.pushState(null, "", "/" + location.search.replace(/([?&])host=[^&]*&?/, "$1").replace(/[?&]$/, ""));
      setPath("/");
    }
    setPreview(undefined);
  };
  const selected = useRef(selection);
  selected.current = selection;
  const [, render] = useState(0);
  const redraw = () => render((x) => x + 1);
  onDraftFiles(redraw);
  const [error, setError] = useState("");
  const [mcp, setMcp] = useState<{ host: string; id: string; name: string }>();
  // Per chat key: a slash action's result belongs to the agent it ran for.
  const [commandBusy, setCommandBusy] = useState<ReadonlySet<string>>(new Set());
  const deferredSteers = useRef(new Map<string, string>()).current;
  // Status text of pending rows with an action in flight, by key(host, id).
  const rowNotes = useRef(new Map<string, string>()).current;
  const [sidebar, showSidebar] = useState(false);
  const sidebarWidth = useSidebarWidth();
  const [attentionOnly, setAttentionOnly] = useState(false);
  const sidebarRef = useRef(sidebar);
  sidebarRef.current = sidebar;
  function isReading(host: string, id: string) {
    const view = selected.current;
    const conversation = chats.get(key(host, id));
    const scroller = document.querySelector<HTMLElement>(".transcript [data-virtuoso-scroller]");
    const atEnd = !!scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24;
    return atEnd && document.visibilityState === "visible" && document.hasFocus() && !sidebarRef.current
      && view?.host === host && view?.id === id && !!conversation?.loaded
      && conversation.atBottom !== false && !conversation.window;
  }
  const [signals, setSignals] = useState<ChatSignals>(() => readSignals(localStorage));
  const knownVisits = useMemo(() => readRecent(localStorage), []);
  const signalsRef = useRef(signals);
  signalsRef.current = signals;
  const tailReads = useRef(new Map<string, symbol>()).current;
  const tailRuns = useRef(new Map<string, Rpc>()).current;
  const repeatTailRuns = useRef(new Set<string>()).current;
  const visibleProjects = useRef(new Set<string>()).current;
  const loadRequests = useRef(new Map<string, symbol>()).current;
  const tailChecked = useRef(new Map<string, number>()).current;
  const [pageVisible, setPageVisible] = useState(document.visibilityState === "visible" && document.hasFocus());
  useEffect(() => {
    const changed = () => setPageVisible(document.visibilityState === "visible" && document.hasFocus());
    document.addEventListener("visibilitychange", changed);
    window.addEventListener("focus", changed); window.addEventListener("blur", changed);
    return () => { document.removeEventListener("visibilitychange", changed); window.removeEventListener("focus", changed); window.removeEventListener("blur", changed); };
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => saveSignals(localStorage, signals), 200);
    const flush = () => saveSignals(localStorage, signals);
    window.addEventListener("pagehide", flush);
    return () => { clearTimeout(timer); window.removeEventListener("pagehide", flush); };
  }, [signals]);
  const [workView, setWorkView] = useState<WorkView>(() => readWorkView(localStorage));
  const [chatMemory, setChatMemory] = useState<ChatMemory>(() => readChatMemory(localStorage));
  const [viewportDebug, setViewportDebug] = useState(false);
  const [collapsed, setCollapsed] = useState<CollapsedProjects>(() => readCollapsed(localStorage));
  const [fullProjects, setFullProjects] = useState<ReadonlySet<string>>(new Set());
  const showAllAgents = (key: string, show: boolean) => {
    setFullProjects(previous => {
      const next = new Set(previous);
      if (show) next.add(key); else next.delete(key);
      return next;
    });
  };
  const toggleProject = (host: string, project: string) => {
    showAllAgents(projectKey(host, project), false);
    setCollapsed((previous) => {
      const next = { ...previous };
      const id = projectKey(host, project);
      if (next[id]) delete next[id]; else next[id] = true;
      writeCollapsed(localStorage, next);
      return next;
    });
  };
  const rpc = useRef<Rpc>(null);
  // Stable for memoized agent rows; always calls the latest choose().
  const chooseRef = useRef<(s: Selection) => void>(null);
  chooseRef.current = choose;
  const chooseAgent = useCallback((s: Selection) => chooseRef.current!(s), []);
  const [appearance, setAppearance] = useState(() => readChatAppearance(localStorage));
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const [defaultProvider, setDefaultProvider] = useState<ProviderId>(() => readNewChatProvider(localStorage));
  const [provider, setProvider] = useState<ProviderId>(defaultProvider);
  const [model, setModel] = useState("");
  const [mode, setMode] = useState("");
  const [effort, setEffort] = useState("");
  const [catalog, setCatalog] = useState<Catalog>({ models: [], modes: [] });
  // Model names for the sidebar, per "<host>\n<provider>" of the agents listed;
  // the server caches catalogs, so this is one request per pair and connection.
  const [rowModels, setRowModels] = useState<Record<string, ModelInfo[]>>({});
  const rowModelsAsked = useRef(new Set<string>());
  // Only creating a new agent waits for the server; sends to existing agents
  // show at once and reconcile by message id.
  const [creating, setCreating] = useState(false);
  // Background work: a lost connection is the connection banner's to report.
  const failed = (e: unknown) => { if (!(e instanceof ConnectionError)) setError(String((e as Error).message)); };
  const run = async (fn: () => Promise<unknown>) => {
    try {
      setError("");
      await fn();
    } catch (e) {
      failed(e);
    }
  };
  async function refreshPending(host: string, id: string, r = rpc.current!) {
    if (await syncPending(chat(key(host, id)), () => r.call("agent.pending", { id }, host))) {
      if (chat(key(host, id)).loaded) persistChat(key(host, id));
      redraw();
    }
  }
  async function load(host: string, id: string, reconnect = false) {
    const c = chat(key(host, id));
    if (c.loading) return;
    // Always resubscribe on selection: cached history is not proof that live
    // permissions/questions are current. Buffer events during the snapshot below.
    c.loading = true;
    const request = Symbol();
    const k = key(host, id);
    const r = rpc.current!;
    const started = performance.now();
    loadRequests.set(k, request);
    redraw();
    try {
      // Subscribe first; buffer notifications during the history snapshot to avoid losing deltas.
      const buffered: any[] = [];
      buffers.set(key(host, id), buffered);
      const sub = await r.call("agent.subscribe", { id }, host);
      buffered.length = 0;
      const [history] = await Promise.all([r.call(
        "agent.history",
        { id, limit: 100 },
        host,
      ), refreshPending(host, id, r)]);
      if (loadRequests.get(k) !== request || rpc.current !== r) return;
      const merged = reconcile(c.items, c.start, history.items.map(hold), history.start);
      replaceHistory(c, merged.items);
      c.start = merged.start;
      c.cachedAt = undefined;
      c.draft = "";
      c.reasoning = "";
      c.permissions = sub.permissions;
      c.questions = sub.questions;
      c.evicted = false;
      sub.turn.forEach((e) => event(c, e, true));
      buffered.forEach((e) => event(c, e));
      c.loaded = true;
      const h = hostsRef.current.find(h => h.id === host);
      const a = h?.agents.find(a => a.id === id);
      if (h && a) {
        const marker = signalKey(h.serverId ?? h.id, id);
        tailReads.delete(marker);
        const reading = isReading(host, id);
        const reply = c.items.findLast(item => item.kind === "assistant" && !!item.text.trim());
        const messageAt = lastMessageTime(c.items);
        if (messageAt) tailChecked.set(marker, Date.now());
        setSignals(old => ({ ...old, [marker]: sampleSignal(old[marker], a, reply, reading, { messageAt }) }));
      }
      persistChat(key(host, id), 0);
    } finally {
      if (loadRequests.get(k) === request) {
        loadRequests.delete(k);
        buffers.delete(k);
        c.loading = false;
        if (performance.getEntriesByName("casm:chat-load").length >= 50) performance.clearMeasures("casm:chat-load");
        performance.measure("casm:chat-load", { start: started, end: performance.now() });
        redraw();
      }
    }
  }
  const buffers = useRef(new Map<string, any[]>()).current;
  const refreshes = useRef(0);
  // Reloads a chat whose peer dropped, retrying while it stays selected.
  function resubscribe(host: string, id: string, r: Rpc, delay = 1600) {
    setTimeout(() => {
      const s = selected.current;
      if (rpc.current !== r || s?.host !== host || s.id !== id || chat(key(host, id)).loaded) return;
      load(host, id, true).catch(() => resubscribe(host, id, r, Math.min(delay * 2, 15000)));
    }, delay);
  }
  // Between refreshes the host.stats poll keeps latency current; only a
  // change between slow and not redraws the sidebar.
  useEffect(() => onHostLatency((host, ms) => setHosts((hs) => {
    const h = hs.find((x) => x.id === host);
    if (h?.latencyMs === undefined || (h.latencyMs > SLOW_HOST_MS) === (ms > SLOW_HOST_MS)) return hs;
    return hs.map((x) => (x === h ? { ...x, latencyMs: ms } : x));
  })), []);
  function inspectProject(h: Host, a: Agent) {
    return visibleProjects.has(projectKey(h.id, a.projectId));
  }
  // Pages of 40 items a sidebar row reads to find its latest message.
  const TAIL_PAGES = 3;
  async function sampleTail(h: Host, a: Agent, r: Rpc, force = false) {
    const visible = inspectProject(h, a);
    if (a.archivedAt || (!visible && a.status !== "idle") || chats.get(key(h.id, a.id))?.loading) return;
    const id = signalKey(h.serverId ?? h.id, a.id);
    const trackUnread = a.status === "idle" && appearanceRef.current.unreadIndicators &&
      (force || signalsRef.current[id]?.tail !== undefined || knownVisits[agentRecentKey(h.id, a.id)] !== undefined);
    if (!trackUnread && !visible) return;
    if (tailReads.has(id) || (!force && Date.now() - (tailChecked.get(id) ?? 0) < 30_000)) return;
    const request = Symbol(); tailReads.set(id, request);
    try {
      let before: number | undefined;
      let reply: Item | undefined;
      let messageAt = 0;
      // A few pages at most: transcripts without message times (some providers
      // replay history without them) would otherwise be read to the start.
      // Without a time the row keeps its creation order (agentActivity).
      for (let page = 0; page < TAIL_PAGES && r.open; page++) {
        const result = await r.call("agent.history", { id: a.id, limit: 40, ...(before !== undefined ? { before } : {}) }, h.id);
        if (rpc.current !== r || tailReads.get(id) !== request) return;
        messageAt = Math.max(messageAt, lastMessageTime(result.items));
        if (trackUnread) reply ??= result.items.findLast(item => item.kind === "assistant" && !!item.text.trim());
        if ((messageAt && (!trackUnread || reply)) || result.start === 0 || result.start === before) break;
        before = result.start;
      }
      tailChecked.set(id, Date.now());
      const reading = isReading(h.id, a.id);
      setSignals(old => ({ ...old, [id]: sampleSignal(old[id], a, reply, reading, { messageAt, trackUnread }) }));
    } catch { /* Offline or inaccessible history never clears an unread marker. */ }
    finally { if (tailReads.get(id) === request) tailReads.delete(id); }
  }
  async function sampleHost(h: Host, r: Rpc) {
    const owner = h.serverId ?? h.id;
    if (tailRuns.get(owner) === r) {
      repeatTailRuns.add(owner);
      return;
    }
    tailRuns.set(owner, r);
    try {
      const visible = h.agents.filter(a => inspectProject(h, a));
      const background = h.agents.filter(a => a.nativeSessionId && !inspectProject(h, a));
      for (const a of [...visible, ...background]) {
        if (rpc.current !== r || !r.open || document.visibilityState !== "visible") break;
        await sampleTail(h, a, r);
      }
    } finally {
      if (tailRuns.get(owner) === r) {
        tailRuns.delete(owner);
        const again = repeatTailRuns.delete(owner);
        const latest = hostsRef.current.find(host => host.id === h.id);
        if (again && latest && rpc.current === r && r.open) void sampleHost(latest, r);
      }
    }
  }
  async function refresh() {
    const r = rpc.current!;
    const generation = ++refreshes.current;
    // Peer discovery and sleeping peers must never hold up the open chat.
    const peers = r.call("peer.list", {});
    peers.catch(() => {});
    const info = await r.call("server.info", {});
    const local = { id: "", name: info.name, serverId: info.id };
    const fill = async (h: { id: string; name: string; serverId?: string | null }) => {
      const started = performance.now();
      let next: Host;
      try {
        const [p, a, identity] = await Promise.all([
          r.call("project.list", {}, h.id), r.call("agent.list", {}, h.id),
          h.id ? r.call("server.info", {}, h.id) : Promise.resolve(info),
        ]);
        next = { ...h, serverId: identity.id, projects: p.projects, agents: a.agents, latencyMs: performance.now() - started };
      } catch (e) {
        next = { ...h, projects: [], agents: [], error: (e as Error).message };
      }
      if (generation !== refreshes.current || rpc.current !== r) return;
      setHosts(hs => hs.some(x => x.id === h.id) ? hs.map(x => x.id === h.id ? next : x) : [...hs, next]);
      // Give the selected transcript priority over sidebar history sampling.
      const s = selected.current;
      if (!next.error && s?.id && s.host === h.id) await load(s.host, s.id, true);
      const sample = () => {
        if (generation !== refreshes.current || rpc.current !== r || !r.open || document.visibilityState !== "visible") return;
        const s = selected.current;
        if (s?.id && chat(key(s.host, s.id)).loading) { setTimeout(sample, 1000); return; }
        void sampleHost(next, r);
      };
      if (!next.error) setTimeout(sample, 1500);
    };
    const localReady = fill(local);
    void peers.then(async result => {
      if (generation !== refreshes.current || rpc.current !== r) return;
      const list = result.peers.map(p => ({ id: p.name, name: p.name, serverId: p.serverId }));
      setHosts(hs => hs.filter(h => !h.id || list.some(p => p.id === h.id)));
      await Promise.all(list.map(fill));
    }).catch(failed);
    const s = selected.current;
    try {
      await Promise.all([localReady, s?.id ? load(s.host, s.id, true) : undefined]);
    } finally {
      // An unavailable peer reports its own error; the local connection is ready.
      if (generation === refreshes.current && rpc.current === r && r.open) setFresh(true);
    }
  }
  const sidebarProjects = JSON.stringify(hosts.map(h => h.projects.map(p => projectKey(h.id, p.id))));
  useEffect(() => {
    if (!online || !pageVisible) return;
    const nav = document.querySelector("#conversation-sidebar nav");
    if (!nav) return;
    const observer = new IntersectionObserver(entries => {
      let entered = false;
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.recentProject!;
        if (entry.isIntersecting) {
          entered = entered || !visibleProjects.has(id);
          visibleProjects.add(id);
        } else visibleProjects.delete(id);
      }
      const r = rpc.current;
      if (entered && r?.open) {
        for (const h of hostsRef.current) if (!h.error) void sampleHost(h, r);
      }
    }, { root: nav });
    for (const node of nav.querySelectorAll("[data-recent-project]")) observer.observe(node);
    return () => { observer.disconnect(); visibleProjects.clear(); };
  }, [sidebarProjects, collapsed, selection?.project, selection?.host, sidebar, online, pageVisible]);
  useEffect(() => {
    if (!token) return;
    let active = true;
    // The saved copy renders at once; the connection then replaces it.
    void offlineCache().then(async (c) => {
      await c.open(token);
      const saved = await c.sidebar();
      if (!active) return;
      cache.current = c;
      setCacheReady(true);
      if (saved && !hostsRef.current.length) {
        setHosts(saved.hosts);
        setSavedAt((at) => at ?? saved.savedAt);
      }
    }).catch(() => {});
    const r = new Rpc(
      token,
      (v) => {
        if (v) everOnline.current = true;
        setOnline(v);
        if (!v) {
          loadRequests.clear();
          tailChecked.clear();
          buffers.clear();
          for (const c of chats.values()) { c.loaded = false; c.loading = false; }
          if (freshRef.current) setSavedAt(r.lastSeen || Date.now());
          setFresh(false);
        }
      },
      (n) => {
        const host = n.host ?? "";
        const p = n.params;
        const k = key(host, p?.agentId ?? p?.agent?.id ?? "");
        if (n.method === "agent.event") {
          const a = hostsRef.current.find(h => h.id === host)?.agents.find(a => a.id === p.agentId);
          if (a && p.event.type === "item" && (p.event.item.kind === "assistant" || p.event.item.kind === "user")) {
            const h = hostsRef.current.find(h => h.id === host)!;
            const id = signalKey(h.serverId ?? host, a.id);
            tailReads.delete(id);
            const reading = isReading(host, a.id);
            setSignals(old => ({ ...old, [id]: liveSignal(old[id], a, reading, Date.now(), p.event.item) }));
          }
          if (buffers.has(k)) buffers.get(k)!.push(p.event);
          else {
            event(chat(k), p.event);
            if (chat(k).loaded) persistChat(k);
          }
          redraw();
        }
        if (n.method === "agent.status" || n.method === "agent.changed") {
          // Status changes may affect the unread baseline, independent of message order.
          if (n.method === "agent.status") {
            const h = hostsRef.current.find(h => h.id === host);
            const a = h?.agents.find(a => a.id === p.agentId);
            if (h && a) {
              const id = signalKey(h.serverId ?? h.id, a.id);
              const reading = isReading(host, a.id);
              setSignals(old => {
                const value = observeSignal(old[id], { ...a, status: p.status }, reading);
                return value === old[id] ? old : { ...old, [id]: value };
              });
            }
          }
          // A /restart (here or from another client) ended the native session:
          // read the history again for its divider.
          const before = hostsRef.current.find((h) => h.id === host)?.agents.find((a) => a.id === p.agent?.id);
          if (n.method === "agent.changed" && before?.nativeSessionId && !p.agent.nativeSessionId) {
            chat(k).loaded = false;
            const s = selected.current;
            if (s && s.host === host && s.id === p.agent.id) void load(host, p.agent.id, true).catch(() => resubscribe(host, p.agent.id, r));
          }
          setHosts((hs) =>
            hs.map((h) =>
              h.id !== host
                ? h
                : {
                    ...h,
                    agents:
                      n.method === "agent.changed"
                        ? [
                            ...h.agents.filter((a) => a.id !== p.agent.id),
                            p.agent,
                          ]
                        : h.agents.map((a) =>
                            a.id === p.agentId ? { ...a, status: p.status } : a,
                          ),
                  },
            ),
          );
          if (n.method === "agent.status" && p.status === "idle") {
            const h = hostsRef.current.find(h => h.id === host);
            const a = h?.agents.find(a => a.id === p.agentId);
            if (h && a) {
              tailChecked.delete(signalKey(h.serverId ?? h.id, a.id));
              void sampleTail(h, { ...a, status: "idle" }, r, true);
            }
          }
          const s = selected.current;
          if (s?.id && s.host === host && (p.agentId ?? p.agent?.id) === s.id)
            void refreshPending(host, s.id, r).catch(() => {});
        }
        if (n.method === "schedule.changed" || n.method === "schedule.removed")
          schedulesChanged(host);
        if (
          n.method === "project.changed" ||
          n.method === "project.removed" ||
          n.method === "agent.removed" ||
          // Back after a loss: whatever changed on the peer meanwhile was missed.
          (n.method === "peer.status" && p.connected)
        )
          void run(refresh);
        if (n.method === "peer.disconnected") {
          // Its subscriptions are gone: every chat cached for that host must
          // subscribe and read history again when shown, and the open one
          // retries until the peer is back.
          for (const [k, cached] of chats) if (k.startsWith(`${p.host}/`)) cached.loaded = false;
          const s = selected.current;
          if (s && s.host === p.host && s.id) resubscribe(s.host, s.id, r);
        }
      },
      () => void run(refresh),
      setChecking,
    );
    rpc.current = r;
    return () => {
      active = false;
      r.close();
    };
  }, [token]);
  useEffect(() => {
    // A sleeping laptop or a phone app in the background may come back with a
    // socket that looks open but is dead: confirm it on every way back.
    let resumed = 0;
    const check = () => {
      const r = rpc.current;
      if (!r || document.visibilityState !== "visible" || Date.now() - resumed < 1000) return;
      resumed = Date.now();
      void r.check(timing.resume).then(ok => {
        const s = selected.current;
        if (ok && rpc.current === r && s?.id) void load(s.host, s.id, true).catch(failed);
      });
    };
    const visible = () => {
      if (document.visibilityState === "visible") {
        check();
      }
    };
    const network = () => {
      setNetworkOffline(!navigator.onLine);
      check();
    };
    const connection = (navigator as { connection?: EventTarget }).connection;
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    window.addEventListener("online", network);
    window.addEventListener("offline", network);
    connection?.addEventListener("change", check);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
      window.removeEventListener("online", network);
      window.removeEventListener("offline", network);
      connection?.removeEventListener("change", check);
    };
  }, []);
  useEffect(() => {
    if (!fresh || !cache.current) return;
    const timer = setTimeout(() => void cache.current?.saveSidebar(hostsRef.current).catch(() => {}), 1000);
    return () => clearTimeout(timer);
  }, [hosts, fresh, cacheReady]);
  const host = hosts.find((h) => h.id === selection?.host);
  const projectRoots = host?.projects.map((p) => p.path).join("\n") ?? "";
  const fileLinks = useMemo(() => host && projectRoots ? {
    roots: projectRoots.split("\n"),
    open: (path: string) => setPreview({ host: host.id, path }),
  } : null, [host?.id, projectRoots]);
  // casm CLI calls in the transcript name agents on this host, or on -H <peer>.
  const casmAgents = useCallback((ref: string, peer?: string) => {
    const h = peer ? hosts.find((x) => x.name === peer) : host;
    const a = h && findAgent(h.agents, ref);
    return h && a ? { name: a.name, href: viewPath({ host: h.id, project: a.projectId, id: a.id }, hosts), open: () => chooseAgent({ host: h.id, project: a.projectId, id: a.id }) } : null;
  }, [hosts, host, chooseAgent]);
  const previewRootsKey = hosts.find((h) => h.id === preview?.host)?.projects.map((p) => p.path).join("\n") ?? "";
  const previewRoots = useMemo(() => previewRootsKey ? previewRootsKey.split("\n") : [], [previewRootsKey]);
  const agent = host?.agents.find((a) => a.id === selection?.id);
  const project = host?.projects.find((p) => p.id === selection?.project);
  const ckey = selection
    ? key(selection.host, selection.id ?? `new:${selection.project}`)
    : "";
  const c = chat(ckey);
  useEffect(() => {
    setSignals(old => {
      let next = old;
      for (const h of hosts) for (const a of h.agents) {
        if (h.loading || h.error || a.archivedAt) continue;
        const id = signalKey(h.serverId ?? h.id, a.id);
        const reading = isReading(h.id, a.id);
        const value = observeSignal(old[id], a, reading);
        if (value !== old[id]) { if (next === old) next = { ...old }; next[id] = value; }
      }
      return next;
    });
  }, [hosts, selection?.host, selection?.id, pageVisible, sidebar, c.loaded, c.atBottom, c.window]);
  const needsAttention = (h: Host, a: Agent) => {
    const cached = chats.get(key(h.id, a.id));
    const status = a.status === "idle" && (cached?.failed || cached?.pending.some(p => p.reason === "failed")) ? "failed" : a.status;
    const indicator = agentStatus(a, status);
    return indicator.kind === "waiting" || indicator.kind === "failed" || (appearance.unreadIndicators && !!signals[signalKey(h.serverId ?? h.id, a.id)]?.unread);
  };
  const attentionCount = hosts.reduce((total, h) => total + h.agents.filter(a => !a.archivedAt && needsAttention(h, a)).length, 0);
  const markCurrentRead = () => {
    if (!host || !agent) return;
    const id = signalKey(host.serverId ?? host.id, agent.id);
    requestAnimationFrame(() => {
      if (isReading(host.id, agent.id)) setSignals(old => old[id]?.unread ? { ...old, [id]: { ...old[id], unread: false } } : old);
    });
  };
  const finding = find?.key === ckey && !!selection?.id ? find : undefined;
  const openFind = () => {
    if (!selection?.id) return;
    if (!finding) findReturn.current = document.activeElement as HTMLElement | null;
    setFind((f) => ({ key: ckey, focus: (f?.focus ?? 0) + 1, state: f?.key === ckey ? f.state : { query: "" } }));
  };
  const closeFind = () => {
    setFind(undefined);
    const back = findReturn.current;
    findReturn.current = null;
    (back?.isConnected && back !== document.body ? back : document.querySelector<HTMLElement>('textarea[aria-label="Message"]'))?.focus();
  };
  const openFindRef = useRef(openFind);
  openFindRef.current = openFind;
  useEffect(() => {
    // The browser's own find misses history not loaded yet and rows Virtuoso has not rendered.
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "f") return;
      if (!selected.current?.id || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      openFindRef.current();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  const slash = useSlashCommands({ rpc: rpc.current, host: selection?.host ?? "", agentId: agent?.id,
    value: c.input, setValue: (text) => { c.input = text; saveDraft(c); redraw(); },
    action: composerAction, enabled: online && !commandBusy.has(ckey) });
  async function composerAction(name: CasmCommand) {
    if (!agent || !selection || !rpc.current || commandBusy.has(ckey)) return;
    const target = c; const draft = c.input; const k = ckey;
    setCommandBusy((b) => new Set(b).add(k));
    try {
      if (name === "mcp") setMcp({ host: selection.host, id: agent.id, name: agent.name });
      // The transcript shows a restart as its divider.
      else {
        await rpc.current.call(`agent.${name}`, { id: agent.id }, selection.host);
        // The outcome goes into the transcript, where the work happened (a restart shows as its divider).
        if (name !== "restart") { target.items = [...target.items, { kind: "notice", id: `local:${name}:${Date.now()}`, at: new Date().toISOString(), text: `/${name} completed` }]; redraw(); }
      }
      if (target.input === draft) { target.input = ""; saveDraft(target); redraw(); }
    } catch (e) { setError(String(e)); }
    finally { setCommandBusy((b) => { const next = new Set(b); next.delete(k); return next; }); }
  }
  // A project's new-agent screen: a welcome with the composer near the center.
  const starting = !!(selection && !selection.id && project && host);
  const [dropping, setDropping] = useState(false);
  // The transparent pill row over the transcript's end (Working, queue, Latest).
  const [pillRow, setPillRow] = useState<HTMLDivElement | null>(null);
  const [attaching, setAttaching] = useState(0);
  // "Uploading report.pdf · 40%" while a sent message's files go up.
  const [uploading, setUploading] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  // Adds files (picked, pasted or dropped) to a draft: images go inline,
  // downscaled; any other file is uploaded to the project folder on send.
  // Problems show in the banner.
  async function attachFiles(all: File[], target = c) {
    if (!all.length) return;
    if (!online) { setError("Offline: attach files after reconnecting."); return; }
    const others = all.filter((f) => !isImageFile(f));
    const big = others.map(tooLarge).filter((x): x is string => !!x);
    const fit = others.filter((f) => !tooLarge(f));
    if (fit.length) {
      target.files = [...target.files, ...fit.map((file) => ({ file }))];
      saveDraft(target);
      redraw();
    }
    await attachImages(all.filter(isImageFile), target, big);
  }
  async function attachImages(files: File[], target = c, problems: string[] = []) {
    if (!files.length) { if (problems.length) setError(problems.join(" ")); return; }
    if (!online) { setError("Offline: attach images after reconnecting."); return; }
    const room = MAX_IMAGES - target.images.length;
    if (files.length > room) problems.push(`A message holds at most ${MAX_IMAGES} images; ${files.length - Math.max(room, 0)} not attached.`);
    setAttaching((n) => n + 1);
    try {
      for (const file of files.slice(0, Math.max(room, 0))) {
        try {
          const image = await prepareImage(file);
          target.images = [...target.images, image];
          saveDraft(target);
          redraw();
        } catch (e) { problems.push((e as Error).message); }
      }
    } finally { setAttaching((n) => n - 1); }
    if (problems.length) setError(problems.join(" "));
  }
  const rows = visiblePending(c);
  // A short note after Esc found nothing to take back.
  const [recallNote, setRecallNote] = useState<{ key: string; text: string }>();
  const recallNoteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Keyboards only: on touch, the queue panel's Cancel and Interrupt do it.
  const recallHint = recallNote?.key === ckey ? { key: recallNote.text, text: recallNote.text }
    : !coarsePointer.matches && !c.input && !c.images.length && !c.files.length && c.recall && Date.now() - c.recall.at < RECALL_HINT_MS
      && recallable(c, agent?.status) ? { key: c.recall.id, text: <><kbd>Esc</kbd> to edit the message you just sent</> } : undefined;
  const busy = !!agent && agent.status !== "idle";
  const primary = sendMode(agent?.status, rows.length);
  const sessionModel = modelLabels(agent?.config.model, agent?.effectiveModel, catalog.models);
  if (selection && host)
    restoreDraft(
      c,
      host.name,
      selection.id ? `agent:${selection.id}` : `project:${selection.project}`,
    );
  useEffect(() => {
    // Only a few transcripts stay in memory: the ones left longest ago are
    // dropped (saved offline first) and read again when reopened.
    if (!selection?.id) return;
    for (const k of leave(ckey, recentChats(chatMemory))) {
      if (saveTimers.has(k)) saveChat(k);
      evict(chat(k));
    }
  }, [ckey, chatMemory]);
  useEffect(() => {
    // The saved copy of this transcript, until (or instead of) a fresh load.
    if (!selection?.id || !cacheReady || c.cacheRead) return;
    const target = c;
    void cache.current!.chat(ckey).then((saved) => {
      target.cacheRead = true;
      if (saved && !target.loaded && !target.items.length) {
        target.items = saved.items;
        target.start = saved.start;
        target.pending = saved.pending;
        target.cachedAt = saved.savedAt;
      }
      redraw();
    }, () => {
      target.cacheRead = true;
      redraw();
    });
  }, [ckey, cacheReady]);
  useEffect(() => {
    // Not run(): opening a chat must not clear an error just reported (say a
    // failed first send to an agent created a moment ago).
    if (selection?.id && online)
      load(selection.host, selection.id!).catch(failed);
    if (agent) {
      setProvider(agent.provider);
      setModel(agent.config.model ?? "");
      setMode(agent.config.mode ?? "");
      setEffort(agent.config.effort ?? "");
    } else if (selection && !selection.id) {
      // An existing Claude chat must not become the next new chat's default.
      setProvider(defaultProvider);
      setModel(""); setMode(""); setEffort("");
    }
  }, [ckey, online, defaultProvider]);
  useEffect(() => {
    if (!selection || !online) return;
    let active = true;
    setCatalog({ models: [], modes: [] });
    void rpc
      .current!.call("provider.catalog", { provider }, selection.host)
      .then((v) => {
        if (active) {
          setCatalog(v);
          if (!selection.id) {
            setModel(v.defaults?.model ?? "");
            setEffort(v.defaults?.effort ?? "");
            setMode(v.defaults?.mode ?? "");
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [provider, selection?.host, online, ckey]);
  useEffect(() => {
    if (!online) {
      rowModelsAsked.current.clear();
      return;
    }
    for (const h of hosts) {
      if (h.error) continue;
      for (const p of new Set(h.agents.map((a) => a.provider))) {
        const k = `${h.id}\n${p}`;
        if (rowModelsAsked.current.has(k)) continue;
        rowModelsAsked.current.add(k);
        void rpc.current!.call("provider.catalog", { provider: p }, h.id)
          .then((v) => setRowModels((m) => ({ ...m, [k]: v.models })))
          .catch(() => rowModelsAsked.current.delete(k));
      }
    }
  }, [hosts, online]);
  // A same-origin path from a notification click (the service worker posts it).
  function openPath(url: string) {
    const next = new URL(url, location.origin);
    if (next.origin !== location.origin) return;
    if (next.pathname !== location.pathname) {
      history.pushState(null, "", next.pathname + location.search);
      setPath(next.pathname);
    }
    showSidebar(false);
  }
  const openPathRef = useRef(openPath);
  openPathRef.current = openPath;
  useEffect(() => {
    const sw = navigator.serviceWorker;
    const message = (e: MessageEvent) => {
      if (e.data?.type === "casm:navigate" && typeof e.data.url === "string") openPathRef.current(e.data.url);
    };
    // Opening the app counts as seeing what the badge counted.
    const seen = () => {
      if (document.visibilityState === "visible") void (navigator as { clearAppBadge?: () => Promise<void> }).clearAppBadge?.().catch(() => {});
    };
    seen();
    sw?.addEventListener("message", message);
    document.addEventListener("visibilitychange", seen);
    return () => {
      sw?.removeEventListener("message", message);
      document.removeEventListener("visibilitychange", seen);
    };
  }, []);
  function choose(s: typeof selection) {
    if (s) {
      const next = viewPath(s, hostsRef.current);
      if (next !== location.pathname) {
        history.pushState(null, "", next + location.search);
        setPath(next);
      }
    } else if (location.pathname !== "/") {
      history.pushState(null, "", "/" + location.search);
      setPath("/");
    }
    setRouteError("");
    select(s);
    showSidebar(false);
  }
  // Clears the composer at once and shows the message where it will land: in
  // the transcript, or in the queue. The server's copy replaces it by id.
  async function send(steer = false) {
    // Offline the draft stays in the composer (and on this device) instead.
    if (!online || !selection || (!c.input.trim() && !c.images.length && !c.files.length) || creating || commandBusy.has(ckey) || attaching > 0) return;
    if (slash.sendAction()) return;
    const s = selection;
    const text = c.input;
    const images = c.images;
    const files = c.files;
    let id = s.id;
    let target = c;
    if (!id) {
      setCreating(true);
      try {
        const a = await rpc.current!.call(
          "agent.create",
          {
            projectId: s.project,
            provider,
            name: text.trim().slice(0, 70) || files[0]?.file.name.slice(0, 70) || "Image message",
            config: { model, mode, effort },
          },
          s.host,
        );
        id = a.id;
        setHosts((hs) =>
          hs.map((h) =>
            h.id === s.host
              ? {
                  ...h,
                  agents: [
                    ...h.agents.filter((existing) => existing.id !== a.id),
                    a,
                  ],
                }
              : h,
          ),
        );
        // The draft moves to the new agent: if its send fails, it is kept
        // there only, not also in the project's composer.
        target = chat(key(s.host, id));
        restoreDraft(
          target,
          hostsRef.current.find((h) => h.id === s.host)?.name ?? s.host,
          `agent:${id}`,
        );
        target.input = text;
        target.images = images;
        target.files = files;
        saveDraft(target, true);
        if (c.input === text) c.input = "";
        if (c.images === images) c.images = [];
        if (c.files === files) c.files = [];
        saveDraft(c, true);
        choose({ ...s, id });
      } catch (e) {
        setError(String((e as Error).message));
        return;
      } finally {
        setCreating(false);
      }
    }
    const agentId = id;
    const current = hostsRef.current.find((h) => h.id === s.host)?.agents.find((a) => a.id === agentId);
    const messageId =
      target.retry && target.retry.text === text && target.retry.images === images && target.retry.files === files ? target.retry.id : newMessageId();
    target.retry = undefined;
    const queued = !steer && sendMode(current?.status, visiblePending(target).length) === "queue";
    // Files show as chips at once; the server's copy says where they were saved.
    const shown = files.length ? appendAttachmentLines(text, files.map((f) => attachmentLine(draftAttachment(f)))) : text;
    const row = { id: messageId, agentId, text: shown, ...(images.length ? { imageCount: images.length } : {}), reason: "queued" as const, createdAt: new Date().toISOString() };
    const item: Item = { kind: "user", id: messageId, text: shown, ...(images.length ? { images } : {}) };
    // Esc can take it back while it waits or runs its own turn; a steer joins another turn.
    let settle: (queued: boolean | undefined) => void = () => {};
    const recall = steer ? undefined : { id: messageId, text, images, files, at: Date.now(), ended: target.turnsEnded ?? 0,
      sent: new Promise<boolean | undefined>((done) => (settle = done)) };
    target.recall = recall;
    if (recall) setTimeout(redraw, RECALL_HINT_MS);
    if (!queued) (target.inFlight ??= new Map()).set(messageId, item);
    if (queued) target.outbox = [...(target.outbox ?? []), row];
    else if (!target.items.some((i) => i.id === messageId)) target.items = [...target.items, item];
    if (target.input === text) target.input = "";
    if (target.images === images) target.images = [];
    if (target.files === files) target.files = [];
    saveDraft(target, true);
    redraw();
    try {
      setError("");
      // Only a real change: an unset model is "" in the picker.
      if (current && ((current.config.model ?? "") !== model || (current.config.mode ?? "") !== mode || (current.config.effort ?? "") !== effort))
        await rpc.current!.call("agent.update", { id: agentId, config: { model, mode, effort } }, s.host);
      const attachments = files.length
        ? await uploadFiles(files, (method, params) => rpc.current!.call(method, params, s.host, 120_000), (sent, total) => {
            setUploading(sent < total ? `Uploading ${files.length === 1 ? files[0].file.name : `${files.length} files`} · ${Math.floor(sent / total * 100)}%` : "");
          }).finally(() => setUploading(""))
        : undefined;
      const result = await rpc.current!.call(
        "agent.send",
        { id: agentId, text, images, attachments, messageId, whenBusy: steer ? "steer" : "queue" },
        s.host,
      );
      target.inFlight?.delete(messageId);
      settle(queued || !!result.queued);
      if (result.queued) {
        // It waits after all (a steer to a limited agent, a queue we didn't know of).
        target.items = target.items.filter((i) => i !== item);
        if (!queued) target.outbox = [...(target.outbox ?? []), row];
        if (steer && result.pendingId)
          deferredSteers.set(key(s.host, result.pendingId), result.deferredUntil
            ? `Steer deferred until ${new Date(result.deferredUntil).toLocaleString()} · saved for later`
            : "Steer queued · saved for later");
        await refreshPending(s.host, agentId).catch(() => {});
      }
      target.outbox = target.outbox?.filter((o) => o.id !== messageId);
      await load(s.host, agentId);
    } catch (e) {
      target.inFlight?.delete(messageId);
      settle(undefined);
      if (target.recall === recall) target.recall = undefined;
      // Back in the composer, unless something new was typed meanwhile; the
      // same message sent again keeps its id, in case this one did arrive.
      target.outbox = target.outbox?.filter((o) => o.id !== messageId);
      target.items = target.items.filter((i) => i !== item);
      if (!target.input && !target.images.length && !target.files.length) {
        target.input = text;
        target.images = images;
        target.files = files;
        target.retry = { id: messageId, text, images, files };
        saveDraft(target, true);
      }
      setError(String((e as Error).message));
    }
    redraw();
  }
  // Esc in an empty composer: takes the message just sent back into it, out of
  // the queue or by interrupting the turn it started. Nothing else is stopped.
  async function takeBack() {
    const s = selection;
    const target = c;
    const r = target.recall;
    if (!s?.id || !r) return;
    const status = () => hostsRef.current.find((h) => h.id === s.host)?.agents.find((a) => a.id === s.id)?.status;
    if (!recallable(target, status())) {
      target.recall = undefined;
      showRecallNote(key(s.host, s.id), "Already answered · nothing to take back");
      return;
    }
    target.recall = undefined;
    redraw();
    const restore = () => {
      // Something typed meanwhile wins; the message is out of the queue or stopped either way.
      if (target.input || target.images.length || target.files.length) return;
      target.input = r.text;
      target.images = r.images;
      target.files = r.files;
      saveDraft(target, true);
      redraw();
      requestAnimationFrame(() => {
        const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]');
        if (!box || selected.current?.id !== s.id) return;
        box.focus();
        box.setSelectionRange(box.value.length, box.value.length);
      });
    };
    try {
      setError("");
      // A send still on its way settles first, so the server knows the message.
      const queued = await r.sent;
      if (queued === undefined) return;
      const hidden = (target.hidden ??= new Set());
      if (queued) {
        hidden.add(r.id);
        redraw();
        try {
          const { cancelled } = await rpc.current!.call("agent.cancelPending", { id: s.id, messageId: r.id }, s.host);
          if (cancelled) restore();
          else showRecallNote(key(s.host, s.id), "Already started · use Interrupt to stop it");
        } finally {
          await refreshPending(s.host, s.id).catch(() => {});
          hidden.delete(r.id);
          redraw();
        }
        return;
      }
      // Checked again: the turn may have ended while the send settled.
      if (recallable({ ...target, recall: r }, status()) !== "running") {
        showRecallNote(key(s.host, s.id), "Already answered · nothing to take back");
        return;
      }
      await rpc.current!.call("agent.interrupt", { id: s.id }, s.host);
      // The provider keeps the prompt in its own history; say so instead of hiding it.
      target.items = [...target.items, { kind: "notice", id: `local:recall:${r.id}`, at: new Date().toISOString(),
        text: "Interrupted · the message is back in the composer (the agent's history still has it)" }];
      restore();
    } catch (e) {
      failed(e);
    }
  }
  function showRecallNote(k: string, text: string) {
    clearTimeout(recallNoteTimer.current);
    setRecallNote({ key: k, text });
    recallNoteTimer.current = setTimeout(() => setRecallNote(undefined), RECALL_HINT_MS);
  }
  // Runs a pending-row action; the row shows `note` (or is hidden) until the
  // server's queue confirms. A row that is already gone needs no error.
  function pendingAction(host: string, agentId: string, messageId: string, note: string | null, call: () => Promise<unknown>) {
    const target = chat(key(host, agentId));
    const hidden = (target.hidden ??= new Set());
    const k = key(host, messageId);
    if (note) rowNotes.set(k, note);
    else hidden.add(messageId);
    redraw();
    void (async () => {
      try {
        await call();
      } catch (e) {
        const message = String((e as Error).message);
        if (!/no such pending/i.test(message)) setError(message);
      }
      await refreshPending(host, agentId).catch(() => {});
      hidden.delete(messageId);
      rowNotes.delete(k);
      redraw();
    })();
  }
  if (!token)
    return (
      <main className="login">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            localStorage.setItem("casm.token", entry.trim());
            setToken(entry.trim());
          }}
        >
          <h1>casm</h1>
          <p>Enter a token from this server to connect.</p>
          <input
            aria-label="Server token"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            value={entry}
            onChange={(e) => setEntry(e.target.value)}
            autoFocus
          />
          <button>Connect</button>
          <p>This browser remembers your token. You can also save it as a password in your password manager.</p>
        </form>
      </main>
    );
  return (
    <div className="app">
      {launcher && <Launcher hosts={hosts} models={rowModels} online={online} current={selection} choose={chooseAgent}
        action={(a) => a.kind === "find" ? requestAnimationFrame(openFind) : setLauncherAction(a)} close={() => setLauncher(false)} />}
      {launcherAction && <LauncherDestination target={launcherAction} rpc={rpc.current} online={online} choose={chooseAgent} close={() => setLauncherAction(undefined)}
        created={(host, project) => {
          setHosts(list => list.map(item => item.id === host ? { ...item, projects: [...item.projects.filter(p => p.id !== project.id), project] } : item));
          choose({ host, project: project.id });
        }} />}

      {imagePreview && <FilePreview images={imagePreview.images} index={imagePreview.index} roots={[]} close={() => setImagePreview(undefined)} />}
      {preview && rpc.current && online && <FilePreview key={`${preview.host}\n${preview.path}`} rpc={rpc.current} host={preview.host} path={preview.path}
        roots={previewRoots} close={closePreview} />}
      {mcp && rpc.current && <McpPanel {...mcp} rpc={rpc.current} close={() => { setMcp(undefined); document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.focus(); }} />}
      <aside id="conversation-sidebar" className={sidebar || (!selection && path === "/") ? "open" : ""}
        style={{ "--conversation-sidebar-width": `${sidebarWidth.width}px` } as React.CSSProperties}>
        <header>
          <strong className="brand">
            <span className="brand-glyph" aria-hidden="true" />
            casm
          </strong>
          <button type="button" className="launcher-trigger" aria-label="Open launcher" title="Launcher: Cmd/Ctrl+K" onClick={() => setLauncher(true)}><SearchGlyph /></button>
          {selection && (
            <button type="button" className="mobile icon-button" aria-label="Close" title="Close" onClick={() => showSidebar(false)}>
              <CloseGlyph />
            </button>
          )}
        </header>
        <div className="chat-sidebar-tools">
          <button type="button" aria-pressed={attentionOnly} onClick={() => setAttentionOnly(value => !value)}>Needs attention ({attentionCount})</button>
          <div className="chat-sort-options" role="group" aria-label="Sort conversations">
            {[true, false].map(recentFirst => <button key={String(recentFirst)} type="button" aria-pressed={appearance.recentFirst === recentFirst}
              onClick={() => {
                const next = { ...appearance, recentFirst };
                setAppearance(next);
                writeChatAppearance(localStorage, next);
              }}>{recentFirst ? "Latest message" : "A-Z"}</button>)}
          </div>
          {attentionOnly && <small>{appearance.unreadIndicators ? "Waiting, failed or new activity" : "Waiting or failed"}</small>}
        </div>
        <nav aria-label="Agents">
          {attentionOnly && attentionCount === 0 && <p className="sidebar-empty">No chats need attention.</p>}
          {hosts.map((h) => {
            const state: HostState = !online || h.error ? "offline"
              : h.loading && h.latencyMs === undefined ? "connecting"
              : (h.latencyMs ?? 0) > SLOW_HOST_MS ? "slow" : "online";
            const working = h.agents.filter((a) => a.status !== "idle" && !a.archivedAt).length;
            return (
            <HostSection key={h.id} host={h.id} name={h.name} status={`${hostStateLabel(state)}${working ? ` · ${working} working` : ""}`}
              identity={<HostIdentity name={h.name} state={state} bare />}
              menu={<HostActions host={h.id} name={h.name} state={state} rpc={rpc.current} projects={h.projects}
                  openProject={project => {
                    setHosts(list => list.map(item => item.id === h.id ? { ...item, projects: [...item.projects.filter(p => p.id !== project.id), project] } : item));
                    choose({ host: h.id, project: project.id });
                  }}
                  />}>
              {h.error && <p className="host-error" title={h.error}>{h.error}</p>}
              {!h.error && !h.loading && !h.projects.length && <p className="sidebar-empty">No projects on this host yet.</p>}
              {[...h.projects]
                .sort(
                  (a, b) =>
                    a.sort - b.sort ||
                    a.name.localeCompare(b.name) ||
                    a.id.localeCompare(b.id),
                )
                .map((p) => {
                  const expanded = projectExpanded(collapsed, h.id, p.id, selection);
                  const pinned = !!(selection?.id && selection.host === h.id && selection.project === p.id);
                  const activity = (a: Agent) => agentActivity(a, signals[signalKey(h.serverId ?? h.id, a.id)]?.messageAt);
                  const hierarchy = agentHierarchy(h.agents, p.id, h.serverId, appearance.recentFirst ? activity : null);
                  const attentionIds = attentionOnly
                    ? new Set(hierarchy.filter(({ agent }) => needsAttention(h, agent)).map(({ agent }) => agent.id))
                    : undefined;
                  if (attentionIds?.size === 0) return null;
                  const agents = attentionIds ? filterAgentHierarchy(hierarchy, a => attentionIds.has(a.id)) : hierarchy;
                  const count = attentionIds?.size ?? agents.length;
                  const listKey = projectKey(h.id, p.id);
                  const showAll = fullProjects.has(listKey);
                  let preview = agents;
                  if (expanded && !attentionOnly && agents.length > RECENT_AGENT_COUNT) {
                    const recent = recentProjectAgents(h.agents, p.id, pinned ? selection?.id : undefined, activity);
                    const recentIds = new Set(recent.map(a => a.id));
                    const recentHierarchy = appearance.recentFirst ? hierarchy : agentHierarchy(h.agents, p.id, h.serverId, activity);
                    preview = filterAgentHierarchy(recentHierarchy, a => recentIds.has(a.id));
                  }
                  const hidden = agents.length - preview.length;
                  const rows = showAll || !hidden ? agents : preview;
                  return (
                  <div key={p.id} className="project-group">
                    {/* The whole row folds; + starts a new agent, ⋯ opens the project modal. */}
                    <div data-recent-project={expanded ? listKey : undefined} className={`project-row ${ckey === key(h.id, `new:${p.id}`) ? "selected" : ""}`}>
                    <button className="project-toggle"
                      aria-label={`Toggle ${p.name}`}
                      aria-expanded={expanded}
                      disabled={pinned}
                      title={pinned ? "Current agent's project stays visible" : `${expanded ? "Collapse" : "Expand"} ${p.name}`}
                      onClick={() => toggleProject(h.id, p.id)}>
                      <ChevronGlyph />
                      <span className="project-name">{p.name}</span>
                      {!expanded && count > 0 && <span className="project-count" aria-hidden="true">{count}</span>}
                    </button>
                    <button type="button" className="row-more row-add" disabled={!online}
                      aria-label={`New agent in ${p.name}`} title={online ? "New agent" : offlineNote}
                      onClick={() => choose({ host: h.id, project: p.id })}>
                      <PlusGlyph />
                    </button>
                    <ProjectOptions host={h.id} hostName={h.name} project={p} agents={h.agents}
                      rpc={rpc.current} online={state === "online" || state === "slow"} newAgent={() => choose({ host: h.id, project: p.id })}
                      openAgent={(a) => choose({ host: h.id, project: a.projectId, id: a.id })} />
                    </div>
                    {expanded && !agents.length && <p className="sidebar-empty project-empty">No agents yet</p>}
                    {expanded && rows.map(({ agent: a, depth }) => {
                        const state = chat(key(h.id, a.id));
                        const status =
                          a.status === "idle" &&
                          (state.failed ||
                            state.pending.some((p) => p.reason === "failed"))
                            ? "failed"
                            : a.status;
                        return (
                          <AgentRow key={a.id} agent={a} host={h.id} depth={depth} status={status} online={online && !h.error}
                            selected={selection?.id === a.id && selection.host === h.id}
                            unread={appearance.unreadIndicators && !!signals[signalKey(h.serverId ?? h.id, a.id)]?.unread}
                            models={h.id === selection?.host && a.provider === provider && catalog.models.length ? catalog.models : rowModels[`${h.id}\n${a.provider}`] ?? noModels}
                            onChoose={chooseAgent} />
                        );
                      })}
                    {expanded && hidden > 0 && <button type="button" className="project-show-more" aria-expanded={showAll}
                      onClick={() => showAllAgents(listKey, !showAll)}>
                      {showAll ? "Show recent chats" : "Show " + hidden + " more chats"}
                    </button>}
                  </div>
                  );
                })}
            </HostSection>
            );
          })}
        </nav>
        <footer>
          <span className={online ? "" : "error"} onClick={() => setViewportDebug((v) => !v)}>
            {online ? fresh ? "Connected" : "Syncing…" : "Offline · reconnecting…"}
          </span>
          {viewportDebug && <ViewportDebug close={() => setViewportDebug(false)} />}
          <DeviceSettings appearance={appearance} changeAppearance={value => { writeChatAppearance(localStorage, value); setAppearance(value); }} defaultProvider={defaultProvider} changeDefaultProvider={value => { writeNewChatProvider(localStorage, value); setDefaultProvider(value); }} memory={chatMemory} workView={workView} changeWorkView={(value) => { writeWorkView(localStorage, value); setWorkView(value); }} change={(value) => { writeChatMemory(localStorage, value); setChatMemory(value); }} />
          <SignOut host={hosts.find((h) => !h.id)?.name ?? ""} signOut={() => {
            localStorage.removeItem("casm.token");
            void cache.current?.clear();
            setToken("");
          }} />
        </footer>
      </aside>
      <SidebarResize {...sidebarWidth} />
      <main className={`chat${starting ? " start" : ""}`}>
        <header>
          <button type="button" className="mobile icon-button" aria-label="Agents" title="Agents" onClick={() => showSidebar(true)}>
            <span className="menu-glyph" aria-hidden="true" />
          </button>
          <div>
            <strong>
              {agent?.name ?? project?.name ?? "Select a project"}
            </strong>
            <small className="chat-model" title={agent ? sessionModel.sessionTitle : undefined}>
              {agent
                ? <><ProviderIcon provider={agent.provider} /> <span className="chat-model-label">{sessionModel.sessionLabel}</span> <AgentActivity agent={agent} status={agent.status === "idle" && (c.failed || c.pending.some(p => p.reason === "failed")) ? "failed" : agent.status} online={online} unread={appearance.unreadIndicators && !!signals[signalKey(host!.serverId ?? host!.id, agent.id)]?.unread} announce /></>
                : project
                  ? "New agent"
                  : "Choose a project to start a conversation"}
            </small>
          </div>
          {agent && <ChatOptions key={agent.id} agent={agent} rpc={rpc.current} host={host!.id} online={online && !host?.error} archived={() => choose({ host: host!.id, project: agent.projectId })} />}
          {agent && <button type="button" className="find-trigger" aria-label="Find in chat" aria-pressed={!!finding} title={`Find in chat: ${mac ? "⌘" : "Ctrl+"}F`}
            onClick={() => finding ? closeFind() : openFind()}><FindGlyph /></button>}
          <button type="button" className="launcher-trigger" aria-label="Open launcher" title="Launcher: Cmd/Ctrl+K" onClick={() => setLauncher(true)}><SearchGlyph /></button>
          {!online && <span className="error">Offline</span>}
        </header>
        <ConnectionBanner online={online} fresh={fresh} checking={checking} networkOffline={networkOffline}
          connected={everOnline.current} savedAt={c.cachedAt ?? savedAt} />
        {online && fresh && waitingAgents(hosts).length > 0 && (
          <section className="attention-banner" aria-label="Conversations needing your decision" aria-live="polite">
            <strong>Needs your decision</strong>
            {waitingAgents(hosts).map(a => (
              <button key={key(a.host, a.id)} type="button" onClick={() => {
                choose(a);
                void run(() => load(a.host, a.id, true));
              }}>Open request: {a.name} ({a.hostName})</button>
            ))}
          </section>
        )}
        {error && (
          <div role="alert" className="error banner">
            {error}
            <button onClick={() => setError("")}>Dismiss</button>
          </div>
        )}
        <div className="transcript">
          {routeError && (
            <div role="alert" className="empty">
              {routeError}
            </div>
          )}
          {!hosts.length && path !== "/" && (
            <div className="empty">Loading view…</div>
          )}
          {selection?.id && !online && !c.items.length && c.cacheRead ? (
            <div className="empty offline-missing">
              <strong>Not available offline</strong>
              <p>This conversation was not saved on this device. It loads when the connection is back.</p>
            </div>
          ) : starting ? <NewAgentWelcome project={project} host={host!.name} /> : selection && (
            <ImagePreviewContext.Provider value={setImagePreview}><FileLinksContext.Provider value={fileLinks}>
            <CasmAgentsContext.Provider value={casmAgents}>
            <Transcript
              workView={workView}
              read={markCurrentRead}
              key={`${ckey}:${workView}`}
              ckey={ckey}
              pillRow={pillRow}
              pills={(online && agent?.status === "running") || rows.length > 0}
              find={finding?.state}
              history={(before, limit) => rpc.current!.call("agent.history", { id: selection.id!, before, limit }, selection.host)
                .then((page) => ({ ...page, items: page.items.map(hold) }))}
              older={() =>
                run(async () => {
                  if (!selection.id || c.loading || !c.start) return;
                  c.loading = true;
                  try {
                    const page = await rpc.current!.call(
                      "agent.history",
                      { id: selection.id, before: c.start, limit: 100 },
                      selection.host,
                    );
                    const known = new Set(c.items.map((x) => x.id));
                    c.items = [
                      ...page.items.filter((i) => !known.has(i.id)).map(hold),
                      ...c.items,
                    ];
                    c.start = page.start;
                    redraw();
                  } finally {
                    c.loading = false;
                  }
                })
              }
            />
            </CasmAgentsContext.Provider>
            </FileLinksContext.Provider></ImagePreviewContext.Provider>
          )}
          {finding && selection?.id && <FindBar key={ckey} focusKey={finding.focus} close={closeFind}
            search={(query, kinds) => rpc.current!.call("agent.find", { id: selection.id!, query, kinds: kinds && [...kinds] }, selection.host)}
            change={(state) => setFind((f) => f && f.key === ckey ? { ...f, state } : f)} />}
          <div ref={setPillRow} className="pill-row chat-column" />
        </div>
        {selection && project && (
          <>
            <div className="pending" aria-label="Pending requests">
              {c.permissions.map((p) => (
                <div className="entry" key={p.id}><div className="card">
                  <strong>{p.title ?? `Permission: ${p.toolName}`}</strong>
                  <pre>{JSON.stringify(p.input, null, 2)}</pre>
                  {(
                    [
                      "allow",
                      ...(p.canAlwaysAllow ? ["allowAlways"] : []),
                      "deny",
                    ] as const
                  ).map((d) => (
                    <button
                      key={d}
                      disabled={!online}
                      title={online ? undefined : offlineNote}
                      onClick={() =>
                        void run(() =>
                          rpc.current!.call(
                            "agent.respondPermission",
                            {
                              id: selection.id!,
                              requestId: p.id,
                              decision: d as "allow" | "allowAlways" | "deny",
                            },
                            selection.host,
                          ),
                        )
                      }
                    >
                      {d === "allow"
                        ? "Allow"
                        : d === "deny"
                          ? "Deny"
                          : "Always allow"}
                    </button>
                  ))}
                </div>{p.at && <EntryTime start={Date.parse(p.at)} />}</div>
              ))}
              {c.questions.map((q) => (
                <div className="entry" key={q.id}><Question
                  request={q}
                  disabled={!online}
                  answer={(answers) =>
                    void run(() =>
                      rpc.current!.call(
                        "agent.answerQuestion",
                        { id: selection.id!, requestId: q.id, answers },
                        selection.host,
                      ),
                    )
                  }
                />{q.at && <EntryTime start={Date.parse(q.at)} />}</div>
              ))}
            </div>
            <PendingQueue key={key(selection.host, selection.id ?? "new")} agentKey={key(selection.host, selection.id ?? "new")} messages={rows} row={pillRow}
              status={<ChatWorking running={online && agent?.status === "running"} />}>
              <PendingRows
                rows={rows}
                unconfirmed={new Set((c.outbox ?? []).filter((o) => !c.pending.some((p) => p.id === o.id)).map((o) => o.id))}
                online={online}
                labels={new Map(rows.flatMap((p) => {
                  const note = rowNotes.get(key(selection.host, p.id)) ?? deferredSteers.get(key(selection.host, p.id));
                  return note ? [[p.id, note] as const] : [];
                }))}
                actions={{
                  sendNow: (p) => pendingAction(selection.host, selection.id!, p.id, null, () =>
                    rpc.current!.call("agent.steerPending", { id: selection.id!, messageId: p.id }, selection.host)),
                  retry: (p) => pendingAction(selection.host, selection.id!, p.id, "Retrying…", () =>
                    rpc.current!.call("agent.retryPending", { id: selection.id!, messageId: p.id }, selection.host)),
                  cancel: (p) => pendingAction(selection.host, selection.id!, p.id, null, () =>
                    rpc.current!.call("agent.cancelPending", { id: selection.id!, messageId: p.id }, selection.host)),
                  edit: (p, text) => {
                    c.pending = c.pending.map((x) => (x.id === p.id ? { ...x, text } : x));
                    pendingAction(selection.host, selection.id!, p.id, "Saving…", () =>
                      rpc.current!.call("agent.editPending", { id: selection.id!, messageId: p.id, text }, selection.host).catch((e) => {
                        throw /no such pending/i.test(String(e.message)) ? new Error("That message was sent before the edit was saved.") : e;
                      }));
                  },
                }}
              />
            </PendingQueue>
            <form
              className={`composer chat-column${dropping ? " dropping" : ""}`}
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes("Files")) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = online ? "copy" : "none";
                setDropping(true);
              }}
              onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false); }}
              onDrop={(e) => {
                setDropping(false);
                const files = droppedFiles(e.dataTransfer);
                if (!e.dataTransfer.types.includes("Files")) return;
                e.preventDefault();
                void attachFiles(files);
              }}
            >
              {slash.palette}
              <ComposerPickers provider={provider} fixedProvider={!!agent} catalog={catalog}
                model={model} configuredModel={agent?.config.model} effectiveModel={agent?.effectiveModel} mode={mode} effort={effort}
                setProvider={value => { setProvider(value); setModel(""); setMode(""); setEffort(""); }}
                setModel={value => { setModel(value); setEffort(""); }} setMode={setMode} setEffort={setEffort} />
              {c.images.length > 0 && <Images images={c.images} remove={(index) => {
                c.images = c.images.filter((_, i) => i !== index);
                saveDraft(c);
                redraw();
              }} />}
              {c.files.length > 0 && <FileChips attachments={c.files.map(draftAttachment)} remove={(index) => {
                c.files = c.files.filter((_, i) => i !== index);
                saveDraft(c);
                redraw();
              }} />}
              <textarea
                {...slash.inputProps}
                aria-label="Message"
                placeholder={starting ? `What should the agent do in ${project.name}?` : "Message agent…"}
                value={c.input}
                onChange={(e) => {
                  c.input = e.target.value;
                  saveDraft(c);
                  redraw();
                }}
                onPaste={(e) => {
                  const files = droppedFiles(e.clipboardData);
                  if (!files.length) return;
                  e.preventDefault();
                  const target = c;
                  const text = e.clipboardData.getData("text/plain");
                  if (text) {
                    const { selectionStart, selectionEnd } = e.currentTarget;
                    target.input = target.input.slice(0, selectionStart) + text + target.input.slice(selectionEnd);
                    saveDraft(target);
                    redraw();
                  }
                  void attachFiles(files, target);
                }}
                onKeyDown={(e) => {
                  if (slash.onKeyDown(e)) return;
                  // Enter by mistake: Esc takes the message back (the composer must be empty).
                  if (e.key === "Escape" && !e.nativeEvent.isComposing && c.recall && !c.input && !c.images.length && !c.files.length) {
                    e.preventDefault();
                    void takeBack();
                    return;
                  }
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    // Touch keyboards have no Shift+Enter: Return adds a line, Send sends.
                    !coarsePointer.matches &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    // Enter queues behind a running turn; Cmd/Ctrl+Enter steers into it.
                    void send(busy && (e.metaKey || e.ctrlKey));
                  }
                }}
              />
              <div className="actions">
                <button type="button" className="attach" aria-label="Attach files" disabled={!online || attaching > 0} aria-busy={attaching > 0}
                  title={online ? "Attach images or files (you can also paste or drop them). Files are saved in the project folder" : offlineNote} onClick={() => fileInput.current?.click()}>
                  <AttachGlyph />
                </button>
                <input ref={fileInput} type="file" multiple hidden aria-hidden="true" tabIndex={-1}
                  onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; void attachFiles(files); }} />
                <small className="send-hint">
                  {recallHint && <span className="recall-hint" key={recallHint.key} role="status">{recallHint.text} · </span>}
                  {uploading ? uploading : attaching > 0 ? "Preparing image…" : !online ? "Offline · your draft is kept on this device and can be sent after reconnecting" : busy
                    ? <>Enter to queue · <kbd>{mac ? "⌘" : "Ctrl"}+Enter</kbd> to steer · Shift+Enter for newline</>
                    : primary === "queue"
                      ? "Enter to queue after the waiting messages · Shift+Enter for newline"
                      : "Enter to send · Shift+Enter for newline"}
                </small>
                {busy && (
                  <>
                    <button
                      type="button"
                      className="interrupt"
                      disabled={!online}
                      title={online ? undefined : offlineNote}
                      onClick={() =>
                        void run(() =>
                          rpc.current!.call(
                            "agent.interrupt",
                            { id: agent.id },
                            selection.host,
                          ),
                        )
                      }
                    >
                      Interrupt
                    </button>
                    <button
                      type="button"
                      className="steer"
                      disabled={!online || (!c.input.trim() && !c.images.length && !c.files.length) || creating || attaching > 0}
                      title={online ? `Send into the running turn (${mac ? "⌘" : "Ctrl"}+Enter)` : offlineNote}
                      onClick={() => void send(true)}
                    >
                      Steer
                    </button>
                  </>
                )}
                <button
                  className={primary === "queue" ? "queue" : "send"}
                  title={!online ? offlineNote : primary === "queue" ? "Send after the running turn and the waiting messages (Enter)" : "Send (Enter)"}
                  disabled={!online || (!c.input.trim() && !c.images.length && !c.files.length) || creating || attaching > 0}
                >
                  {primary === "queue" ? "Queue" : "Send"}
                </button>
              </div>
            </form>
            {starting && <NewAgentKeys mac={mac} />}
          </>
        )}
      </main>
    </div>
  );
}
type TranscriptContext = {
  start: number;
  loading: boolean;
  empty: boolean;
  older: () => Promise<void>;
  // Working or queue pills float over the end: leave room for them.
  pills: boolean;
  // Showing a window of older history (find-window.ts): it pages newer too.
  newer?: () => void;
};
function TranscriptHeader({ context }: { context?: TranscriptContext }) {
  if (!context) return null;
  return context.start > 0 ? (
    <button className="older" onClick={() => void context.older()}>
      Load older messages
    </button>
  ) : context.empty ? (
    <div className="empty">
      {context.loading ? "Loading…" : "Start a conversation"}
    </div>
  ) : null;
}
// Room at the end so the last line scrolls clear of the composer's overlap and the pill row.
const TranscriptEnd = ({ context }: { context?: TranscriptContext }) => <>
  {context?.newer && <button className="older newer" onClick={context.newer}>Load newer messages</button>}
  <div className={context?.pills ? "transcript-end pills" : "transcript-end"} aria-hidden="true" />
</>;
const transcriptComponents = { Header: TranscriptHeader, Footer: TranscriptEnd };
// `earlier`: before a /restart divider, so not in the agent's context.
function Entry({ item, time, expansion, earlier }: { item: Item; time?: ToolTime; expansion: Record<string, boolean>; earlier?: boolean }) {
  const when = entryTimes(item, time);
  return <div className={earlier ? "entry earlier" : "entry"} data-item-id={item.id}>
    <Row item={item} time={time} expansion={expansion} />
    {when && <EntryTime start={when.start} end={when.end} />}
  </div>;
}
function Transcript({
  read,
  workView,
  ckey,
  older,
  pillRow,
  pills,
  find,
  history,
}: {
  read: () => void;
  workView: WorkView;
  ckey: string;
  older: () => Promise<void>;
  pillRow: HTMLElement | null;
  pills: boolean;
  find?: FindState;
  history: (before: number, limit: number) => Promise<{ items: Item[]; start: number }>;
}) {
  const c = chat(ckey);

  const ref = useRef<VirtuosoHandle>(null);
  const [bottom, setBottom] = useState(true);
  const following = useRef(c.atBottom ?? true);
  const items: Item[] = [
    ...c.items,
    ...(c.reasoning
      ? [
          {
            kind: "reasoning" as const,
            id: "draft-reasoning",
            text: c.reasoning,
          },
        ]
      : []),
    ...(c.draft
      ? [{ kind: "assistant" as const, id: "draft-assistant", text: c.draft }]
      : []),
  ];
  const isRestart = (i: Item) => i.kind === "notice" && !!i.restart;
  // The latest /restart divider's place in the history.
  const restartAt = c.items.some(isRestart) ? c.start + c.items.findLastIndex(isRestart)
    : c.window?.items.some(isRestart) ? c.window.start + c.window.items.findLastIndex(isRestart) : -1;
  // A pending-strip resize must keep a reader who was at the end at the end.
  useLayoutEffect(() => {
    // Checked again in the frame: a scroll-up in between wins.
    if (following.current)
      requestAnimationFrame(() => {
        if (following.current) ref.current?.scrollToIndex({ index: "LAST" });
      });
  }, [visiblePending(c).length, c.permissions.length, c.questions.length, pills]);
  // Virtuoso lands short of the end when items measure taller than estimated
  // (opening a long history, a reply that wraps, a shrinking composer), and
  // its followOutput only follows from the exact bottom. While following and
  // near the end, pin the true end on every growth or append; a reader who
  // scrolled away stays put.
  const nearEnd = useRef(true);
  // Until the true end has been reached once (Virtuoso opens a long history
  // hundreds of pixels short), "near" means within a screen; after that only
  // Virtuoso's estimate jitter counts, so a reader moved up by a script, focus
  // or find-in-page is not pulled back.
  const reached = useRef(false);
  const scroller = useRef<HTMLElement | null>(null);
  // scrollTop as of the last scroll event or pin.
  const lastTop = useRef(0);
  const away = (el: HTMLElement) => {
    // A jump up whose scroll event has not arrived yet (scrollTo, focus,
    // find-in-page): content shrinking clamps to the end and appends never
    // move scrollTop up, so neither looks like this. Virtuoso's own size
    // corrections move it a few pixels while rows below grow, which is not one.
    if (el.scrollTop < lastTop.current - 80 && el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight) nearEnd.current = false;
    return !nearEnd.current;
  };
  const pin = (el: HTMLElement) => { el.scrollTop = el.scrollHeight; lastTop.current = el.scrollTop; };
  const stick = () => {
    const el = scroller.current;
    if (!following.current || !el || away(el)) return;
    pin(el);
    // Virtuoso may re-apply its estimate in the same frame; settle once more.
    requestAnimationFrame(() => {
      if (following.current && !away(el) && el.scrollHeight - el.scrollTop - el.clientHeight > 0.5) pin(el);
    });
  };
  const box = useRef<HTMLDivElement>(null);
  const swipe = useRef<ReturnType<typeof swipeTimes>>(undefined);
  const resized = useRef<ResizeObserver>(undefined);
  useEffect(() => {
    if (!box.current) return;
    // Watch the rendered rows themselves: Virtuoso follows by its estimate,
    // then rows measure taller (or grow: Thinking, tool output, a streamed
    // reply) without another scroll. The box covers a shrinking viewport.
    // A classic scrollbar narrows the rows; the bottom area leaves out the same
    // width so the composer lines up with them (overlay scrollbars measure 0).
    const chatEl = box.current.closest<HTMLElement>(".chat");
    const gutter = () => {
      const el = scroller.current;
      chatEl?.style.setProperty("--chat-scrollbar", `${el ? el.offsetWidth - el.clientWidth : 0}px`);
      // Entry times need about 80px left of the column; else they go inside it.
      const column = el?.querySelector(".item")?.getBoundingClientRect().width;
      if (el && chatEl && column) chatEl.dataset.gutter = (el.clientWidth - column) / 2 >= 80 ? "wide" : "narrow";
    };
    const observer = (resized.current = new ResizeObserver(() => { gutter(); stick(); }));
    observer.observe(box.current);
    // Virtuoso's own follow lands on its estimate, a little short of the end.
    // Where the last scroll left the reader: appends never scroll, so they
    // keep it; a scroll-up or a jump elsewhere clears it.
    const settle = () => {
      const el = scroller.current;
      if (!el) return;
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      const up = lastTop.current - el.scrollTop;
      lastTop.current = el.scrollTop;
      if (gap <= 1) reached.current = true;
      // Rows below growing widen the gap without the reader moving; only a
      // move up leaves the end.
      nearEnd.current = gap < (reached.current ? 80 : el.clientHeight) || (nearEnd.current && up < 80);
      if (nearEnd.current) stick();
      // Virtuoso reports only changes of its at-bottom state, so a reader who
      // leaves a view that never counted as at the bottom would get no Latest.
      else if (!following.current) setBottom(false);
    };
    const el = scroller.current;
    // Capture on the wrapper runs before Virtuoso's own scroll handler, so
    // nearEnd is current before its re-render mutates the rows below.
    box.current.addEventListener("scroll", settle, { capture: true, passive: true });
    // Some re-layouts (a streamed row replaced by its final item, rows above
    // resizing) change no observed box and fire no scroll; any DOM change does.
    const mutated = new MutationObserver(() => stick());
    if (el) mutated.observe(el, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["style"] });
    const wrapper = box.current;
    const times = (swipe.current = swipeTimes(wrapper));
    return () => {
      times.stop();
      observer.disconnect(); mutated.disconnect(); wrapper.removeEventListener("scroll", settle, { capture: true });
      chatEl?.style.removeProperty("--chat-scrollbar");
      delete chatEl?.dataset.gutter;
    };
  }, []);
  useEffect(() => {
    // Virtuoso may swap its list element (empty → rows); observing twice is a no-op.
    const list = box.current?.querySelector("[data-testid=virtuoso-item-list]");
    if (list) resized.current?.observe(list, { box: "border-box" });
    requestAnimationFrame(stick);
  }, [items.length]);
  // Find in chat. A match outside what is loaded shows a window of history
  // around it, under its own Virtuoso (`view` remounts it at the match).
  const [view, setView] = useState(0);
  const [scrollerEl, setScrollerEl] = useState<HTMLElement | null>(null);
  useFindHighlights(scrollerEl, find);
  const shown = c.window?.items ?? items;
  const shownStart = c.window?.start ?? c.start;
  const visibleRows = transcriptRows(shown, workView);
  const anchor = useRef<RowAnchor>(undefined);
  const anchored = anchorRows(visibleRows, shownStart, anchor.current);
  anchor.current = anchored;
  const opening = useRef<number>(undefined);
  const paging = useRef(false);
  const target = find?.target;
  useEffect(() => {
    if (!target || !find) return;
    const seq = target.seq;
    const live = () => find.target?.seq === seq && targetSeq.current === seq;
    targetSeq.current = seq;
    // Reading matches is not following the end.
    following.current = false;
    nearEnd.current = false;
    void (async () => {
      const { match } = target;
      let at = shownIndex(c, match.itemId, match.index);
      let remount = false;
      if (at < 0 && c.window && match.index >= c.start) {
        // Back in the live transcript.
        c.window = undefined;
        at = shownIndex(c, match.itemId, match.index);
        remount = true;
      } else if (at < 0) {
        const { before, limit } = pageAround(match.index);
        const page = await history(before, limit);
        if (!live()) return;
        remount = showPage(c, page) === "window";
        at = shownIndex(c, match.itemId, match.index);
        if (!remount) render((n) => n + 1);
      }
      if (at < 0) return;
      if (remount) {
        opening.current = rowAt(transcriptRows(c.window?.items ?? items, workView), at);
        setView((v) => v + 1);
      } else ref.current?.scrollToIndex({ index: rowAt(transcriptRows(c.window?.items ?? items, workView), at), align: "center" });
      await revealMatch(() => scroller.current, target, findPattern(find.query), live);
    })().catch(() => {});
  }, [target?.seq]);
  const targetSeq = useRef(0);
  const [, render] = useState(0);
  const page = async (direction: "older" | "newer") => {
    const w = c.window;
    if (!w || paging.current) return;
    paging.current = true;
    try {
      const end = w.start + w.items.length;
      const p = direction === "older" ? await history(w.start, WINDOW_PAGE) : await history(end + WINDOW_PAGE, WINDOW_PAGE);
      if (c.window !== w) return;
      if (direction === "older") windowOlder(c, p); else windowNewer(c, p);
      render((n) => n + 1);
    } finally {
      paging.current = false;
    }
  };
  const first = anchored.first;
  return (
    <div
      ref={box}
      className="transcript-box"
      style={{ height: "100%", position: "relative" }}
      onWheelCapture={(e) => {
        if (e.deltaY < 0) following.current = false;
      }}
      onTouchMoveCapture={() => {
        // A sideways swipe revealing times doesn't scroll.
        if (!swipe.current?.swiping()) following.current = false;
      }}
      onKeyDownCapture={(e) => {
        if (["ArrowUp", "PageUp", "Home"].includes(e.key))
          following.current = false;
      }}
      onPointerDownCapture={(e) => {
        if ((e.target as HTMLElement).hasAttribute("data-virtuoso-scroller"))
          following.current = false;
      }}
    >
      <Virtuoso
        key={view}
        ref={ref}
        data={visibleRows}
        firstItemIndex={first}
        initialTopMostItemIndex={
          opening.current !== undefined
            ? { index: opening.current, align: "center" }
            : c.scroll !== undefined
            ? { index: first + rowAt(visibleRows, c.scroll - 100000 - shownStart) }
            : { index: "LAST" }
        }
        computeItemKey={(_, i) => i.id}
        // Rows above the viewport mount at an estimated height, then Virtuoso
        // corrects the scroll once they measure. Measuring in the same frame
        // and keeping a wide band of rows rendered (re-rendered only once
        // used up) keeps that correction from mounting more rows before
        // paint, which would show a frame shifted by their misestimate.
        skipAnimationFrameInResizeObserver
        overscan={{ main: 1200, reverse: 1200 }}
        defaultItemHeight={120}
        followOutput={() => (following.current && !c.window ? "auto" : false)}
        totalListHeightChanged={stick}
        scrollerRef={(el) => { scroller.current = el as HTMLElement | null; setScrollerEl(el as HTMLElement | null); }}
        atBottomStateChange={(v) => {
          // The end of a window of older history is not the live end.
          if (c.window) v = false;
          if (v) following.current = true;
          setBottom(v);
          c.atBottom = v;
          if (v) read();
        }}
        rangeChanged={(r) => {
          c.scroll = 100000 + shownStart + (visibleRows[r.startIndex - first]?.start ?? 0);
        }}
        startReached={() => {
          if (c.window) { if (c.window.start > 0) void page("older"); }
          else if (c.loaded && c.start > 0) void older();
        }}
        endReached={() => { if (c.window) void page("newer"); }}
        itemContent={(_, row) => {
          const expansion = (c.expanded ??= {});
          const entries = row.items.map((item, index) => <Entry key={item.id} item={item} time={c.toolTimes?.[item.id]} expansion={expansion} earlier={shownStart + row.start + index < restartAt} />);
          return row.work
            ? <WorkDetails id={row.id} items={row.items} expansion={expansion}
                reveal={find?.target && row.items.some((item) => item.id === find.target!.match.itemId) ? find.target.seq : undefined}>{entries}</WorkDetails>
            : entries;
        }}
        context={{
          start: shownStart,
          loading: c.loading,
          empty: !shown.length,
          older: c.window ? () => page("older") : older,
          pills,
          newer: c.window ? () => void page("newer") : undefined,
        }}
        components={transcriptComponents}
      />
      {/* Only after the reader scrolled up, never while following lags a growing end. */}
      {(c.window || (!bottom && !following.current)) && pillRow && createPortal(
        <button
          type="button"
          className="latest"
          onClick={() => {
            if (c.window) {
              c.window = undefined;
              opening.current = undefined;
              c.scroll = undefined;
              setView((v) => v + 1);
            }
            following.current = true;
            nearEnd.current = true;
            ref.current?.scrollToIndex({ index: "LAST", align: "end" });
            requestAnimationFrame(stick);
            setBottom(true);
          }}
        >
          <span className="latest-pill">Latest ↓</span>
        </button>,
        pillRow,
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
