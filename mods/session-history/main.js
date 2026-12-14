// Collapsible "History" panel above Settings in Herdr's left sidebar,
// plus an inline fullscreen "History" view in work-stack (matching Tasks / herdr-kanban).
// Tracks recently closed herdr-app / herdr-core terminal & agent sessions,
// and resumes them in a new tab on click.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  agents,
  panes,
  spaces,
  terminals,
  focused,
  home,
  hc,
  exec,
  readTextFile,
  run,
  theme,
  props,
  window,
  layout,
  shared,
  setShared,
  openOverlay,
  closeOverlay,
  notify,
  nextCommand,
  checking,
} from "herdr";

import { normalizeAgentKey, extractAlmaSession, buildLaunchArgs, formatDisplayResumeCommand } from "./resume.js";
import {
  SHARED_STORE,
  STORAGE_HISTORY,
  STORAGE_PARSED,
  STORAGE_DISMISSED,
  STORAGE_LIVE,
  STORAGE_UI,
  MAX_HISTORY_AGE_MS,
  getAgentMeta,
  loadJson,
  saveJson,
  formatDuration,
  formatCwd,
  folderBasename,
  loadLocalAgentTitles,
  fetchCoreTerminals,
  enrichFinishedTerminals,
  buildMergedHistory,
} from "./sessions.js";

const BLOCK_ID = "history";
const WORK_STACK_ID = "work-stack";
const WORK_BODY_ID = "work-body";
const HISTORY_VIEW_ID = "history-view";

const COLLAPSED_HEIGHT = 37;
const MAX_EXPANDED_HEIGHT = 268;
const ROW_HEIGHT = 46;
const SHARED_PENDING_TAB = "sessionHistory.pendingTab";
const SHARED_OVERLAY_OPEN = "sessionHistory.overlayOpen";
const SHARED_FULL_OVERLAY_OPEN = "sessionHistory.fullOverlayOpen";
const SHARED_FULL_CLOSE_SEQ = "sessionHistory.fullCloseSeq";
const STORAGE_FULL_UI = "herdr.sessionHistory.fullUi.v1";

const FULL_WIDTHS = [
  { key: "narrow", label: "窄", px: 260, boxW: 5 },
  { key: "medium", label: "中", px: 350, boxW: 8 },
  { key: "wide", label: "宽", px: 0, boxW: 11 }, // 0 => flex_1().min_w(420)
];

function focusSignature() {
  const f = focused();
  if (!f) return "";
  return `${f.space ?? ""}|${f.tab ?? ""}|${f.pane ?? ""}|${f.agent ?? ""}`;
}

// Track active workspace space + tab from spaces() rather than transient pane focus,
// so focusing the fullscreen view or search input never falsely triggers auto-close.
function activeNavSignature() {
  const sp = spaces().find((s) => s.active);
  const tab = sp?.tabs?.find((t) => t.active);
  return `${sp?.id ?? ""}|${tab?.id ?? ""}`;
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

const isSidebarNarrow = () => (findNode(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function hasWorkStack(root = layout()) {
  const stack = findNode(root, WORK_STACK_ID);
  return Boolean(stack && Array.isArray(stack.children) && stack.children.some((c) => c?.id === HISTORY_VIEW_ID));
}

function isInlineFullActive(root = layout()) {
  const stack = findNode(root, WORK_STACK_ID);
  return stack?.active === HISTORY_VIEW_ID;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function normalizeSharedStore(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    rev: Number(src.rev) || 0,
    items: Array.isArray(src.items) ? [...src.items] : [],
    dismissed: Array.isArray(src.dismissed) ? [...src.dismissed] : [],
    live: isPlainObject(src.live) ? { ...src.live } : {},
    parsed: isPlainObject(src.parsed) ? { ...src.parsed } : {},
  };
}

function sharedStorePayload(store) {
  const n = normalizeSharedStore(store);
  return {
    items: n.items,
    dismissed: n.dismissed,
    live: n.live,
    parsed: n.parsed,
  };
}

function readSharedStore(allowLegacyLocalMigration = false) {
  const current = shared(SHARED_STORE);
  if (isPlainObject(current)) {
    return normalizeSharedStore(current);
  }
  if (allowLegacyLocalMigration) {
    return normalizeSharedStore({
      items: loadJson(STORAGE_HISTORY, []),
      dismissed: loadJson(STORAGE_DISMISSED, []),
      live: loadJson(STORAGE_LIVE, {}),
      parsed: loadJson(STORAGE_PARSED, {}),
    });
  }
  return normalizeSharedStore(null);
}

function writeSharedStore(nextStore) {
  if (checking()) return false;
  const payload = sharedStorePayload(nextStore);
  const current = shared(SHARED_STORE);
  if (isPlainObject(current) && JSON.stringify(sharedStorePayload(current)) === JSON.stringify(payload)) {
    return false;
  }
  const nextRev = (isPlainObject(current) ? Number(current.rev) || 0 : 0) + 1;
  setShared(SHARED_STORE, { rev: nextRev, ...payload });
  return true;
}

function mergeLiveEntry(base, incoming) {
  if (!isPlainObject(base)) return isPlainObject(incoming) ? { ...incoming } : null;
  if (!isPlainObject(incoming)) return { ...base };
  const baseStart = Number(base.startedAt) || 0;
  const incStart = Number(incoming.startedAt) || 0;
  const startedAt =
    baseStart > 0 && incStart > 0 ? Math.min(baseStart, incStart) : baseStart || incStart || 0;
  const lastSeenAt = Math.max(Number(base.lastSeenAt) || 0, Number(incoming.lastSeenAt) || 0);
  return {
    address: incoming.address || base.address || "",
    agent: incoming.agent || base.agent || null,
    wasAgent: Boolean(base.wasAgent || incoming.wasAgent),
    sessionId: incoming.sessionId || base.sessionId || null,
    resumeCmd: incoming.resumeCmd || base.resumeCmd || null,
    parsedTitle: incoming.parsedTitle || base.parsedTitle || "",
    cwd: incoming.cwd || base.cwd || "",
    spaceName: incoming.spaceName || base.spaceName || "",
    tabName: incoming.tabName || base.tabName || "",
    paneName: incoming.paneName || base.paneName || "",
    title: incoming.title || base.title || "",
    where: incoming.where || base.where || "",
    startedAt,
    lastSeenAt,
  };
}

function trimParsedCache(parsedMap, maxEntries = 240) {
  const next = isPlainObject(parsedMap) ? { ...parsedMap } : {};
  const keys = Object.keys(next);
  if (keys.length > maxEntries) {
    keys
      .sort((a, b) => (next[a]?.checkedAt || 0) - (next[b]?.checkedAt || 0))
      .slice(0, keys.length - maxEntries)
      .forEach((k) => delete next[k]);
  }
  return next;
}

function trimLiveCache(liveMap, maxEntries = 200) {
  const next = isPlainObject(liveMap) ? { ...liveMap } : {};
  const entries = Object.entries(next);
  if (entries.length > maxEntries) {
    entries
      .sort((a, b) => (a[1]?.lastSeenAt || 0) - (b[1]?.lastSeenAt || 0))
      .slice(0, entries.length - maxEntries)
      .forEach(([k]) => delete next[k]);
  }
  return next;
}

function renderProgramIcon(meta, size, color) {
  if (!meta?.icon) return null;
  return meta.tint
    ? svg(meta.icon).size(size).flex_none().text_color(color)
    : image(meta.icon).w(size).h(size).flex_none();
}

function formatFullCwd(cwd, homeDir) {
  if (!cwd) return "";
  let display = cwd;
  if (homeDir) {
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
    const normHome = homeDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normCwd.toLowerCase() === normHome.toLowerCase()) return "~";
    if (normCwd.toLowerCase().startsWith(normHome.toLowerCase() + "/")) {
      display = "~" + normCwd.slice(normHome.length);
    }
  }
  if (/^[A-Za-z]:[\\/]/.test(display)) {
    display = display.replace(/\//g, "\\").replace(/\\+$/, "");
    if (/^[A-Za-z]:$/.test(display)) display += "\\";
  }
  return display;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatExactTime(ts, now) {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const nowDate = new Date(now);
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfYesterday = startOfToday - 86400000;
  if (ts >= startOfToday) return hhmm;
  if (ts >= startOfYesterday) return `昨天 ${hhmm}`;
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (d.getFullYear() === nowDate.getFullYear()) return `${md} ${hhmm}`;
  return `${d.getFullYear()}-${md} ${hhmm}`;
}

function normalizeDirGroupKey(cwd, homeDir) {
  const display = formatFullCwd(cwd, homeDir);
  if (!display) return "__unknown__";
  return display.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() || "__unknown__";
}

function compareLex(a, b) {
  const x = String(a ?? "").toLowerCase();
  const y = String(b ?? "").toLowerCase();
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

function groupHistoryByDirectory(items, homeDir) {
  const byDir = new Map();

  for (const item of items) {
    const key = normalizeDirGroupKey(item.cwd, homeDir);
    let group = byDir.get(key);
    if (!group) {
      const displayDir = formatFullCwd(item.cwd, homeDir);
      const isUnknown = key === "__unknown__";
      const name = isUnknown ? "未记录目录" : (displayDir === "~" ? "~" : folderBasename(displayDir) || displayDir);
      const subPath = isUnknown ? "未记录路径" : (displayDir === "~" ? (homeDir || "~") : displayDir);
      group = {
        key,
        name,
        displayDir: isUnknown ? "" : displayDir,
        subPath,
        isUnknown,
        items: [],
      };
      byDir.set(key, group);
    }
    group.items.push(item);
  }

  const groups = [...byDir.values()];
  for (const g of groups) {
    g.items.sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  }

  groups.sort((a, b) => {
    if (a.isUnknown !== b.isUnknown) return a.isUnknown ? 1 : -1;
    const aHome = a.name === "~";
    const bHome = b.name === "~";
    if (aHome !== bHome) return aHome ? -1 : 1;
    const byName = compareLex(a.name, b.name);
    if (byName !== 0) return byName;
    return compareLex(a.displayDir, b.displayDir);
  });

  return groups;
}

function copyTextToClipboard(text, platform) {
  if (!text) return;
  if (platform === "windows") {
    exec("powershell", ["-NoProfile", "-Command", "Set-Clipboard -Value $args[0]", text]).catch(() => {});
  } else if (platform === "macos") {
    exec("sh", ["-c", `printf '%s' "$1" | pbcopy`, "_", text]).catch(() => {});
  } else {
    exec("sh", ["-c", `printf '%s' "$1" | (wl-copy 2>/dev/null || xclip -selection clipboard 2>/dev/null || xsel --clipboard --input 2>/dev/null)`, "_", text]).catch(() => {});
  }
}

export default class SessionHistory extends View {
  init(_props, cx) {
    const p = props() ?? _props ?? {};

    // 1. Context menu overlay mode
    if (p.contextMenu) {
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }

    // 2. Output preview dialog mode
    if (p.preview) {
      this.previewLines = "Loading terminal snapshot…";
      this.previewLoading = true;
      this.handle = cx.focus_handle();
      this.handle.focus();
      if (!checking() && p.item?.address) {
        cx.spawn(async (cx) => {
          try {
            const r = await hc(["read", p.item.address]);
            if (r.code === 0 && r.stdout) {
              const allLines = r.stdout.replace(/\r\n/g, "\n").split("\n");
              this.previewLines = allLines.slice(-300).join("\n").trim() || "(empty snapshot)";
            } else {
              this.previewLines = "No snapshot available for this session in herdr-core.";
            }
          } catch {
            this.previewLines = "Failed to read snapshot from herdr-core.";
          }
          this.previewLoading = false;
          cx.notify();
        });
      }
      return;
    }

    this.isOverlay = Boolean(p.overlay);
    this.isFull = Boolean(this.isOverlay || p.role === "full");

    const ui = loadJson(STORAGE_UI, {});
    const fullUi = loadJson(STORAGE_FULL_UI, {});
    this.expanded = false;
    this.onlyResumable = Boolean(ui.onlyResumable);
    this.fullWidth = FULL_WIDTHS.some((w) => w.key === fullUi.width) ? fullUi.width : "medium";
    this.hoveredId = null;
    this.selectedId = null;
    this.refreshing = false;
    this.manualRefreshing = false;
    this.lastAppliedHeight = null;
    this.lastLiveKey = "";
    this.focusAtExpand = "";

    // Fullscreen view & auto-return state
    this.wasInlineFullActive = false;
    this.navAtFullOpen = "";
    this.panelHiddenAtFullOpen = true;
    this.query = "";
    this.searchFocused = false;
    this.agentFilter = "all";
    this.seenCloseSeq = Number(shared(SHARED_FULL_CLOSE_SEQ)) || 0;
    this.lastSharedRev = -1;
    this.dirtyLiveAddrs = new Set();
    this.liveFlushScheduled = false;

    const rawInitial = shared(SHARED_STORE);
    const initialStore = readSharedStore(!this.isFull);
    if (isPlainObject(rawInitial)) {
      this.lastSharedRev = Number(rawInitial.rev) || 0;
    }
    this.items = initialStore.items;
    this.parsedCache = initialStore.parsed;
    this.dismissed = new Set(initialStore.dismissed);
    this.liveCache = initialStore.live;
    this.titleMap = new Map();

    if (
      !this.isFull &&
      !checking() &&
      !isPlainObject(shared(SHARED_STORE)) &&
      (initialStore.items.length > 0 ||
        initialStore.dismissed.length > 0 ||
        Object.keys(initialStore.live).length > 0 ||
        Object.keys(initialStore.parsed).length > 0)
    ) {
      writeSharedStore(initialStore);
      const rawAfterInit = shared(SHARED_STORE);
      if (isPlainObject(rawAfterInit)) this.lastSharedRev = Number(rawAfterInit.rev) || 0;
    }

    // 3. Fullscreen view mode (inline in work-stack or overlay fallback)
    if (this.isFull) {
      this.handle = cx.focus_handle();
      this.searchInput = InputState.new({ placeholder: "搜索历史会话、目录、Agent 或恢复命令" });
      this.searchInput.on("change", (_e, cx) => {
        this.query = this.searchInput.value();
        cx.notify();
      });
      this.searchInput.on("focus", (_e, cx) => {
        this.searchFocused = true;
        cx.notify();
      });
      this.searchInput.on("blur", (_e, cx) => {
        this.searchFocused = false;
        cx.notify();
      });
      if (this.isOverlay) {
        if (!checking()) {
          setShared(SHARED_FULL_OVERLAY_OPEN, true);
          this.navAtFullOpen = activeNavSignature();
          this.seenCloseSeq = Number(shared(SHARED_FULL_CLOSE_SEQ)) || 0;
          cx.timer.after(60, (cx) => this.refresh(cx, false));
        }
        this.handle.focus();
      }
      return;
    }

    // 4. Main sidebar panel mode
    if (checking()) return;

    setShared(SHARED_OVERLAY_OPEN, false);
    this.syncLayoutHeight();

    // Listen to palette / mod commands
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "toggle") {
          this.toggleExpanded(cx);
        } else if (cmd === "collapse") {
          this.collapse(cx);
        } else if (cmd === "refresh") {
          this.refresh(cx, true);
        } else if (cmd === "toggle-full") {
          this.toggleFull(cx);
        } else if (cmd === "open-full") {
          this.showFull(cx);
        } else if (cmd === "close-full") {
          this.hideFull();
        }
      }
    });

    // Initial scan + periodic gentle refresh (paused while window is hidden)
    this.refresh(cx, false);
    cx.timer.every(15000, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx, false);
    });
  }

  syncFromShared() {
    const raw = shared(SHARED_STORE);
    if (!isPlainObject(raw)) return;
    const rev = Number(raw.rev) || 0;
    if (rev === this.lastSharedRev) return;
    this.lastSharedRev = rev;
    const store = normalizeSharedStore(raw);
    this.items = store.items;
    this.dismissed = new Set(store.dismissed);
    this.parsedCache = store.parsed;
    const nextLive = { ...store.live };
    for (const addr of this.dirtyLiveAddrs) {
      const local = this.liveCache[addr];
      if (local) {
        nextLive[addr] = mergeLiveEntry(nextLive[addr], local);
      }
    }
    this.liveCache = nextLive;
  }

  saveUi() {
    saveJson(STORAGE_UI, {
      expanded: this.expanded,
      onlyResumable: this.onlyResumable,
    });
  }

  saveFullUi() {
    saveJson(STORAGE_FULL_UI, {
      width: this.fullWidth,
    });
  }

  computeFullColumnWidth() {
    const found = FULL_WIDTHS.find((w) => w.key === this.fullWidth);
    return found ? found.px : 350;
  }

  recentItems() {
    const cutoff = Date.now() - MAX_HISTORY_AGE_MS;
    return this.items.filter((it) => !it.finishedAt || it.finishedAt >= cutoff);
  }

  visibleItems() {
    const recent = this.recentItems();
    if (this.isFull) return recent;
    if (!this.onlyResumable) return recent;
    return recent.filter((it) => getAgentMeta(it.agent).key !== "shell");
  }

  filteredFullItems() {
    let list = this.visibleItems();
    if (this.agentFilter && this.agentFilter !== "all") {
      list = list.filter((it) => getAgentMeta(it.agent).key === this.agentFilter);
    }
    const q = this.query.trim().toLowerCase();
    if (!q) return list;
    const tokens = q.split(/\s+/).filter(Boolean);
    return list.filter((it) => {
      const meta = getAgentMeta(it.agent);
      const displayCmd = it.displayCommand || formatDisplayResumeCommand(it) || "";
      const hay = [
        it.title,
        it.cwd,
        meta.name,
        meta.key,
        it.sessionId,
        displayCmd,
        it.spaceName,
        it.tabName,
        it.paneName,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }

  desiredHeight() {
    if (isSidebarNarrow() || !this.expanded) return COLLAPSED_HEIGHT;
    const count = this.visibleItems().length;
    if (count === 0) return COLLAPSED_HEIGHT + 44;
    return Math.min(MAX_EXPANDED_HEIGHT, COLLAPSED_HEIGHT + count * ROW_HEIGHT + 10);
  }

  syncLayoutHeight() {
    if (checking() || this.isFull) return;
    const block = findNode(layout(), BLOCK_ID);
    if (!block) return;
    const target = this.desiredHeight();
    if (this.lastAppliedHeight === target && Math.round(block.size?.px ?? 0) === target) return;
    this.lastAppliedHeight = target;
    run("layout.resize", { id: BLOCK_ID, px: target });
  }

  async close() {
    if (this.searchInput) {
      this.searchInput.release();
      this.searchInput = null;
    }
    if (props()?.contextMenu || props()?.preview) {
      setShared(SHARED_OVERLAY_OPEN, false);
    }
    if (this.isOverlay) {
      setShared(SHARED_FULL_OVERLAY_OPEN, false);
    }
  }

  collapse(cx = null) {
    if (!this.expanded) return;
    this.expanded = false;
    this.hoveredId = null;
    this.focusAtExpand = "";
    this.saveUi();
    this.syncLayoutHeight();
    if (cx) cx.notify();
  }

  toggleExpanded(cx) {
    if (isSidebarNarrow()) {
      const prevWidth = shared("sidebar.width") ?? 268;
      setShared("sidebar.collapsed", false);
      run("layout.resize", { id: "sidebar", px: prevWidth });
      this.expanded = true;
    } else {
      this.expanded = !this.expanded;
    }
    this.focusAtExpand = this.expanded ? focusSignature() : "";
    this.saveUi();
    this.syncLayoutHeight();
    if (this.expanded) this.refresh(cx, false);
    cx.notify();
  }

  showFull() {
    if (hasWorkStack()) {
      run("layout.select", { stack: WORK_STACK_ID, child: HISTORY_VIEW_ID });
    } else {
      run("mod.open", { name: "session-history" });
    }
  }

  hideFull() {
    if (this.isOverlay) {
      setShared(SHARED_FULL_OVERLAY_OPEN, false);
      const id = props()?.overlay;
      if (id) closeOverlay(id);
      return;
    }
    if (hasWorkStack() && isInlineFullActive()) {
      run("layout.select", { stack: WORK_STACK_ID, child: WORK_BODY_ID });
    }
    if (!checking() && shared(SHARED_FULL_OVERLAY_OPEN)) {
      setShared(SHARED_FULL_CLOSE_SEQ, (Number(shared(SHARED_FULL_CLOSE_SEQ)) || 0) + 1);
    }
  }

  toggleFull() {
    if (hasWorkStack()) {
      const next = isInlineFullActive() ? WORK_BODY_ID : HISTORY_VIEW_ID;
      run("layout.select", { stack: WORK_STACK_ID, child: next });
    } else if (shared(SHARED_FULL_OVERLAY_OPEN)) {
      this.hideFull();
    } else {
      run("mod.open", { name: "session-history" });
    }
  }

  // Only return to terminal when the user explicitly switches Space / Tab or opens Files/Changes panel.
  // Never collapse/close fullscreen History just because focus leaves the terminal pane or window.
  syncAutoReturn(root) {
    if (checking()) return;
    const active = isInlineFullActive(root);
    const navSig = activeNavSignature();
    const panelHidden = Boolean(findNode(root, "panel")?.hidden);

    if (active && !this.wasInlineFullActive) {
      this.wasInlineFullActive = true;
      this.navAtFullOpen = navSig;
      this.panelHiddenAtFullOpen = panelHidden;
      return;
    }
    if (!active) {
      this.wasInlineFullActive = false;
      return;
    }
    if (shared(SHARED_OVERLAY_OPEN)) return;

    const navChanged = Boolean(this.navAtFullOpen) && Boolean(navSig) && navSig !== this.navAtFullOpen;
    const panelOpened = this.panelHiddenAtFullOpen && !panelHidden;
    if (navChanged || panelOpened) {
      this.wasInlineFullActive = false;
      run("layout.select", { stack: WORK_STACK_ID, child: WORK_BODY_ID });
    }
  }

  /**
   * Observe live agents & panes so when a tab/pane closes we retain its metadata.
   */
  observeLiveState(cx) {
    const liveTerms = terminals().filter((t) => t.state === "live");
    const liveAgents = agents();
    const livePanes = panes();
    const liveSpaces = spaces();

    const agentByAddr = new Map(liveAgents.map((a) => [a.address, a]));
    const paneByTerm = new Map(livePanes.filter((p) => p.terminal).map((p) => [p.terminal, p]));
    const tabMap = new Map();
    const spaceMap = new Map();
    for (const sp of liveSpaces) {
      spaceMap.set(sp.id, sp);
      for (const tab of sp.tabs ?? []) {
        tabMap.set(tab.id, { tab, space: sp });
      }
    }

    const now = Date.now();
    const liveSet = new Set();
    let cacheDirty = false;

    for (const term of liveTerms) {
      const addr = term.address;
      if (!addr) continue;
      liveSet.add(addr);
      const ag = agentByAddr.get(addr);
      const pane = paneByTerm.get(addr);
      const tabPair = pane ? tabMap.get(pane.tab) : null;
      const agentKey =
        normalizeAgentKey(ag?.app) ||
        normalizeAgentKey(ag?.program?.key) ||
        normalizeAgentKey(pane?.app) ||
        normalizeAgentKey(pane?.program?.key) ||
        null;

      const prev = this.liveCache[addr];
      const next = {
        address: addr,
        agent: agentKey || prev?.agent || null,
        wasAgent: Boolean(agentKey || prev?.wasAgent),
        sessionId: prev?.sessionId || null,
        resumeCmd: prev?.resumeCmd || null,
        parsedTitle: prev?.parsedTitle || "",
        cwd: pane?.cwd || term.last_cwd || term.cwd || prev?.cwd || "",
        spaceName: ag?.space_name || tabPair?.space?.name || prev?.spaceName || "",
        tabName: tabPair?.tab?.named ? tabPair.tab.name : (prev?.tabName || ""),
        paneName: ag?.pane_name || pane?.name || prev?.paneName || "",
        title: pane?.title || ag?.title || term.title || prev?.title || "",
        where: term.labels?.where || prev?.where || "",
        startedAt: prev?.startedAt || now,
        lastSeenAt: now,
      };
      if (
        !prev ||
        prev.agent !== next.agent ||
        prev.wasAgent !== next.wasAgent ||
        prev.sessionId !== next.sessionId ||
        prev.resumeCmd !== next.resumeCmd ||
        prev.parsedTitle !== next.parsedTitle ||
        prev.cwd !== next.cwd ||
        prev.spaceName !== next.spaceName ||
        prev.paneName !== next.paneName ||
        prev.tabName !== next.tabName ||
        prev.title !== next.title ||
        prev.where !== next.where
      ) {
        this.liveCache[addr] = mergeLiveEntry(prev, next);
        this.dirtyLiveAddrs.add(addr);
        cacheDirty = true;
      }
    }

    // Detect if any previously live terminal just disappeared -> trigger refresh
    const liveKey = [...liveSet].sort().join(",");
    const hadClosed =
      this.lastLiveKey &&
      this.lastLiveKey
        .split(",")
        .filter(Boolean)
        .some((addr) => !liveSet.has(addr));
    this.lastLiveKey = liveKey;

    if (cacheDirty) {
      this.liveCache = trimLiveCache(this.liveCache, 200);
      if (!checking() && !this.liveFlushScheduled) {
        this.liveFlushScheduled = true;
        cx.timer.after(300, () => {
          this.liveFlushScheduled = false;
          if (this.dirtyLiveAddrs.size === 0) return;
          const flushedAddrs = [...this.dirtyLiveAddrs];
          this.dirtyLiveAddrs.clear();
          const store = readSharedStore(!this.isFull);
          const mergedLive = { ...store.live };
          for (const addr of flushedAddrs) {
            const local = this.liveCache[addr];
            if (local) {
              mergedLive[addr] = mergeLiveEntry(mergedLive[addr], local);
            }
          }
          const trimmedLive = trimLiveCache(mergedLive, 200);
          this.liveCache = trimmedLive;
          writeSharedStore({ ...store, live: trimmedLive });
          const rawAfterFlush = shared(SHARED_STORE);
          if (isPlainObject(rawAfterFlush)) this.lastSharedRev = Number(rawAfterFlush.rev) || 0;
        });
      }
    }

    if (hadClosed && !checking() && !this.refreshing) {
      this.refresh(cx, false);
    }
  }

  refresh(cx, forceRescan = false, showSpinner = false) {
    if (checking() || this.refreshing) return;
    this.refreshing = true;
    this.manualRefreshing = Boolean(showSpinner);
    if (showSpinner) cx?.notify?.();
    cx.spawn(async (cx) => {
      try {
        const homeDir = home();
        const platform = window()?.platform ?? "windows";

        // Snapshot into local working copies so render() -> syncFromShared() during awaits
        // cannot clobber in-flight parsedCache or liveCache enrichment.
        const initialStore = readSharedStore(!this.isFull);
        const workingParsed = { ...initialStore.parsed, ...this.parsedCache };
        const workingLive = { ...initialStore.live };
        for (const addr of this.dirtyLiveAddrs) {
          const local = this.liveCache[addr];
          if (local) {
            workingLive[addr] = mergeLiveEntry(workingLive[addr], local);
          }
        }

        const [{ terminals: coreTerms, ok: coreFetchOk }, titleMap] = await Promise.all([
          fetchCoreTerminals(readTextFile, hc, homeDir, platform),
          loadLocalAgentTitles(readTextFile, homeDir, platform),
        ]);
        this.titleMap = titleMap;

        // Enrich workingLive for active core terminals only when semantic fields actually change
        const now = Date.now();
        const enrichedLiveAddrs = new Set();
        for (const t of coreTerms) {
          if (t.state !== "live" || !t.address) continue;
          const prev = workingLive[t.address];
          const alma = extractAlmaSession(t.labels);
          const coreAgent =
            normalizeAgentKey(alma?.agent) ||
            normalizeAgentKey(t.resumeAgent) ||
            normalizeAgentKey(t.app) ||
            null;
          const coreSessionId = alma?.sessionId || t.resumeSessionId || null;
          const coreCwd = t.cwd || t.resumeCwd || t.initialCwd || "";
          if (!prev && !coreAgent && !coreSessionId && !t.reported) continue;
          const nextAgent = coreAgent || prev?.agent || null;
          const nextSessionId = coreSessionId || prev?.sessionId || null;
          const nextWasAgent = Boolean(prev?.wasAgent || nextAgent || nextSessionId || t.reported);
          const nextCwd = prev?.cwd || coreCwd;
          const nextTitle = prev?.title || t.title || "";
          const nextWhere = prev?.where || t.where || "";
          const nextStartedAt = prev?.startedAt || t.createdAt || now;
          const changed =
            !prev ||
            prev.agent !== nextAgent ||
            prev.wasAgent !== nextWasAgent ||
            prev.sessionId !== nextSessionId ||
            prev.cwd !== nextCwd ||
            prev.title !== nextTitle ||
            prev.where !== nextWhere ||
            prev.startedAt !== nextStartedAt;
          if (!changed) continue;
          workingLive[t.address] = {
            address: t.address,
            agent: nextAgent,
            wasAgent: nextWasAgent,
            sessionId: nextSessionId,
            resumeCmd: prev?.resumeCmd || null,
            parsedTitle: prev?.parsedTitle || "",
            cwd: nextCwd,
            spaceName: prev?.spaceName || "",
            tabName: prev?.tabName || "",
            paneName: prev?.paneName || "",
            title: nextTitle,
            where: nextWhere,
            startedAt: nextStartedAt,
            lastSeenAt: now,
          };
          enrichedLiveAddrs.add(t.address);
        }

        const finishedTerms = coreTerms.filter((t) => t.state === "finished");
        const rescannedAddrs = new Set();
        if (forceRescan) {
          for (const t of finishedTerms) {
            if (t.reported || t.turn > 0) {
              delete workingParsed[t.address];
              rescannedAddrs.add(t.address);
            }
          }
        }

        await enrichFinishedTerminals(finishedTerms, workingParsed, hc, forceRescan ? 20 : 10);

        const latestStore = readSharedStore(!this.isFull);
        const nextDismissed = new Set(latestStore.dismissed);
        const storedHistory = latestStore.items;
        const nextParsed = { ...latestStore.parsed };
        for (const addr of rescannedAddrs) {
          delete nextParsed[addr];
        }
        for (const [addr, val] of Object.entries(workingParsed)) {
          if (rescannedAddrs.has(addr) || !nextParsed[addr]) {
            nextParsed[addr] = val;
          }
        }

        const nextLive = { ...latestStore.live };
        for (const addr of enrichedLiveAddrs) {
          const enriched = workingLive[addr];
          if (enriched) {
            nextLive[addr] = mergeLiveEntry(nextLive[addr], enriched);
          }
        }
        const flushedDirtyAddrs = [...this.dirtyLiveAddrs];
        for (const addr of flushedDirtyAddrs) {
          const local = this.liveCache[addr];
          if (local) {
            nextLive[addr] = mergeLiveEntry(nextLive[addr], local);
          }
        }

        const liveAddressSet = new Set(
          terminals()
            .filter((t) => t.state === "live")
            .map((t) => t.address),
        );
        for (const t of coreTerms) {
          if (t.state === "live") liveAddressSet.add(t.address);
        }

        const nextItems = buildMergedHistory({
          coreTerminals: coreTerms,
          liveSnapshot: nextLive,
          storedHistory,
          parsedCache: nextParsed,
          titleMap: this.titleMap,
          dismissedSet: nextDismissed,
          liveAddressSet,
          allowLiveFallback: coreFetchOk,
        });

        const coreFinishedSet = new Set(finishedTerms.map((t) => t.address));
        if (coreFetchOk) {
          for (const addr of Object.keys(nextLive)) {
            if (!liveAddressSet.has(addr) && !coreFinishedSet.has(addr)) {
              delete nextLive[addr];
            }
          }
        }
        const trimmedLive = trimLiveCache(nextLive, 200);
        for (const addr of flushedDirtyAddrs) {
          this.dirtyLiveAddrs.delete(addr);
        }

        this.items = nextItems;
        this.dismissed = nextDismissed;
        this.liveCache = trimmedLive;
        this.parsedCache = trimParsedCache(nextParsed, 240);

        writeSharedStore({
          items: this.items,
          dismissed: [...this.dismissed],
          live: this.liveCache,
          parsed: this.parsedCache,
        });
        const rawAfterRefresh = shared(SHARED_STORE);
        if (isPlainObject(rawAfterRefresh)) this.lastSharedRev = Number(rawAfterRefresh.rev) || 0;
        this.syncLayoutHeight();
      } catch {}
      this.refreshing = false;
      this.manualRefreshing = false;
      cx.notify();
    });
  }

  resumeSession(item, mode = "tab", cx = null) {
    if (!item) return;
    const platform = window()?.platform ?? "windows";
    const activeSpace = spaces().find((s) => s.active);
    const folder = item.cwd || home();

    // Close only the view that launched the resume (fullscreen & sidebar stay decoupled)
    if (props()?.contextMenu || props()?.preview) {
      if (hasWorkStack() && isInlineFullActive()) {
        run("layout.select", { stack: WORK_STACK_ID, child: WORK_BODY_ID });
      } else if (shared(SHARED_FULL_OVERLAY_OPEN)) {
        run("session-history.close-full");
      } else {
        run("session-history.collapse");
      }
    } else if (this.isFull) {
      this.hideFull();
    } else {
      this.collapse(cx);
    }

    if (mode === "split") {
      const argv = buildLaunchArgs(item, platform);
      if (argv) {
        run("pane.split", { direction: "right", argv });
      } else {
        run("terminal.open", { place: "right", folder });
      }
      return;
    }

    // Always append the new tab at the very end of the active space (via focus: false),
    // then select it once it appears so it never inserts after a middle tab.
    const beforeIds = (activeSpace?.tabs ?? []).map((t) => t.id);
    if (activeSpace?.id) {
      setShared(SHARED_PENDING_TAB, {
        spaceId: activeSpace.id,
        beforeIds,
        expiresAt: Date.now() + 5000,
      });
    }

    const args = { space: activeSpace?.id, folder, focus: false };
    if (mode !== "folder") {
      const argv = buildLaunchArgs(item, platform);
      if (argv) args.argv = argv;
    }
    run("tab.new", args);

    if (cx) {
      cx.timer.after(30, (cx) => {
        this.checkPendingTabSelect();
        cx.notify();
      });
    }
  }

  checkPendingTabSelect() {
    const pending = shared(SHARED_PENDING_TAB);
    if (!pending || typeof pending !== "object") return;
    if (Date.now() > (pending.expiresAt ?? 0)) {
      setShared(SHARED_PENDING_TAB, null);
      return;
    }
    const sp = spaces().find((s) => s.id === pending.spaceId);
    if (!sp) return;
    const before = new Set(Array.isArray(pending.beforeIds) ? pending.beforeIds : []);
    const created = (sp.tabs ?? []).find((t) => !before.has(t.id));
    if (!created) return;

    setShared(SHARED_PENDING_TAB, null);
    const tabs = sp.tabs ?? [];
    const idx = tabs.findIndex((t) => t.id === created.id);
    if (idx >= 0 && idx !== tabs.length - 1) {
      run("tab.move", { id: created.id, index: tabs.length });
    }
    run("tab.select", { id: created.id });
  }

  dismissItem(item, cx) {
    if (!item) return;
    const store = readSharedStore(!this.isFull);
    const dismissed = new Set(store.dismissed);
    dismissed.add(item.id);
    if (item.address) dismissed.add(item.address);
    const items = store.items.filter((x) => x.id !== item.id);
    this.dismissed = dismissed;
    this.items = items;
    writeSharedStore({
      ...store,
      items,
      dismissed: [...dismissed],
    });
    const rawAfterDismiss = shared(SHARED_STORE);
    if (isPlainObject(rawAfterDismiss)) this.lastSharedRev = Number(rawAfterDismiss.rev) || 0;
    if (this.hoveredId === item.id) this.hoveredId = null;
    if (this.selectedId === item.id) this.selectedId = null;
    this.syncLayoutHeight();
    cx.notify();
  }

  clearDismissed(cx) {
    const store = readSharedStore(!this.isFull);
    this.dismissed = new Set();
    writeSharedStore({
      ...store,
      dismissed: [],
    });
    const rawAfterClear = shared(SHARED_STORE);
    if (isPlainObject(rawAfterClear)) this.lastSharedRev = Number(rawAfterClear.rev) || 0;
    this.refresh(cx, true);
  }

  openPreview(item) {
    if (!item?.address) return;
    setShared(SHARED_OVERLAY_OPEN, true);
    openOverlay({
      mod: "session-history",
      kind: "dialog",
      width: 1360,
      height: 920,
      props: { preview: true, item },
    });
  }

  openContextMenu(item) {
    setShared(SHARED_OVERLAY_OPEN, true);
    openOverlay({
      mod: "session-history",
      kind: "popup",
      width: 236,
      height: 245,
      props: {
        contextMenu: true,
        item,
        onlyResumable: this.onlyResumable,
        dismissedCount: this.dismissed.size,
      },
    });
  }

  renderContextMenu(t) {
    const p = props();
    const item = p.item;
    const platform = window()?.platform ?? "windows";
    const displayCmd = formatDisplayResumeCommand(item);
    const close = () => {
      setShared(SHARED_OVERLAY_OPEN, false);
      closeOverlay(p.overlay);
    };

    const menuRow = (id, iconPath, label, action, danger = false) =>
      h_flex()
        .id(id)
        .h(30)
        .px(9)
        .gap(9)
        .rounded(7)
        .items_center()
        .cursor_pointer()
        .text_color(danger ? t.blocked : t.foreground)
        .hover((s) => s.bg(t.hover))
        .on_click(() => {
          close();
          action();
        })
        .child(svg(iconPath).size(13).flex_none().text_color(danger ? t.blocked : t.muted))
        .child(div().flex_1().truncate().child(label));

    return v_flex()
      .id("hist-menu")
      .track_focus(this.handle)
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e) => {
        if (e.key === "escape") close();
      })
      .child(
        div()
          .px(9)
          .pt(4)
          .pb(6)
          .text_size(11)
          .text_color(t.dim)
          .truncate()
          .child(item?.title || "Session"),
      )
      .child(
        menuRow(
          "hm-resume-tab",
          "mods/workspace-chrome/terminal.svg",
          displayCmd ? "Resume in new tab" : "Open folder in new tab",
          () => this.resumeSession(item, "tab"),
        ),
      )
      .child(
        menuRow(
          "hm-resume-split",
          "mods/workspace-chrome/panel-right.svg",
          displayCmd ? "Resume in right split" : "Open folder in right split",
          () => this.resumeSession(item, "split"),
        ),
      )
      .when(Boolean(displayCmd && item?.cwd), (el) =>
        el.child(
          menuRow(
            "hm-open-folder",
            "mods/workspace-chrome/folder.svg",
            "Open folder only",
            () => this.resumeSession(item, "folder"),
          ),
        ),
      )
      .when(Boolean(displayCmd), (el) =>
        el.child(
          menuRow("hm-copy", "mods/workspace-chrome/check.svg", "Copy resume command", () => {
            copyTextToClipboard(displayCmd, platform);
            notify({ title: "Copied resume command", body: displayCmd, level: "info", timeout: 2500 });
          }),
        ),
      )
      .child(div().h(1).mx(6).my(4).bg(t.border))
      .child(
        menuRow(
          "hm-remove",
          "mods/workspace-chrome/x.svg",
          "Remove from history",
          () => {
            const store = readSharedStore(false);
            const dismissed = new Set(store.dismissed);
            dismissed.add(item.id);
            if (item.address) dismissed.add(item.address);
            const items = store.items.filter((x) => x.id !== item.id);
            writeSharedStore({
              ...store,
              items,
              dismissed: [...dismissed],
            });
            run("session-history.refresh");
          },
          true,
        ),
      );
  }

  renderPreviewDialog(t) {
    const p = props();
    const item = p.item;
    const meta = getAgentMeta(item?.agent);
    const displayCmd = formatDisplayResumeCommand(item);
    const close = () => {
      setShared(SHARED_OVERLAY_OPEN, false);
      closeOverlay(p.overlay);
    };

    return v_flex()
      .id("hist-preview")
      .track_focus(this.handle)
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(12.5)
      .on_key_down((e) => {
        if (e.key === "escape") close();
      })
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .child(renderProgramIcon(meta, 16, t.foreground))
          .child(div().flex_1().truncate().text_size(14).font_semibold().text_color(t.foreground).child(item?.title || meta.name))
          .child(
            div()
              .id("hp-close")
              .px(7)
              .py(3)
              .rounded(6)
              .text_size(11.5)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(close)
              .child("Esc"),
          ),
      )
      .child(
        v_flex()
          .gap(3)
          .px(10)
          .py(8)
          .rounded(7)
          .bg(t.surface)
          .text_size(11.5)
          .text_color(t.muted)
          .child(div().truncate().child(`Folder: ${item?.cwd || "~"}`))
          .when(Boolean(displayCmd), (el) => el.child(div().truncate().text_color(t.accent).child(`Resume: ${displayCmd}`))),
      )
      .child(
        v_flex()
          .id("hp-scroll")
          .flex_1()
          .min_h(0)
          .p(10)
          .rounded(7)
          .bg(t.background)
          .border(1)
          .border_color(t.border)
          .overflow_y_scrollbar()
          .child(div().text_size(11.5).text_color(t.foreground).child(this.previewLines || "")),
      )
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .child(
            div()
              .id("hp-btn-close")
              .px(12)
              .h(30)
              .rounded(7)
              .flex()
              .items_center()
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(close)
              .child("Close"),
          )
          .child(
            div()
              .id("hp-btn-resume")
              .px(14)
              .h(30)
              .rounded(7)
              .flex()
              .items_center()
              .bg(t.solid)
              .text_color(t.solid_foreground)
              .font_medium()
              .cursor_pointer()
              .hover((s) => s.opacity(0.9))
              .on_click(() => {
                close();
                this.resumeSession(item, "tab");
              })
              .child(displayCmd ? "Resume in new tab" : "Open in new tab"),
          ),
      );
  }

  // ---------- Fullscreen History view (Tasks-style multi-column board by sorted directory, 3 column widths, no folding) ----------

  renderFullCard(item, t, now, platform) {
    const meta = getAgentMeta(item.agent);
    const pic = renderProgramIcon(meta, 11, meta.key === "shell" ? t.dim : (t.working ?? t.accent));
    const age = item.finishedAt ? formatDuration(now - item.finishedAt) : "";
    const exactTime = item.finishedAt ? formatExactTime(item.finishedAt, now) : "";
    const hovered = this.hoveredId === item.id;
    const selected = this.selectedId === item.id;
    const showActions = hovered || selected;
    const resumable = Boolean(item.sessionId || item.resumeCmd);
    const displayCmd = item.displayCommand || formatDisplayResumeCommand(item);
    const borderColor = selected ? t.accent : hovered ? (t.input ?? t.border) : t.border;

    const textActionBtn = (id, label, onClick, { danger = false, primary = false } = {}) =>
      h_flex()
        .id(id)
        .h(22)
        .px(6)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(5)
        .text_size(11)
        .when(primary, (el) => el.bg(t.selected).text_color(t.foreground).hover((s) => s.bg(t.hover)))
        .when(!primary && danger, (el) => el.text_color(t.blocked).hover((s) => s.bg(t.hover).text_color(t.blocked)))
        .when(!primary && !danger, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .cursor_pointer()
        .on_click((_e, cx) => {
          cx.stop_propagation();
          onClick(cx);
        })
        .child(label);

    const timeLabel = [age, exactTime].filter(Boolean).join(" · ");

    return v_flex()
      .id(`full-hist-${item.id}`)
      .w_full()
      .flex_none()
      .px(11)
      .py(9)
      .gap(6)
      .rounded(9)
      .border(1)
      .border_color(borderColor)
      .bg(selected || hovered ? t.raised : t.background)
      .cursor_pointer()
      .on_hover((on, cx) => {
        if (on) this.hoveredId = item.id;
        else if (this.hoveredId === item.id) this.hoveredId = null;
        cx.notify();
      })
      .on_click((_e, cx) => {
        this.selectedId = item.id;
        cx.notify();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.openContextMenu(item);
      })
      .child(
        div()
          .w_full()
          .min_w(0)
          .truncate()
          .text_size(13)
          .font_medium()
          .line_height("18px")
          .text_color(resumable ? t.foreground : t.muted)
          .child(item.title || meta.name),
      )
      .child(
        h_flex()
          .w_full()
          .h(24)
          .min_w(0)
          .px(7)
          .gap(5)
          .items_center()
          .rounded(5)
          .bg(t.surface)
          .border(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(displayCmd ? t.muted : t.dim)
          .child(svg("mods/workspace-chrome/terminal.svg").size(11).flex_none().text_color(t.dim))
          .child(div().flex_1().min_w(0).truncate().child(displayCmd || "无恢复命令（点击打开原目录）")),
      )
      .child(
        h_flex()
          .w_full()
          .gap(5)
          .items_center()
          .child(
            h_flex()
              .h(20)
              .px(6)
              .gap(4)
              .items_center()
              .rounded(5)
              .bg(t.raised)
              .text_size(11)
              .text_color(meta.key === "shell" ? t.dim : (t.working ?? t.accent))
              .when(Boolean(pic), (c) => c.child(pic))
              .child(div().max_w(140).truncate().child(meta.name)),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .h(24)
          .items_center()
          .justify_between()
          .gap(6)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11)
              .text_color(t.dim)
              .child(showActions ? (age || exactTime) : timeLabel),
          )
          .when(showActions, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(3)
                .items_center()
                .when(Boolean(displayCmd), (b) =>
                  b.child(
                    textActionBtn(`full-copy-${item.id}`, "复制", () => {
                      copyTextToClipboard(displayCmd, platform);
                      notify({ title: "已复制恢复命令", body: displayCmd, level: "info", timeout: 2500 });
                    }),
                  ),
                )
                .child(
                  textActionBtn(`full-del-${item.id}`, "删除", (cx) => this.dismissItem(item, cx), { danger: true }),
                )
                .child(
                  textActionBtn(`full-open-${item.id}`, "恢复", (cx) => this.resumeSession(item, "tab", cx), {
                    primary: true,
                  }),
                ),
            ),
          ),
      );
  }

  renderDirColumn(grp, idx, colWidth, t, now, platform) {
    return v_flex()
      .id(`hist-dir-${idx}`)
      .when(colWidth > 0, (el) => el.w(colWidth).flex_none())
      .when(colWidth === 0, (el) => el.flex_1().min_w(420))
      .h_full()
      .min_h(0)
      .rounded(10)
      .border(1)
      .border_color(t.border)
      .bg(t.surface)
      .overflow_hidden()
      .child(
        v_flex()
          .w_full()
          .flex_none()
          .px(12)
          .py(9)
          .gap(2)
          .border_b(1)
          .border_color(t.border)
          .tooltip(grp.subPath || grp.displayDir || grp.name)
          .child(
            h_flex()
              .w_full()
              .min_w(0)
              .gap(7)
              .items_center()
              .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none().text_color(t.accent ?? t.muted))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(13.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .child(grp.name),
              )
              .child(
                h_flex()
                  .min_w(20)
                  .h(20)
                  .px(6)
                  .flex_none()
                  .rounded(10)
                  .bg(t.raised)
                  .items_center()
                  .justify_center()
                  .text_size(11.5)
                  .text_color(t.muted)
                  .child(String(grp.items.length)),
              ),
          )
          .child(
            div()
              .w_full()
              .min_w(0)
              .h(16)
              .pl(21)
              .truncate()
              .text_size(11)
              .line_height("16px")
              .text_color(t.dim)
              .child(grp.subPath || grp.displayDir || "—"),
          ),
      )
      .child(
        v_flex()
          .id(`hist-dir-body-${idx}`)
          .flex_1()
          .min_h(0)
          .w_full()
          .px(8)
          .pt(8)
          .pb(10)
          .gap(8)
          .overflow_y_scrollbar()
          .children(grp.items.map((item) => this.renderFullCard(item, t, now, platform))),
      );
  }

  renderFullView(t, cx) {
    this.syncFromShared();
    const inline = !this.isOverlay;

    if (!checking()) {
      if (this.isOverlay) {
        const closeSeq = Number(shared(SHARED_FULL_CLOSE_SEQ)) || 0;
        const navSig = activeNavSignature();
        const navChanged = Boolean(this.navAtFullOpen) && Boolean(navSig) && navSig !== this.navAtFullOpen;
        if (closeSeq !== this.seenCloseSeq || navChanged) {
          this.seenCloseSeq = closeSeq;
          this.hideFull();
          return div();
        }
      } else {
        const nowActive = isInlineFullActive();
        if (nowActive && !this.wasInlineFullActive) {
          this.wasInlineFullActive = true;
          cx.spawn(async () => {
            this.handle.focus();
          });
          cx.timer.after(60, (cx) => this.refresh(cx, false, false));
        } else if (!nowActive) {
          this.wasInlineFullActive = false;
        }
      }
    }

    const baseList = this.visibleItems();
    const agentCounts = new Map();
    for (const item of baseList) {
      const key = getAgentMeta(item.agent).key;
      agentCounts.set(key, (agentCounts.get(key) || 0) + 1);
    }
    if (this.agentFilter !== "all" && !agentCounts.has(this.agentFilter)) {
      this.agentFilter = "all";
    }

    const filtered = this.filteredFullItems();
    const now = Date.now();
    const homeDir = home();
    const platform = window()?.platform ?? "windows";
    const groups = groupHistoryByDirectory(filtered, homeDir);
    const colWidth = this.computeFullColumnWidth();
    const searchWidth = this.fullWidth === "narrow" ? 260 : this.fullWidth === "wide" ? 420 : 350;

    const widthSeg = h_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border(1)
      .border_color(t.border)
      .bg(t.background)
      .children(
        FULL_WIDTHS.map((w) => {
          const active = this.fullWidth === w.key;
          return h_flex()
            .id(`hist-width-${w.key}`)
            .w(28)
            .h(24)
            .items_center()
            .justify_center()
            .rounded(5)
            .cursor_pointer()
            .when(active, (el) =>
              el.bg(t.selected).border(1).border_color(t.border).text_color(t.foreground),
            )
            .when(!active, (el) =>
              el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)),
            )
            .tooltip(`列宽：${w.label}`)
            .on_click((_e, cx) => {
              if (this.fullWidth === w.key) return;
              this.fullWidth = w.key;
              this.saveFullUi();
              cx.notify();
            })
            .child(
              div()
                .w(w.boxW)
                .h(12)
                .rounded(2)
                .border(1)
                .border_color(active ? t.foreground : t.muted),
            );
        }),
      );

    const toolbar = h_flex()
      .w_full()
      .h(inline ? 48 : 52)
      .flex_none()
      .px(14)
      .gap(12)
      .items_center()
      .justify_between()
      .bg(inline ? t.canvas : t.chrome)
      .when(!inline, (el) => el.border_b(1).border_color(t.border))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .gap(10)
          .items_center()
          .child(
            h_flex()
              .w(searchWidth)
              .h(32)
              .px(10)
              .gap(8)
              .items_center()
              .rounded(8)
              .border(1)
              .border_color(this.searchFocused ? t.accent : t.border)
              .bg(t.background)
              .child(svg("mods/workspace-chrome/search.svg").size(14).flex_none().text_color(t.dim))
              .child(Input.new(this.searchInput).flex_1().h_full().text_size(12.5).text_color(t.foreground))
              .when(Boolean(this.query), (el) =>
                el.child(
                  div()
                    .id("history-search-clear")
                    .size(18)
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(4)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .tooltip("清空搜索")
                    .on_click((_e, cx) => {
                      this.query = "";
                      this.searchInput?.set_value("");
                      cx.notify();
                    })
                    .child(svg("mods/workspace-chrome/x.svg").size(11)),
                ),
              ),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .gap(10)
          .items_center()
          .child(
            div()
              .text_size(12)
              .text_color(t.dim)
              .child(
                filtered.length === baseList.length
                  ? `近 30 天 · ${groups.length} 目录 · ${baseList.length} 条`
                  : `近 30 天 · ${groups.length} 目录 · ${filtered.length} / ${baseList.length} 条`,
              ),
          )
          .when(this.dismissed.size > 0, (el) =>
            el.child(
              h_flex()
                .id("history-full-restore-dismissed")
                .h(26)
                .px(8)
                .items_center()
                .rounded(6)
                .text_size(11.5)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .tooltip("恢复已移除的历史记录")
                .on_click((_e, cx) => this.clearDismissed(cx))
                .child(`恢复已隐藏 (${this.dismissed.size})`),
            ),
          )
          .child(
            h_flex()
              .id("history-full-refresh")
              .h(28)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(6)
              .text_size(11.5)
              .text_color(this.manualRefreshing ? t.accent : t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(this.manualRefreshing ? "正在刷新…" : "刷新历史记录")
              .on_click((_e, cx) => this.refresh(cx, true, true))
              .when(this.manualRefreshing, (el) =>
                el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.accent).spin(900)),
              )
              .child(this.manualRefreshing ? "刷新中" : "刷新"),
          )
          .child(div().text_size(12).text_color(t.muted).child("列宽"))
          .child(widthSeg)
          .child(
            h_flex()
              .id("history-full-close")
              .h(28)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(6)
              .text_size(11.5)
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("返回终端 (Esc)")
              .on_click(() => this.hideFull())
              .child(inline ? "返回终端" : "Esc")
              .child(svg("mods/workspace-chrome/x.svg").size(12)),
          ),
      );

    const agentKeys = [...agentCounts.entries()].sort((a, b) => b[1] - a[1]);
    const agentFilterBar =
      agentKeys.length > 1
        ? h_flex()
            .w_full()
            .flex_none()
            .px(14)
            .pb(10)
            .gap(6)
            .flex_wrap()
            .items_center()
            .child(
              h_flex()
                .id("agent-pill-all")
                .h(24)
                .px(9)
                .gap(5)
                .items_center()
                .rounded(12)
                .border(1)
                .border_color(this.agentFilter === "all" ? t.border : t.surface)
                .bg(this.agentFilter === "all" ? t.selected : t.surface)
                .text_size(11.5)
                .text_color(this.agentFilter === "all" ? t.foreground : t.muted)
                .cursor_pointer()
                .hover((s) => s.bg(this.agentFilter === "all" ? t.selected : t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.agentFilter = "all";
                  cx.notify();
                })
                .child("全部类型")
                .child(div().text_size(11).text_color(t.dim).child(String(baseList.length))),
            )
            .children(
              agentKeys.map(([key, count]) => {
                const meta = getAgentMeta(key);
                const active = this.agentFilter === key;
                return h_flex()
                  .id(`agent-pill-${key}`)
                  .h(24)
                  .px(9)
                  .gap(5)
                  .items_center()
                  .rounded(12)
                  .border(1)
                  .border_color(active ? t.border : t.surface)
                  .bg(active ? t.selected : t.surface)
                  .text_size(11.5)
                  .text_color(active ? t.foreground : t.muted)
                  .cursor_pointer()
                  .hover((s) => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    this.agentFilter = active ? "all" : key;
                    cx.notify();
                  })
                  .child(renderProgramIcon(meta, 12, active ? t.foreground : t.muted))
                  .child(meta.name)
                  .child(div().text_size(11).text_color(t.dim).child(String(count)));
              }),
            )
        : null;

    const board =
      groups.length === 0
        ? v_flex()
            .id("history-full-empty")
            .flex_1()
            .min_h(0)
            .w_full()
            .pt(80)
            .items_center()
            .gap(8)
            .bg(t.canvas)
            .child(svg("mods/workspace-chrome/clock.svg").size(26).text_color(t.dim).opacity(0.65))
            .child(
              div()
                .text_size(13.5)
                .font_medium()
                .text_color(t.muted)
                .child(this.query.trim() ? "没有匹配的历史会话" : "最近 30 天暂无历史会话"),
            )
            .child(
              div()
                .text_size(12)
                .text_color(t.dim)
                .child(this.query.trim() ? "请尝试其他关键词或切换筛选条件" : "关闭终端或 Agent 标签页后会自动记录在这里"),
            )
        : h_flex()
            .id("history-full-board-scroll")
            .flex_1()
            .min_h(0)
            .w_full()
            .px(14)
            .pt(inline ? 2 : 12)
            .pb(14)
            .gap(12)
            .bg(t.canvas)
            .overflow_x_scrollbar()
            .children(groups.map((grp, idx) => this.renderDirColumn(grp, idx, colWidth, t, now, platform)));

    return v_flex()
      .id("history-full-root")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(t.canvas)
      .when(!inline, (el) => el.border(1).border_color(t.border).rounded(12).overflow_hidden().shadow_lg())
      .text_size(13)
      .text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          this.hideFull();
        }
      })
      .child(toolbar)
      .when(Boolean(agentFilterBar), (el) => el.child(agentFilterBar))
      .child(board);
  }

  // ---------- Compact sidebar row ----------

  renderRow(item, t, now, homeDir) {
    const meta = getAgentMeta(item.agent);
    const pic = renderProgramIcon(meta, 16, t.foreground);
    const dir = formatCwd(item.cwd, homeDir);
    const age = item.finishedAt ? formatDuration(now - item.finishedAt) : "";
    const hovered = this.hoveredId === item.id;
    const resumable = Boolean(item.sessionId || item.resumeCmd);
    const displayCmd = item.displayCommand || formatDisplayResumeCommand(item);

    const tipParts = [item.title || meta.name];
    if (item.cwd) tipParts.push(item.cwd);
    if (displayCmd) tipParts.push(`Resume: ${displayCmd}`);
    else tipParts.push("Click to open folder in a new tab");

    return v_flex()
      .id(`hist-${item.id}`)
      .px(8)
      .py(dir ? 5 : 0)
      .when(!dir, (el) => el.h(30).justify_center())
      .flex_none()
      .rounded(8)
      .gap(2)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(tipParts.join("\n"))
      .on_hover((on, cx) => {
        if (on) this.hoveredId = item.id;
        else if (this.hoveredId === item.id) this.hoveredId = null;
        cx.notify();
      })
      .on_click((_e, cx) => this.resumeSession(item, "tab", cx))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.openContextMenu(item);
      })
      .child(
        h_flex()
          .w_full()
          .h(20)
          .items_center()
          .gap(9)
          .when(Boolean(pic), (el) => el.child(pic))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_color(resumable ? t.foreground : t.muted)
              .child(item.title || meta.name),
          )
          .when(hovered, (el) =>
            el.child(
              div()
                .id(`hist-del-${item.id}`)
                .flex_none()
                .p(2)
                .rounded(4)
                .text_color(t.dim)
                .hover((s) => s.bg(t.raised).text_color(t.foreground))
                .tooltip("Remove from history")
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.dismissItem(item, cx);
                })
                .child(svg("mods/workspace-chrome/x.svg").size(12)),
            ),
          )
          .when(!hovered && Boolean(age), (el) =>
            el.child(div().flex_none().text_size(11).text_color(t.dim).child(age)),
          ),
      )
      .when(Boolean(dir), (el) =>
        el.child(
          div()
            .w_full()
            .min_w(0)
            .when(Boolean(pic), (d) => d.pl(25))
            .truncate()
            .text_size(11)
            .line_height("14px")
            .text_color(t.dim)
            .child(dir),
        ),
      );
  }

  render(cx) {
    const t = theme();
    if (props()?.contextMenu) return this.renderContextMenu(t);
    if (props()?.preview) return this.renderPreviewDialog(t);
    if (this.isFull) return this.renderFullView(t, cx);

    this.syncFromShared();
    this.checkPendingTabSelect();
    this.observeLiveState(cx);

    const root = layout();
    const fullActive = isInlineFullActive(root) || Boolean(shared(SHARED_FULL_OVERLAY_OPEN));
    this.syncAutoReturn(root);

    // Auto-collapse sidebar list only when NOT in fullscreen mode
    const currentFocus = focusSignature();
    if (this.expanded && !fullActive && !shared(SHARED_OVERLAY_OPEN) && this.focusAtExpand && currentFocus !== this.focusAtExpand) {
      this.expanded = false;
      this.hoveredId = null;
      this.focusAtExpand = "";
      this.saveUi();
    }

    const collapsedSidebar = isSidebarNarrow();
    const list = this.visibleItems();
    const totalCount = list.length;

    // Keep container height in sync whenever count or sidebar width changes
    this.syncLayoutHeight();

    // Narrow rail mode (sidebar folded to 44px)
    if (collapsedSidebar) {
      return v_flex()
        .size_full()
        .bg(t.chrome)
        .border_t(1)
        .border_color(t.border)
        .items_center()
        .justify_center()
        .child(
          h_flex()
            .id("history-rail-btn")
            .size(32)
            .rounded(8)
            .items_center()
            .justify_center()
            .when(fullActive, (el) => el.bg(t.selected).text_color(t.foreground))
            .when(!fullActive, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .cursor_pointer()
            .tooltip(fullActive ? "返回终端视图" : `History (${totalCount})`)
            .on_click((_e, cx) => this.toggleFull(cx))
            .child(svg("mods/workspace-chrome/clock.svg").size(14)),
        );
    }

    const now = Date.now();
    const homeDir = home();

    // Collapsible header row aligned pixel-for-pixel with Settings in sidebar-footer:
    // outer px(8), inner h(28) pl(8) gap(9), 14px leading icon + 13px label,
    // plus a right-edge fullscreen toggle button matching Tasks' inline expand/close behavior.
    const headerRow = h_flex()
      .px(8)
      .py(4)
      .gap(2)
      .items_center()
      .flex_none()
      .child(
        h_flex()
          .id("history-header")
          .flex_1()
          .min_w(0)
          .h(28)
          .pl(8)
          .pr(6)
          .gap(6)
          .items_center()
          .justify_between()
          .rounded(8)
          .cursor_pointer()
          .text_color(this.expanded || fullActive ? t.foreground : t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.toggleExpanded(cx))
          .child(
            h_flex()
              .items_center()
              .gap(9)
              .child(svg("mods/workspace-chrome/clock.svg").size(14).flex_none())
              .child("History"),
          )
          .child(
            h_flex()
              .items_center()
              .gap(5)
              .when(this.expanded, (el) =>
                el.child(
                  div()
                    .id("history-filter-btn")
                    .px(5)
                    .h(18)
                    .rounded(4)
                    .flex()
                    .items_center()
                    .text_size(10.5)
                    .text_color(this.onlyResumable ? t.foreground : t.dim)
                    .hover((s) => s.bg(t.raised).text_color(t.foreground))
                    .tooltip(this.onlyResumable ? "Showing agent sessions only (click for all)" : "Showing all sessions (click for agents only)")
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      this.onlyResumable = !this.onlyResumable;
                      this.saveUi();
                      this.syncLayoutHeight();
                      cx.notify();
                    })
                    .child(this.onlyResumable ? "Agents" : "All"),
                ),
              )
              .child(
                div()
                  .text_size(11.5)
                  .text_color(t.dim)
                  .child(String(totalCount)),
              )
              .child(
                svg(`mods/workspace-chrome/chevron-${this.expanded ? "down" : "right"}.svg`)
                  .size(12)
                  .flex_none()
                  .text_color(t.dim),
              ),
          ),
      )
      .child(
        h_flex()
          .id("history-fullscreen-btn")
          .size(26)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(7)
          .cursor_pointer()
          .when(fullActive, (el) => el.bg(t.selected).text_color(t.foreground))
          .when(!fullActive, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
          .tooltip(fullActive ? "返回终端视图" : "全屏展开 History")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.toggleFull(cx);
          })
          .child(
            svg(`mods/pane/${fullActive ? "unzoom" : "zoom"}.svg`)
              .size(13)
              .flex_none(),
          ),
      );

    return v_flex()
      .id("history-root")
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(this.expanded && !fullActive, (el) =>
        el.on_mouse_down_out((_e, cx) => {
          if (shared(SHARED_OVERLAY_OPEN) || shared(SHARED_FULL_OVERLAY_OPEN) || isInlineFullActive()) return;
          this.collapse(cx);
        }),
      )
      .when(this.expanded, (el) =>
        el.child(
          v_flex()
            .id("history-list")
            .flex_1()
            .min_h(0)
            .px(8)
            .pt(6)
            .pb(4)
            .gap(1)
            .border_b(1)
            .border_color(t.border)
            .overflow_y_scrollbar()
            .mode("always")
            .when(list.length === 0, (emptyEl) =>
              emptyEl.child(
                div()
                  .px(8)
                  .py(10)
                  .text_size(12)
                  .text_color(t.dim)
                  .child(this.onlyResumable ? "No recent agent sessions." : "No recent sessions yet."),
              ),
            )
            .when(list.length > 0, (listEl) =>
              listEl.children(list.map((item) => this.renderRow(item, t, now, homeDir))),
            ),
        ),
      )
      .child(headerRow);
  }
}
