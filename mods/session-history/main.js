// Collapsible "History" panel above Settings in Herdr's left sidebar,
// plus an inline fullscreen "History" view in work-stack (matching Tasks / herdr-kanban).
// Tracks recently closed herdr-app / herdr-core terminal & agent sessions,
// and resumes them in a new tab on click.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import {
  agents,
  panes,
  spaces,
  terminals,
  focused,
  home,
  appHome,
  hc,
  exec,
  readTextFile,
  watchFolder,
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
  SHARED_LOCAL_STORE,
  STORAGE_HISTORY,
  STORAGE_PARSED,
  STORAGE_DISMISSED,
  STORAGE_LIVE,
  STORAGE_UI,
  MAX_VISIBLE_HISTORY_ITEMS,
  MAX_MERGED_HISTORY_ITEMS,
  MAX_HISTORY_AGE_MS,
  getAgentMeta,
  loadJson,
  saveJson,
  formatDuration,
  formatCwd,
  folderBasename,
  loadLocalAgentTitles,
  fetchLocalAgentSessions,
  fetchCoreTerminals,
  enrichFinishedTerminals,
  filterHerdrPersistedItems,
  buildMergedHistory,
} from "./sessions.js";

const BLOCK_ID = "history";
const WORK_STACK_ID = "work-stack";
const WORK_BODY_ID = "work-body";
const HISTORY_VIEW_ID = "history-view";

const COLLAPSED_HEIGHT = 37;
const MAX_EXPANDED_HEIGHT = 268;
const ROW_HEIGHT = 46;
const SIDEBAR_MAX_ITEMS = 40;
const LOCAL_SCAN_INTERVAL_MS = 60000;
const SHARED_PENDING_TAB = "sessionHistory.pendingTab";
const SHARED_OVERLAY_OPEN = "sessionHistory.overlayOpen";
const SHARED_FULL_OVERLAY_OPEN = "sessionHistory.fullOverlayOpen";
const SHARED_FULL_CLOSE_SEQ = "sessionHistory.fullCloseSeq";
const SHARED_DIR_FILTER = "sessionHistory.dirFilter.v1";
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

const isSidebarNarrow = (root = layout()) => (findNode(root, "sidebar")?.size?.px ?? Infinity) < 160;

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

// Persisted rows contain scalar fields. Compare without serializing entire stores
// or depending on the key order chosen by the host.
function sameRecord(a, b) {
  if (a === b) return true;
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function sameRows(a, b) {
  return a === b || (Array.isArray(a) && a.length === b.length && a.every((row, i) => sameRecord(row, b[i])));
}

function sameCache(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => sameRecord(a[key], b[key]));
}

function readSharedStore(allowLegacyLocalMigration = false, current = shared(SHARED_STORE)) {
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

function writeSharedStore({ items, dismissed, live, parsed }, current = shared(SHARED_STORE)) {
  const rev = Number(current?.rev) || 0;
  if (checking()) return rev;
  if (current && sameRows(current.items, items) && sameRows(current.dismissed, dismissed) &&
      sameCache(current.live, live) && sameCache(current.parsed, parsed)) return rev;
  setShared(SHARED_STORE, { rev: rev + 1, items, dismissed, live, parsed });
  return rev + 1;
}

function normalizeLocalStore(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    rev: Number(src.rev) || 0,
    scannedAt: Number(src.scannedAt) || 0,
    sessions: Array.isArray(src.sessions) ? [...src.sessions] : [],
  };
}

function readLocalStore() {
  return normalizeLocalStore(shared(SHARED_LOCAL_STORE));
}

function readDirFilter() {
  const raw = shared(SHARED_DIR_FILTER);
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((k) => typeof k === "string" && k.length > 0));
}

function writeDirFilter(dirSet) {
  if (checking()) return false;
  const next = [...new Set([...(dirSet || [])].filter((k) => typeof k === "string" && k.length > 0))].sort();
  const prevRaw = shared(SHARED_DIR_FILTER);
  const prev = Array.isArray(prevRaw) ? [...prevRaw].sort() : [];
  if (sameRows(prev, next)) return false;
  setShared(SHARED_DIR_FILTER, next);
  return true;
}

function writeLocalStore(sessions, scannedAt, current) {
  if (checking() || sameRows(current.sessions, sessions)) return current.rev;
  const rev = current.rev + 1;
  setShared(SHARED_LOCAL_STORE, { rev, scannedAt, sessions });
  return rev;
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

function makeTimeContext(now) {
  const nowDate = new Date(now);
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  return {
    now,
    year: nowDate.getFullYear(),
    startOfToday,
    startOfYesterday: startOfToday - 86400000,
  };
}

function formatExactTime(ts, timeCtx) {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const ctx = typeof timeCtx === "number" ? makeTimeContext(timeCtx) : timeCtx;
  const d = new Date(ts);
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (ts >= ctx.startOfToday) return hhmm;
  if (ts >= ctx.startOfYesterday) return `昨天 ${hhmm}`;
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (d.getFullYear() === ctx.year) return `${md} ${hhmm}`;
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
    const key = item._dirKey || normalizeDirGroupKey(item.cwd, homeDir);
    let group = byDir.get(key);
    if (!group) {
      const displayDir = item._displayDir !== undefined ? item._displayDir : formatFullCwd(item.cwd, homeDir);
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
  // Filtering preserves the descending timestamp order of the merged list.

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
              let offset = r.stdout.length;
              for (let i = 0; i < 300 && offset > 0; i++) {
                offset = r.stdout.lastIndexOf("\n", offset - 1);
              }
              this.previewLines = r.stdout.slice(offset + 1).replace(/\r\n/g, "\n").trim() || "(empty snapshot)";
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

    // 2b. Directory filter & batch-delete popup mode
    if (p.dirFilter) {
      this.isDirFilter = true;
      this.handle = cx.focus_handle();
      this.dirQuery = "";
      this.dirSearchFocused = false;
      this.confirmDeleteKey = null;
      this.confirmTimerSeq = 0;
      this.lastSharedRev = -1;
      this.lastLocalRev = -1;
      this.lastLocalScanAt = 0;
      this.dirtyLiveAddrs = new Set();
      this.herdrItems = [];
      this.localSessions = [];
      this.parsedCache = {};
      this.dismissed = new Set();
      this.liveCache = {};
      this.titleMap = new Map();
      this.items = [];
      this.cachedVisibleItems = [];
      this.cachedAllDirGroups = [];
      this.cachedDirCountsAll = new Map();
      this.syncFromShared();
      this.dirSearchInput = InputState.new({ placeholder: "筛选目录名或路径" });
      this.dirSearchInput.on("change", (_e, cx) => {
        this.dirQuery = this.dirSearchInput.value();
        cx.notify();
      });
      this.dirSearchInput.on("focus", (_e, cx) => {
        this.dirSearchFocused = true;
        cx.notify();
      });
      this.dirSearchInput.on("blur", (_e, cx) => {
        this.dirSearchFocused = false;
        cx.notify();
      });
      this.handle.focus();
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
    this.refreshPending = false;
    this.forcePending = false;
    this.manualRefreshing = false;
    this.lastAppliedHeight = null;
    this.lastLiveAddresses = new Set();
    this.fileWatches = new Map();
    this.titleCache = {};
    this.coreCache = {};
    this.focusAtExpand = "";

    // Fullscreen view & auto-return state
    this.wasInlineFullActive = false;
    this.navAtFullOpen = "";
    this.panelHiddenAtFullOpen = true;
    this.query = "";
    this.searchFocused = false;
    this.agentFilter = "all";
    this.confirmDeleteKey = null;
    this.confirmTimerSeq = 0;
    this.seenCloseSeq = Number(shared(SHARED_FULL_CLOSE_SEQ)) || 0;
    this.lastSharedRev = -1;
    this.lastLocalRev = -1;
    this.lastLocalScanAt = 0;
    this.dirtyLiveAddrs = new Set();
    this.liveFlushScheduled = false;

    const rawInitial = shared(SHARED_STORE);
    const initialStore = readSharedStore(!this.isFull, rawInitial);
    if (isPlainObject(rawInitial)) {
      this.lastSharedRev = Number(rawInitial.rev) || 0;
    }
    const rawLocalInitial = shared(SHARED_LOCAL_STORE);
    const initialLocal = normalizeLocalStore(rawLocalInitial);
    if (isPlainObject(rawLocalInitial)) {
      this.lastLocalRev = Number(rawLocalInitial.rev) || 0;
    }
    this.herdrItems = filterHerdrPersistedItems(initialStore.items);
    this.localSessions = initialLocal.sessions;
    this.lastLocalScanAt = initialLocal.scannedAt;
    this.parsedCache = initialStore.parsed;
    this.dismissed = new Set(initialStore.dismissed);
    this.liveCache = initialStore.live;
    this.titleMap = new Map();
    this.items = [];
    this.cachedVisibleItems = [];
    this.cachedAllDirGroups = [];
    this.cachedDirCountsAll = new Map();
    this.rebuildMergedItems();

    if (
      !this.isFull &&
      !checking() &&
      !isPlainObject(rawInitial) &&
      (this.herdrItems.length > 0 ||
        initialStore.dismissed.length > 0 ||
        Object.keys(initialStore.live).length > 0 ||
        Object.keys(initialStore.parsed).length > 0)
    ) {
      this.lastSharedRev = writeSharedStore({ ...initialStore, items: this.herdrItems });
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
          cx.timer.after(60, (cx) => this.refresh(cx));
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
          this.refresh(cx, { forceRescan: true });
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
    this.refresh(cx);
    cx.timer.every(15000, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx, { poll: true });
    });
  }

  updateDerivedCaches(items) {
    const homeDir = home();
    if (this.cachedHome === homeDir && sameRows(this.items, items)) return;
    this.cachedHome = homeDir;
    this.items = items;
    this.boardCache = null;
    const visible = [];
    const counts = new Map();
    const needsDirs = this.isFull || this.isDirFilter;
    for (const item of items) {
      const meta = getAgentMeta(item.agent);
      if (meta.key === "shell") continue;
      // View-only fields must never enter persisted history or shared state.
      if (!needsDirs) {
        visible.push({ ...item, _agentMeta: meta });
        if (visible.length === MAX_VISIBLE_HISTORY_ITEMS) break;
        continue;
      }
      const displayDir = formatFullCwd(item.cwd, homeDir);
      const dirKey = displayDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() || "__unknown__";
      counts.set(dirKey, (counts.get(dirKey) || 0) + 1);
      if (visible.length < MAX_VISIBLE_HISTORY_ITEMS) {
        visible.push({ ...item, _agentMeta: meta, _displayDir: displayDir, _dirKey: dirKey });
      }
    }

    this.cachedVisibleItems = visible;
    this.cachedDirCountsAll = counts;
    this.cachedAllDirGroups = needsDirs ? groupHistoryByDirectory(visible, homeDir) : [];
  }

  rebuildMergedItems() {
    const liveAddressSet = new Set(
      (terminals() || [])
        .filter((t) => t.state === "live")
        .map((t) => t.address),
    );
    const merged = buildMergedHistory({
      coreTerminals: [],
      liveSnapshot: {},
      storedHistory: this.herdrItems,
      parsedCache: this.parsedCache,
      titleMap: this.titleMap,
      dismissedSet: this.dismissed,
      liveAddressSet,
      localAgentSessions: this.localSessions,
      maxItems: MAX_MERGED_HISTORY_ITEMS,
      allowLiveFallback: false,
    });
    this.updateDerivedCaches(merged);
  }

  syncFromShared() {
    let changed = false;

    const raw = shared(SHARED_STORE);
    if (isPlainObject(raw)) {
      const rev = Number(raw.rev) || 0;
      if (rev !== this.lastSharedRev) {
        this.lastSharedRev = rev;
        const store = normalizeSharedStore(raw);
        const nextHerdr = filterHerdrPersistedItems(store.items);
        this.parsedCache = store.parsed;
        const nextLive = store.live;
        for (const addr of this.dirtyLiveAddrs) {
          const local = this.liveCache[addr];
          if (local) {
            nextLive[addr] = mergeLiveEntry(nextLive[addr], local);
          }
        }
        this.liveCache = nextLive;
        if (!sameRows(nextHerdr, this.herdrItems) || !sameRows(store.dismissed, [...this.dismissed])) {
          this.herdrItems = nextHerdr;
          this.dismissed = new Set(store.dismissed);
          changed = true;
        }
      }
    }

    const rawLocal = shared(SHARED_LOCAL_STORE);
    if (isPlainObject(rawLocal)) {
      const localRev = Number(rawLocal.rev) || 0;
      if (localRev !== this.lastLocalRev) {
        this.lastLocalRev = localRev;
        const localStore = normalizeLocalStore(rawLocal);
        this.localSessions = localStore.sessions;
        this.lastLocalScanAt = Math.max(this.lastLocalScanAt, localStore.scannedAt);
        changed = true;
      }
    }

    if (changed) {
      this.rebuildMergedItems();
    }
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
    return this.cachedVisibleItems || [];
  }

  filteredFullItems(list) {
    const agent = this.agentFilter;
    const query = this.query.trim().toLowerCase();
    if (agent === "all" && !query) return list;
    const tokens = query ? query.split(/\s+/) : [];
    return list.filter((it) => {
      const meta = it._agentMeta;
      if (agent !== "all" && meta.key !== agent) return false;
      if (!tokens.length) return true;
      it._searchHay ??= [
        it.title, it.cwd, meta.name, meta.key, it.sessionId, it.displayCommand,
        it.spaceName, it.tabName, it.paneName,
      ].filter(Boolean).join(" ").toLowerCase();
      return tokens.every((tok) => it._searchHay.includes(tok));
    });
  }

  desiredHeight(root) {
    if (!this.expanded || isSidebarNarrow(root)) return COLLAPSED_HEIGHT;
    const count = this.visibleItems().length;
    if (count === 0) return COLLAPSED_HEIGHT + 44;
    return Math.min(MAX_EXPANDED_HEIGHT, COLLAPSED_HEIGHT + count * ROW_HEIGHT + 10);
  }

  syncLayoutHeight(root) {
    if (checking() || this.isFull || this.isDirFilter) return;
    root ??= layout();
    const block = findNode(root, BLOCK_ID);
    if (!block) return;
    const target = this.desiredHeight(root);
    if (this.lastAppliedHeight === target && Math.round(block.size?.px ?? 0) === target) return;
    this.lastAppliedHeight = target;
    run("layout.resize", { id: BLOCK_ID, px: target });
  }

  async close() {
    for (const watch of this.fileWatches?.values() || []) watch.pending.cancel();
    this.fileWatches?.clear();
    if (this.searchInput) {
      this.searchInput.release();
      this.searchInput = null;
    }
    if (this.dirSearchInput) {
      this.dirSearchInput.release();
      this.dirSearchInput = null;
    }
    if (props()?.contextMenu || props()?.preview || props()?.dirFilter) {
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
    if (this.expanded) this.refresh(cx);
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
    if (!active) {
      this.wasInlineFullActive = false;
      return;
    }
    const navSig = activeNavSignature();
    const panelHidden = Boolean(findNode(root, "panel")?.hidden);

    if (!this.wasInlineFullActive) {
      this.wasInlineFullActive = true;
      this.navAtFullOpen = navSig;
      this.panelHiddenAtFullOpen = panelHidden;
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
    if (!liveTerms.length && !this.lastLiveAddresses.size) return;
    const agentByAddr = new Map();
    const paneByTerm = new Map();
    const tabMap = new Map();
    if (liveTerms.length) {
      for (const agent of agents()) agentByAddr.set(agent.address, agent);
      for (const pane of panes()) {
        if (pane.terminal) paneByTerm.set(pane.terminal, pane);
      }
      for (const space of spaces()) {
        for (const tab of space.tabs ?? []) tabMap.set(tab.id, { tab, space });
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
    let hadClosed = false;
    for (const addr of this.lastLiveAddresses) {
      if (!liveSet.has(addr)) {
        hadClosed = true;
        break;
      }
    }
    this.lastLiveAddresses = liveSet;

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
          this.lastSharedRev = writeSharedStore({ ...store, live: trimmedLive }, store);
        });
      }
    }

    if (hadClosed && !checking()) {
      if (this.refreshing) this.refreshPending = true;
      else this.refresh(cx);
    }
  }

  // One-shot invalidation: while files are changing we do not continuously
  // re-arm a recursive watch. Any failure falls back to normal scanning.
  watchFileStores(cx, homeDir, platform) {
    if (this.isFull || !homeDir || typeof watchFolder !== "function") return;
    const sep = platform === "windows" ? "\\" : "/";
    for (const [agent, dir] of [["droid", ".factory/sessions"], ["pi", ".pi/agent/sessions"]]) {
      if (this.fileWatches.has(agent)) continue;
      try {
        const pending = watchFolder(homeDir + sep + dir.replaceAll("/", sep));
        this.fileWatches.set(agent, { pending });
        cx.spawn(async () => {
          try {
            await pending;
          } catch {} finally {
            this.fileWatches.delete(agent);
          }
        });
      } catch {}
    }
  }

  refresh(cx, { forceRescan = false, showSpinner = false, poll = false } = {}) {
    if (checking()) return;
    if (this.refreshing) {
      if (forceRescan) {
        this.forcePending = true;
        this.manualRefreshing ||= showSpinner;
        if (showSpinner) cx.notify();
      }
      return;
    }
    this.refreshing = true;
    this.manualRefreshing = Boolean(showSpinner);
    if (showSpinner) cx?.notify?.();
    cx.spawn(async (cx) => {
      try {
        const homeDir = home();
        const appHomeDir = appHome();
        const platform = window()?.platform ?? "windows";

        // Snapshot into local working copies so render() -> syncFromShared() during awaits
        // cannot clobber in-flight parsedCache or liveCache enrichment.
        const initialStore = readSharedStore(!this.isFull);
        const workingParsed = { ...this.parsedCache, ...initialStore.parsed };
        const workingLive = initialStore.live;
        for (const addr of this.dirtyLiveAddrs) {
          const local = this.liveCache[addr];
          if (local) {
            workingLive[addr] = mergeLiveEntry(workingLive[addr], local);
          }
        }

        const currentLocal = readLocalStore();
        const effectiveLastScanAt = Math.max(this.lastLocalScanAt, currentLocal.scannedAt);
        const existingLocalSessions =
          currentLocal.sessions.length > 0 ? currentLocal.sessions : this.localSessions;
        const hasIgnoredLocal = existingLocalSessions.some((s) => /git-commit/i.test(String(s?.title || "")));
        const shouldScanLocal =
          forceRescan ||
          !effectiveLastScanAt ||
          existingLocalSessions.length > MAX_MERGED_HISTORY_ITEMS ||
          hasIgnoredLocal ||
          Date.now() - effectiveLastScanAt >= LOCAL_SCAN_INTERVAL_MS;

        if (shouldScanLocal) this.watchFileStores(cx, homeDir, platform);
        const rescannedAddrs = forceRescan ? new Set() : null;
        const readCore = async () => {
          const live = this.lastLiveAddresses;
          const previous = this.coreCache.live;
          const quiet = poll && !this.dirtyLiveAddrs.size && previous?.size === live.size &&
            [...live].every((addr) => previous.has(addr));
          const core = await fetchCoreTerminals(readTextFile, hc, homeDir, platform, this.coreCache, quiet);
          this.coreCache.live = live;
          const finished = core.terminals.filter((t) => t.state === "finished");
          await enrichFinishedTerminals(finished, workingParsed, hc, forceRescan ? 20 : 10, rescannedAddrs);
          return { ...core, finished };
        };
        const [{ terminals: coreTerms, ok: coreFetchOk, finished: finishedTerms }, titleMap, localRes] = await Promise.all([
          readCore(),
          loadLocalAgentTitles(readTextFile, homeDir, platform, this.titleCache),
          shouldScanLocal
            ? fetchLocalAgentSessions(exec, appHomeDir, homeDir, platform, {
                watches: this.fileWatches, force: forceRescan,
              })
            : null,
        ]);
        this.titleMap = titleMap;

        const latestLocal = readLocalStore();
        if (localRes?.ok && localRes.scannedAt >= latestLocal.scannedAt) {
          this.localSessions = localRes.sessions;
          this.lastLocalScanAt = localRes.scannedAt;
          this.lastLocalRev = writeLocalStore(localRes.sessions, this.lastLocalScanAt, latestLocal);
        } else if (latestLocal.rev !== this.lastLocalRev && latestLocal.scannedAt) {
          this.localSessions = latestLocal.sessions;
          this.lastLocalScanAt = latestLocal.scannedAt;
          this.lastLocalRev = latestLocal.rev;
        }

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

        const latestStore = readSharedStore(!this.isFull);
        const nextDismissed = new Set(latestStore.dismissed);
        const storedHistory = latestStore.items;
        const nextParsed = { ...latestStore.parsed };
        for (const [addr, val] of Object.entries(workingParsed)) {
          if (rescannedAddrs?.has(addr) || !nextParsed[addr]) {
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

        const nextMerged = buildMergedHistory({
          coreTerminals: coreTerms,
          liveSnapshot: nextLive,
          storedHistory: filterHerdrPersistedItems(storedHistory),
          parsedCache: nextParsed,
          titleMap: this.titleMap,
          dismissedSet: nextDismissed,
          liveAddressSet,
          localAgentSessions: this.localSessions,
          maxItems: MAX_MERGED_HISTORY_ITEMS,
          allowLiveFallback: coreFetchOk,
        });
        const nextHerdrItems = filterHerdrPersistedItems(nextMerged);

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

        this.herdrItems = nextHerdrItems;
        this.dismissed = nextDismissed;
        this.updateDerivedCaches(nextMerged);
        this.liveCache = trimmedLive;
        this.parsedCache = trimParsedCache(nextParsed, 240);

        this.lastSharedRev = writeSharedStore({
          items: this.herdrItems,
          dismissed: [...this.dismissed],
          live: this.liveCache,
          parsed: this.parsedCache,
        }, latestStore);
        this.syncLayoutHeight();
      } catch {}
      this.refreshing = false;
      if (this.refreshPending || this.forcePending) {
        const force = Boolean(this.forcePending);
        this.refreshPending = this.forcePending = false;
        this.refresh(cx, { forceRescan: force, showSpinner: this.manualRefreshing });
        return;
      }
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
    const herdrItems = filterHerdrPersistedItems(store.items).filter(
      (x) => x.id !== item.id && (!item.address || x.address !== item.address),
    );
    this.dismissed = dismissed;
    this.herdrItems = herdrItems;
    this.lastSharedRev = writeSharedStore({
      ...store,
      items: herdrItems,
      dismissed: [...dismissed],
    }, store);
    this.rebuildMergedItems();
    if (this.hoveredId === item.id) this.hoveredId = null;
    if (this.selectedId === item.id) this.selectedId = null;
    this.syncLayoutHeight();
    cx.notify();
  }

  clearDismissed(cx) {
    const store = readSharedStore(!this.isFull);
    this.dismissed = new Set();
    this.lastSharedRev = writeSharedStore({
      ...store,
      dismissed: [],
    }, store);
    this.rebuildMergedItems();
    this.refresh(cx, { forceRescan: true });
  }

  armConfirmDelete(key, cx) {
    this.confirmDeleteKey = key;
    const seq = (this.confirmTimerSeq = (this.confirmTimerSeq || 0) + 1);
    cx.notify();
    if (!checking()) {
      cx.timer.after(4000, (cx) => {
        if (this.confirmTimerSeq === seq && this.confirmDeleteKey === key) {
          this.confirmDeleteKey = null;
          cx.notify();
        }
      });
    }
  }

  buildDirCountMap(homeDir = home()) {
    if (this.cachedDirCountsAll) return this.cachedDirCountsAll;
    const counts = new Map();
    for (const it of this.recentItems()) {
      if ((it._agentMeta || getAgentMeta(it.agent)).key === "shell") continue;
      const k = it._dirKey || normalizeDirGroupKey(it.cwd, homeDir);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    return counts;
  }

  collectItemsForDirs(dirKeys, homeDir = home()) {
    if (!dirKeys || dirKeys.size === 0) return [];
    return this.recentItems().filter(
      (it) =>
        (it._agentMeta || getAgentMeta(it.agent)).key !== "shell" &&
        dirKeys.has(it._dirKey || normalizeDirGroupKey(it.cwd, homeDir)),
    );
  }

  dismissByDirKeys(dirKeys, homeDir, cx) {
    if (!dirKeys || dirKeys.size === 0) return;
    const targets = this.collectItemsForDirs(dirKeys, homeDir);
    if (targets.length === 0) {
      this.confirmDeleteKey = null;
      cx?.notify?.();
      return;
    }

    const store = readSharedStore(!this.isFull && !this.isDirFilter);
    const dismissed = new Set(store.dismissed);
    const targetIds = new Set();
    const targetAddrs = new Set();
    for (const item of targets) {
      dismissed.add(item.id);
      targetIds.add(item.id);
      if (item.address) {
        dismissed.add(item.address);
        targetAddrs.add(item.address);
      }
    }

    const herdrItems = filterHerdrPersistedItems(store.items).filter(
      (x) => !targetIds.has(x.id) && (!x.address || !targetAddrs.has(x.address)),
    );
    this.dismissed = dismissed;
    this.herdrItems = herdrItems;
    this.lastSharedRev = writeSharedStore({
      ...store,
      items: herdrItems,
      dismissed: [...dismissed],
    }, store);

    // Drop deleted directories from active dir filter so the board doesn't show empty stale selection
    const curFilter = readDirFilter();
    let filterChanged = false;
    for (const k of dirKeys) {
      if (curFilter.delete(k)) filterChanged = true;
    }
    if (filterChanged) writeDirFilter(curFilter);

    this.confirmDeleteKey = null;
    this.rebuildMergedItems();
    if (this.hoveredId && targetIds.has(this.hoveredId)) this.hoveredId = null;
    if (this.selectedId && targetIds.has(this.selectedId)) this.selectedId = null;
    this.syncLayoutHeight();
    notify({
      title: "已按目录批量删除",
      body: `已移除 ${targets.length} 条会话（可点击「恢复已隐藏」撤销）`,
      level: "info",
      timeout: 3500,
    });
    cx?.notify?.();
  }

  openDirFilterPopup() {
    setShared(SHARED_OVERLAY_OPEN, true);
    openOverlay({
      mod: "session-history",
      kind: "popup",
      width: 370,
      height: 460,
      props: { dirFilter: true },
    });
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
            // Shared-store updates already notify the sidebar and full view.
            dismissed.add(item.id);
            if (item.address) dismissed.add(item.address);
            const items = filterHerdrPersistedItems(store.items).filter(
              (x) => x.id !== item.id && (!item.address || x.address !== item.address),
            );
            writeSharedStore({
              ...store,
              items,
              dismissed: [...dismissed],
            }, store);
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

  renderFullCard(item, t, timeCtx, platform) {
    const meta = item._agentMeta || getAgentMeta(item.agent);
    const pic = renderProgramIcon(meta, 11, meta.key === "shell" ? t.dim : (t.working ?? t.accent));
    const age = item.finishedAt ? formatDuration(timeCtx.now - item.finishedAt) : "";
    if (item._timeDay !== timeCtx.startOfToday) {
      item._timeDay = timeCtx.startOfToday;
      item._exactTime = item.finishedAt ? formatExactTime(item.finishedAt, timeCtx) : "";
    }
    const exactTime = item._exactTime;
    const hovered = this.hoveredId === item.id;
    const selected = this.selectedId === item.id;
    const showActions = hovered || selected;
    const resumable = Boolean(item.sessionId || item.resumeCmd);
    const displayCmd = item.displayCommand;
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

    const timeLabel = age && exactTime ? `${age} · ${exactTime}` : (age || exactTime);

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
        const next = on ? item.id : this.hoveredId === item.id ? null : this.hoveredId;
        if (next === this.hoveredId) return;
        this.hoveredId = next;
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

  renderDirFilterPopup(t, cx) {
    this.syncFromShared();
    const p = props();
    const homeDir = home();
    const baseList = this.visibleItems();
    const allGroups = this.cachedAllDirGroups || groupHistoryByDirectory(baseList, homeDir);
    const validKeySet = new Set(allGroups.map((g) => g.key));
    const rawSelected = readDirFilter();
    const effectiveSelected = new Set([...rawSelected].filter((k) => validKeySet.has(k)));

    const q = this.dirQuery.trim().toLowerCase();
    const visibleGroups = q
      ? allGroups.filter(
          (g) =>
            g.name.toLowerCase().includes(q) ||
            (g.subPath || "").toLowerCase().includes(q) ||
            (g.displayDir || "").toLowerCase().includes(q),
        )
      : allGroups;

    const dirCountsAll = this.buildDirCountMap(homeDir);
    let selectedTargetCount = 0;
    for (const k of effectiveSelected) {
      selectedTargetCount += dirCountsAll.get(k) || 0;
    }
    const isAllSelected = effectiveSelected.size === 0;
    const isBatchConfirm = this.confirmDeleteKey === "__popup_selected__";

    const close = () => {
      setShared(SHARED_OVERLAY_OPEN, false);
      closeOverlay(p.overlay);
    };

    const toggleDir = (key) => {
      const next = new Set(effectiveSelected);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      // Selecting every directory is equivalent to "全部" (empty filter)
      if (next.size >= allGroups.length && allGroups.length > 0) {
        writeDirFilter(new Set());
      } else {
        writeDirFilter(next);
      }
      this.confirmDeleteKey = null;
      cx.notify();
    };

    const checkbox = (checked) =>
      h_flex()
        .size(15)
        .flex_none()
        .rounded(4)
        .items_center()
        .justify_center()
        .border(1)
        .when(checked, (el) => el.bg(t.accent).border_color(t.accent))
        .when(!checked, (el) => el.bg(t.background).border_color(t.border))
        .when(checked, (el) =>
          el.child(svg("mods/workspace-chrome/check.svg").size(10).flex_none().text_color(t.accent_foreground ?? t.solid_foreground ?? t.background)),
        );

    return v_flex()
      .id("hist-dir-popup")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .p(10)
      .gap(8)
      .bg(t.popover)
      .text_size(12.5)
      .text_color(t.foreground)
      .on_key_down((e) => {
        if (e.key === "escape") close();
      })
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none().text_color(t.accent ?? t.muted))
              .child(div().font_semibold().text_size(13).child("目录过滤"))
              .child(
                div()
                  .text_size(11)
                  .text_color(t.dim)
                  .child(isAllSelected ? `全部 ${allGroups.length} 个` : `已选 ${effectiveSelected.size} / ${allGroups.length}`),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap(4)
              .when(!isAllSelected, (el) =>
                el.child(
                  div()
                    .id("hdp-reset-all")
                    .px(6)
                    .py(2)
                    .rounded(5)
                    .text_size(11)
                    .text_color(t.accent ?? t.muted)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click(() => {
                      writeDirFilter(new Set());
                      this.confirmDeleteKey = null;
                      cx.notify();
                    })
                    .child("全部"),
                ),
              )
              .child(
                div()
                  .id("hdp-close")
                  .size(22)
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(5)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click(close)
                  .child(svg("mods/workspace-chrome/x.svg").size(12)),
              ),
          ),
      )
      .child(
        h_flex()
          .w_full()
          .h(30)
          .flex_none()
          .px(8)
          .gap(6)
          .items_center()
          .rounded(7)
          .border(1)
          .border_color(this.dirSearchFocused ? t.accent : t.border)
          .bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
          .child(Input.new(this.dirSearchInput).flex_1().h_full().text_size(12).text_color(t.foreground))
          .when(Boolean(this.dirQuery), (el) =>
            el.child(
              div()
                .id("hdp-search-clear")
                .size(16)
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(4)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.dirQuery = "";
                  this.dirSearchInput?.set_value("");
                  cx.notify();
                })
                .child(svg("mods/workspace-chrome/x.svg").size(10)),
            ),
          ),
      )
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .w_full()
          .child(
            v_flex()
              .id("hdp-list")
              .size_full()
              .pr(10)
              .gap(2)
              .overflow_y_scroll()
              .when(!q, (el) =>
                el.child(
                  h_flex()
                    .id("hdp-row-all")
                    .w_full()
                    .h(32)
                    .px(8)
                    .gap(8)
                    .flex_none()
                    .items_center()
                    .rounded(7)
                    .cursor_pointer()
                    .when(isAllSelected, (r) => r.bg(t.selected))
                    .hover((s) => s.bg(isAllSelected ? t.selected : t.hover))
                    .on_click(() => {
                      writeDirFilter(new Set());
                      this.confirmDeleteKey = null;
                      cx.notify();
                    })
                    .child(checkbox(isAllSelected))
                    .child(div().flex_1().min_w(0).truncate().font_medium().child("全部目录"))
                    .child(
                      div()
                        .px(6)
                        .py(1)
                        .rounded(8)
                        .bg(t.raised)
                        .text_size(11)
                        .text_color(t.muted)
                        .child(String(baseList.length)),
                    ),
                ),
              )
              .when(!q && visibleGroups.length > 0, (el) => el.child(div().h(1).mx(4).my(2).bg(t.border).flex_none()))
              .when(visibleGroups.length === 0, (el) =>
                el.child(
                  div()
                    .px(8)
                    .py(18)
                    .text_size(12)
                    .text_color(t.dim)
                    .child("没有匹配的目录"),
                ),
              )
              .children(
                visibleGroups.map((grp, idx) => {
                  const checked = effectiveSelected.has(grp.key);
                  const delKey = `dir:${grp.key}`;
                  const confirming = this.confirmDeleteKey === delKey;
                  const dirAllCount = dirCountsAll.get(grp.key) || grp.items.length;
                  return h_flex()
                    .id(`hdp-dir-${idx}`)
                    .w_full()
                    .px(8)
                    .py(5)
                    .gap(8)
                    .flex_none()
                    .items_center()
                    .rounded(7)
                    .cursor_pointer()
                    .when(checked, (r) => r.bg(t.selected))
                    .hover((s) => s.bg(checked ? t.selected : t.hover))
                    .on_click(() => toggleDir(grp.key))
                    .child(checkbox(checked))
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(1)
                        .child(div().w_full().truncate().text_size(12.5).text_color(t.foreground).child(grp.name))
                        .child(
                          div()
                            .w_full()
                            .truncate()
                            .text_size(10.5)
                            .text_color(t.dim)
                            .child(grp.subPath || grp.displayDir || "—"),
                        ),
                    )
                    .child(
                      div()
                        .px(5)
                        .py(1)
                        .flex_none()
                        .rounded(8)
                        .bg(t.raised)
                        .text_size(11)
                        .text_color(t.muted)
                        .child(String(grp.items.length)),
                    )
                    .child(
                      h_flex()
                        .id(`hdp-del-${idx}`)
                        .h(22)
                        .px(confirming ? 6 : 5)
                        .flex_none()
                        .items_center()
                        .justify_center()
                        .rounded(5)
                        .text_size(11)
                        .cursor_pointer()
                        .when(confirming, (b) => b.bg(t.blocked).text_color(t.solid_foreground ?? t.background))
                        .when(!confirming, (b) => b.text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.blocked)))
                        .tooltip(confirming ? `再次点击确认删除该目录全部 ${dirAllCount} 条会话` : `批量删除该目录 (${dirAllCount} 条)`)
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          if (confirming) {
                            this.dismissByDirKeys(new Set([grp.key]), homeDir, cx);
                          } else {
                            this.armConfirmDelete(delKey, cx);
                          }
                        })
                        .child(confirming ? `确认(${dirAllCount})` : svg("mods/workspace-chrome/x.svg").size(11)),
                    );
                }),
              ),
          )
          .child(Scrollbar.vertical("hdp-list").mode("always").absolute().inset_0()),
      )
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .pt(6)
          .border_t(1)
          .border_color(t.border)
          .items_center()
          .justify_between()
          .gap(8)
          .when(effectiveSelected.size > 0 && selectedTargetCount > 0, (el) =>
            el.child(
              h_flex()
                .id("hdp-batch-del")
                .h(28)
                .px(10)
                .items_center()
                .rounded(6)
                .text_size(11.5)
                .cursor_pointer()
                .when(isBatchConfirm, (b) => b.bg(t.blocked).text_color(t.solid_foreground ?? t.background).font_medium())
                .when(!isBatchConfirm, (b) =>
                  b.border(1).border_color(t.border).text_color(t.blocked).hover((s) => s.bg(t.hover)),
                )
                .on_click((_e, cx) => {
                  if (isBatchConfirm) {
                    this.dismissByDirKeys(effectiveSelected, homeDir, cx);
                  } else {
                    this.armConfirmDelete("__popup_selected__", cx);
                  }
                })
                .child(isBatchConfirm ? `确认删除 ${selectedTargetCount} 条？` : `批量删除已选 (${selectedTargetCount})`),
            ),
          )
          .when(effectiveSelected.size === 0 || selectedTargetCount === 0, (el) =>
            el.child(div().text_size(11).text_color(t.dim).child("多选目录可过滤或批量删除")),
          )
          .child(
            h_flex()
              .id("hdp-done")
              .h(28)
              .px(12)
              .items_center()
              .rounded(6)
              .bg(t.selected)
              .text_size(12)
              .text_color(t.foreground)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click(close)
              .child("完成"),
          ),
      );
  }

  renderDirColumn(grp, idx, colWidth, t, timeCtx, platform, homeDir, dirAllCount) {
    const delKey = `col:${grp.key}`;
    const confirming = this.confirmDeleteKey === delKey;
    const totalCount = dirAllCount || grp.items.length;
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
              .gap(6)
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
              )
              .child(
                h_flex()
                  .id(`hist-dir-del-${idx}`)
                  .h(20)
                  .px(confirming ? 6 : 4)
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .rounded(5)
                  .text_size(10.5)
                  .cursor_pointer()
                  .when(confirming, (b) => b.bg(t.blocked).text_color(t.solid_foreground ?? t.background).font_medium())
                  .when(!confirming, (b) => b.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.blocked)))
                  .tooltip(confirming ? `再次点击确认批量删除该目录全部 ${totalCount} 条会话` : `批量删除该目录全部 ${totalCount} 条会话`)
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    if (confirming) {
                      this.dismissByDirKeys(new Set([grp.key]), homeDir, cx);
                    } else {
                      this.armConfirmDelete(delKey, cx);
                    }
                  })
                  .child(confirming ? `删 ${totalCount} 条?` : svg("mods/workspace-chrome/x.svg").size(11)),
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
          .children(grp.items.map((item) => this.renderFullCard(item, t, timeCtx, platform))),
      );
  }

  boardData(homeDir) {
    const rawDirFilter = readDirFilter();
    const cache = this.boardCache;
    if (cache && cache.query === this.query && cache.agent === this.agentFilter &&
        cache.dirs.size === rawDirFilter.size && [...rawDirFilter].every((key) => cache.dirs.has(key))) {
      return cache;
    }

    const baseList = this.visibleItems();
    const allDirGroups = this.cachedAllDirGroups || groupHistoryByDirectory(baseList, homeDir);
    const validDirKeySet = new Set(allDirGroups.map((g) => g.key));
    const effectiveSelectedDirs = new Set([...rawDirFilter].filter((k) => validDirKeySet.has(k)));
    const dirFilteredBase =
      effectiveSelectedDirs.size > 0
        ? baseList.filter((it) => effectiveSelectedDirs.has(it._dirKey || normalizeDirGroupKey(it.cwd, homeDir)))
        : baseList;

    const agentCounts = new Map();
    for (const item of dirFilteredBase) {
      const key = (item._agentMeta || getAgentMeta(item.agent)).key;
      agentCounts.set(key, (agentCounts.get(key) || 0) + 1);
    }
    if (this.agentFilter !== "all" && !agentCounts.has(this.agentFilter)) {
      this.agentFilter = "all";
    }

    const dirCountsAll = this.buildDirCountMap(homeDir);
    let selectedDirTargetCount = 0;
    for (const k of effectiveSelectedDirs) {
      selectedDirTargetCount += dirCountsAll.get(k) || 0;
    }
    const dirFilterLabel =
      effectiveSelectedDirs.size === 0
        ? `目录: 全部 (${allDirGroups.length})`
        : effectiveSelectedDirs.size === 1
          ? `目录: ${allDirGroups.find((g) => effectiveSelectedDirs.has(g.key))?.name || "1 个"}`
          : `目录: 已选 ${effectiveSelectedDirs.size} / ${allDirGroups.length}`;

    const filtered = this.filteredFullItems(dirFilteredBase);
    const groups = filtered.length === baseList.length ? allDirGroups : groupHistoryByDirectory(filtered, homeDir);
    const agentKeys = [...agentCounts.entries()].sort((a, b) => b[1] - a[1]);
    this.boardCache = {
      query: this.query, agent: this.agentFilter, dirs: rawDirFilter,
      baseList, dirFilteredBase, effectiveSelectedDirs, selectedDirTargetCount,
      dirFilterLabel, filtered, groups, dirCountsAll, agentKeys,
    };
    return this.boardCache;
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
          cx.timer.after(60, (cx) => this.refresh(cx));
        } else if (!nowActive) {
          this.wasInlineFullActive = false;
        }
      }
    }

    const timeCtx = makeTimeContext(Date.now());
    const homeDir = home();
    const platform = window()?.platform ?? "windows";
    const {
      baseList, dirFilteredBase, effectiveSelectedDirs, selectedDirTargetCount,
      dirFilterLabel, filtered, groups, dirCountsAll, agentKeys,
    } = this.boardData(homeDir);
    const isToolbarBatchConfirm = this.confirmDeleteKey === "__toolbar_selected__";
    const colWidth = this.computeFullColumnWidth();
    const searchWidth = this.fullWidth === "narrow" ? 220 : this.fullWidth === "wide" ? 340 : 280;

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
              .id("history-dir-filter-btn")
              .h(32)
              .px(10)
              .gap(6)
              .flex_none()
              .items_center()
              .rounded(8)
              .border(1)
              .border_color(effectiveSelectedDirs.size > 0 ? t.accent : t.border)
              .bg(effectiveSelectedDirs.size > 0 ? t.selected : t.background)
              .text_size(12)
              .text_color(effectiveSelectedDirs.size > 0 ? t.foreground : t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(effectiveSelectedDirs.size > 0 ? t.selected : t.hover).text_color(t.foreground))
              .tooltip("按目录多选过滤或批量删除")
              .on_click(() => this.openDirFilterPopup())
              .child(svg("mods/workspace-chrome/folder.svg").size(13).flex_none().text_color(effectiveSelectedDirs.size > 0 ? t.accent : t.dim))
              .child(div().max_w(160).truncate().child(dirFilterLabel))
              .when(effectiveSelectedDirs.size > 0, (el) =>
                el.child(
                  div()
                    .id("history-dir-filter-clear")
                    .size(16)
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(4)
                    .text_color(t.dim)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .tooltip("重置为全部目录")
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      writeDirFilter(new Set());
                      this.confirmDeleteKey = null;
                      cx.notify();
                    })
                    .child(svg("mods/workspace-chrome/x.svg").size(10)),
                ),
              )
              .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(t.dim)),
          )
          .when(effectiveSelectedDirs.size > 0 && selectedDirTargetCount > 0, (el) =>
            el.child(
              h_flex()
                .id("history-dir-batch-del-btn")
                .h(32)
                .px(10)
                .gap(5)
                .flex_none()
                .items_center()
                .rounded(8)
                .border(1)
                .cursor_pointer()
                .text_size(12)
                .when(isToolbarBatchConfirm, (b) =>
                  b.bg(t.blocked).border_color(t.blocked).text_color(t.solid_foreground ?? t.background).font_medium(),
                )
                .when(!isToolbarBatchConfirm, (b) =>
                  b.bg(t.background).border_color(t.border).text_color(t.blocked).hover((s) => s.bg(t.hover)),
                )
                .tooltip(
                  isToolbarBatchConfirm
                    ? `再次点击确认批量删除已选 ${effectiveSelectedDirs.size} 个目录的全部 ${selectedDirTargetCount} 条会话`
                    : `批量删除已选 ${effectiveSelectedDirs.size} 个目录的全部会话`,
                )
                .on_click((_e, cx) => {
                  if (isToolbarBatchConfirm) {
                    this.dismissByDirKeys(effectiveSelectedDirs, homeDir, cx);
                  } else {
                    this.armConfirmDelete("__toolbar_selected__", cx);
                  }
                })
                .child(
                  isToolbarBatchConfirm
                    ? `确认删除 ${selectedDirTargetCount} 条？`
                    : `批量删除目录 (${selectedDirTargetCount})`,
                ),
            ),
          )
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
              .on_click((_e, cx) => this.refresh(cx, { forceRescan: true, showSpinner: true }))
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
                .child(div().text_size(11).text_color(t.dim).child(String(dirFilteredBase.length))),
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
                .child(this.query.trim() || effectiveSelectedDirs.size > 0 ? "没有匹配的历史会话" : "最近 30 天暂无 Agent 历史会话"),
            )
            .child(
              div()
                .text_size(12)
                .text_color(t.dim)
                .child(
                  this.query.trim() || effectiveSelectedDirs.size > 0
                    ? "请尝试其他关键词或切换目录/Agent 筛选条件"
                    : "关闭终端或 Agent 标签页后会自动记录在这里",
                ),
            )
        : div()
            .relative()
            .flex_1()
            .min_h(0)
            .w_full()
            .bg(t.canvas)
            .child(
              h_flex()
                .id("history-full-board-scroll")
                .size_full()
                .px(14)
                .pt(inline ? 2 : 12)
                .pb(18)
                .gap(12)
                .overflow_x_scroll()
                .children(
                  groups.map((grp, idx) =>
                    this.renderDirColumn(grp, idx, colWidth, t, timeCtx, platform, homeDir, dirCountsAll.get(grp.key)),
                  ),
                ),
            )
            .child(Scrollbar.horizontal("history-full-board-scroll").mode("always").absolute().inset_0());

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
    const meta = item._agentMeta || getAgentMeta(item.agent);
    const pic = renderProgramIcon(meta, 16, t.foreground);
    const dir = item._shortDir ??= formatCwd(item.cwd, homeDir);
    const age = item.finishedAt ? formatDuration(now - item.finishedAt) : "";
    const hovered = this.hoveredId === item.id;
    const resumable = Boolean(item.sessionId || item.resumeCmd);
    if (!item._tooltip) {
      const tip = [item.title || meta.name];
      if (item.cwd) tip.push(item.cwd);
      tip.push(item.displayCommand ? "Resume: " + item.displayCommand : "Click to open folder in a new tab");
      item._tooltip = tip.join("\n");
    }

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
      .tooltip(item._tooltip)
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
    const p = props();
    if (p?.contextMenu) return this.renderContextMenu(t);
    if (p?.preview) return this.renderPreviewDialog(t);
    if (p?.dirFilter) return this.renderDirFilterPopup(t, cx);
    if (this.isFull) return this.renderFullView(t, cx);

    this.syncFromShared();
    this.checkPendingTabSelect();
    this.observeLiveState(cx);

    const root = layout();
    const fullActive = isInlineFullActive(root) || Boolean(shared(SHARED_FULL_OVERLAY_OPEN));
    this.syncAutoReturn(root);

    // Auto-collapse sidebar list only when NOT in fullscreen mode
    if (this.expanded && !fullActive && !shared(SHARED_OVERLAY_OPEN) && this.focusAtExpand && focusSignature() !== this.focusAtExpand) {
      this.expanded = false;
      this.hoveredId = null;
      this.focusAtExpand = "";
      this.saveUi();
    }

    const collapsedSidebar = isSidebarNarrow(root);
    const list = this.visibleItems();
    const totalCount = list.length;

    // Keep container height in sync whenever count or sidebar width changes
    this.syncLayoutHeight(root);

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
    const homeDir = this.cachedHome;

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
                  .child("No recent agent sessions."),
              ),
            )
            .when(list.length > 0, (listEl) =>
              listEl
                .children(list.slice(0, SIDEBAR_MAX_ITEMS).map((item) => this.renderRow(item, t, now, homeDir)))
                .when(list.length > SIDEBAR_MAX_ITEMS, (el) =>
                  el.child(
                    h_flex()
                      .id("history-show-all-footer")
                      .h(30)
                      .px(8)
                      .mt(2)
                      .flex_none()
                      .items_center()
                      .justify_center()
                      .rounded(7)
                      .text_size(11.5)
                      .text_color(t.muted)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .on_click((_e, cx) => {
                        this.collapse(cx);
                        this.showFull();
                      })
                      .child(`查看全部 ${list.length} 条历史会话 →`),
                  ),
                ),
            ),
        ),
      )
      .child(headerRow);
  }
}
