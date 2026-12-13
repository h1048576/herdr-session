// Collapsible "History" panel above Settings in Herdr's left sidebar.
// Tracks recently closed herdr-app / herdr-core terminal & agent sessions,
// and resumes them in a new tab on click.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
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

import { normalizeAgentKey, buildLaunchArgs, formatDisplayResumeCommand } from "./resume.js";
import {
  STORAGE_HISTORY,
  STORAGE_PARSED,
  STORAGE_DISMISSED,
  STORAGE_LIVE,
  STORAGE_UI,
  getAgentMeta,
  loadJson,
  saveJson,
  formatDuration,
  formatCwd,
  loadLocalAgentTitles,
  fetchCoreTerminals,
  enrichFinishedTerminals,
  buildMergedHistory,
} from "./sessions.js";

const BLOCK_ID = "history";
const COLLAPSED_HEIGHT = 37;
const MAX_EXPANDED_HEIGHT = 268;
const ROW_HEIGHT = 46;
const SHARED_PENDING_TAB = "sessionHistory.pendingTab";
const SHARED_OVERLAY_OPEN = "sessionHistory.overlayOpen";

function focusSignature() {
  const f = focused();
  if (!f) return "";
  return `${f.space ?? ""}|${f.tab ?? ""}|${f.pane ?? ""}|${f.terminal ?? ""}|${f.agent ?? ""}`;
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

function renderProgramIcon(meta, size, color) {
  if (!meta?.icon) return null;
  return meta.tint
    ? svg(meta.icon).size(size).flex_none().text_color(color)
    : image(meta.icon).w(size).h(size).flex_none();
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
  init(initialProps, cx) {
    // 1. Context menu overlay mode
    if (initialProps?.contextMenu) {
      this.handle = cx.focus_handle();
      this.handle.focus();
      return;
    }

    // 2. Output preview dialog mode
    if (initialProps?.preview) {
      this.previewLines = "Loading terminal snapshot…";
      this.previewLoading = true;
      this.handle = cx.focus_handle();
      this.handle.focus();
      if (!checking() && initialProps.item?.address) {
        cx.spawn(async (cx) => {
          try {
            const r = await hc(["read", initialProps.item.address]);
            if (r.code === 0 && r.stdout) {
              const allLines = r.stdout.replace(/\r\n/g, "\n").split("\n");
              this.previewLines = allLines.slice(-120).join("\n").trim() || "(empty snapshot)";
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

    // 3. Main sidebar panel mode
    const ui = loadJson(STORAGE_UI, {});
    this.expanded = false;
    this.onlyResumable = Boolean(ui.onlyResumable);
    this.hoveredId = null;
    this.refreshing = false;
    this.lastAppliedHeight = null;
    this.lastLiveKey = "";
    this.focusAtExpand = "";

    this.items = loadJson(STORAGE_HISTORY, []);
    if (!Array.isArray(this.items)) this.items = [];
    this.parsedCache = loadJson(STORAGE_PARSED, {});
    if (!this.parsedCache || typeof this.parsedCache !== "object" || Array.isArray(this.parsedCache)) {
      this.parsedCache = {};
    }
    this.dismissed = new Set(loadJson(STORAGE_DISMISSED, []));
    this.liveCache = loadJson(STORAGE_LIVE, {});
    if (!this.liveCache || typeof this.liveCache !== "object" || Array.isArray(this.liveCache)) {
      this.liveCache = {};
    }
    this.titleMap = new Map();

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

  saveUi() {
    saveJson(STORAGE_UI, {
      expanded: this.expanded,
      onlyResumable: this.onlyResumable,
    });
  }

  visibleItems() {
    if (!this.onlyResumable) return this.items;
    return this.items.filter((it) => Boolean(it.sessionId || (it.agent && it.agent !== "shell")));
  }

  desiredHeight() {
    if (isSidebarNarrow() || !this.expanded) return COLLAPSED_HEIGHT;
    const count = this.visibleItems().length;
    if (count === 0) return COLLAPSED_HEIGHT + 44;
    return Math.min(MAX_EXPANDED_HEIGHT, COLLAPSED_HEIGHT + count * ROW_HEIGHT + 10);
  }

  syncLayoutHeight() {
    if (checking()) return;
    const block = findNode(layout(), BLOCK_ID);
    if (!block) return;
    const target = this.desiredHeight();
    if (this.lastAppliedHeight === target && Math.round(block.size?.px ?? 0) === target) return;
    this.lastAppliedHeight = target;
    run("layout.resize", { id: BLOCK_ID, px: target });
  }

  async close() {
    if (props()?.contextMenu || props()?.preview) {
      setShared(SHARED_OVERLAY_OPEN, false);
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
        prev.cwd !== next.cwd ||
        prev.paneName !== next.paneName ||
        prev.tabName !== next.tabName ||
        prev.title !== next.title
      ) {
        this.liveCache[addr] = next;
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
      // Keep live cache bounded
      const entries = Object.entries(this.liveCache);
      if (entries.length > 200) {
        entries
          .sort((a, b) => (a[1]?.lastSeenAt || 0) - (b[1]?.lastSeenAt || 0))
          .slice(0, entries.length - 200)
          .forEach(([k]) => delete this.liveCache[k]);
      }
      saveJson(STORAGE_LIVE, this.liveCache);
    }

    if (hadClosed && !checking() && !this.refreshing) {
      this.refresh(cx, false);
    }
  }

  refresh(cx, forceRescan = false) {
    if (checking() || this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      try {
        const homeDir = home();
        const platform = window()?.platform ?? "windows";

        const [coreTerms, titleMap] = await Promise.all([
          fetchCoreTerminals(readTextFile, hc, homeDir, platform),
          loadLocalAgentTitles(readTextFile, homeDir, platform),
        ]);
        this.titleMap = titleMap;

        const finishedTerms = coreTerms.filter((t) => t.state === "finished");
        if (forceRescan) {
          for (const t of finishedTerms) {
            if (t.reported || t.turn > 0) delete this.parsedCache[t.address];
          }
        }

        const parsedDirty = await enrichFinishedTerminals(finishedTerms, this.parsedCache, hc, forceRescan ? 20 : 10);
        if (parsedDirty) saveJson(STORAGE_PARSED, this.parsedCache);

        const liveAddressSet = new Set(
          terminals()
            .filter((t) => t.state === "live")
            .map((t) => t.address),
        );
        for (const t of coreTerms) {
          if (t.state === "live") liveAddressSet.add(t.address);
        }

        this.items = buildMergedHistory({
          coreTerminals: coreTerms,
          liveSnapshot: this.liveCache,
          storedHistory: this.items,
          parsedCache: this.parsedCache,
          titleMap: this.titleMap,
          dismissedSet: this.dismissed,
          liveAddressSet,
        });
        saveJson(STORAGE_HISTORY, this.items);
        this.syncLayoutHeight();
      } catch {}
      this.refreshing = false;
      cx.notify();
    });
  }

  resumeSession(item, mode = "tab", cx = null) {
    if (!item) return;
    const platform = window()?.platform ?? "windows";
    const activeSpace = spaces().find((s) => s.active);
    const folder = item.cwd || home();

    // Auto-collapse History after launching/resuming a session
    if (props()?.contextMenu || props()?.preview) {
      run("session-history.collapse");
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
    this.dismissed.add(item.id);
    if (item.address) this.dismissed.add(item.address);
    this.items = this.items.filter((x) => x.id !== item.id);
    saveJson(STORAGE_DISMISSED, [...this.dismissed]);
    saveJson(STORAGE_HISTORY, this.items);
    if (this.hoveredId === item.id) this.hoveredId = null;
    this.syncLayoutHeight();
    cx.notify();
  }

  clearDismissed(cx) {
    this.dismissed.clear();
    saveJson(STORAGE_DISMISSED, []);
    this.refresh(cx, true);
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
      .when(Boolean(item?.address), (el) =>
        el.child(
          menuRow("hm-preview", "mods/workspace-chrome/file-text.svg", "View last output", () => {
            setShared(SHARED_OVERLAY_OPEN, true);
            openOverlay({
              mod: "session-history",
              kind: "dialog",
              width: 680,
              height: 460,
              props: { preview: true, item },
            });
          }),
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
            const dismissed = new Set(loadJson(STORAGE_DISMISSED, []));
            dismissed.add(item.id);
            if (item.address) dismissed.add(item.address);
            saveJson(STORAGE_DISMISSED, [...dismissed]);
            const list = loadJson(STORAGE_HISTORY, []).filter((x) => x.id !== item.id);
            saveJson(STORAGE_HISTORY, list);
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

    this.checkPendingTabSelect();
    this.observeLiveState(cx);

    // Auto-collapse when focus moves to another pane/tab/space/agent
    const currentFocus = focusSignature();
    if (this.expanded && !shared(SHARED_OVERLAY_OPEN) && this.focusAtExpand && currentFocus !== this.focusAtExpand) {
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
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .cursor_pointer()
            .tooltip(`History (${totalCount})`)
            .on_click((_e, cx) => this.toggleExpanded(cx))
            .child(svg("mods/workspace-chrome/clock.svg").size(14)),
        );
    }

    const now = Date.now();
    const homeDir = home();

    // Collapsible header row aligned pixel-for-pixel with Settings in sidebar-footer:
    // outer px(8), inner h(28) px(8) gap(9), 14px leading icon + 13px label.
    const headerRow = h_flex()
      .px(8)
      .py(4)
      .flex_none()
      .child(
        h_flex()
          .id("history-header")
          .w_full()
          .h(28)
          .px(8)
          .gap(9)
          .items_center()
          .justify_between()
          .rounded(8)
          .cursor_pointer()
          .text_color(this.expanded ? t.foreground : t.muted)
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
              .gap(6)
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
      );

    return v_flex()
      .id("history-root")
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(this.expanded, (el) =>
        el.on_mouse_down_out((_e, cx) => {
          if (shared(SHARED_OVERLAY_OPEN)) return;
          this.collapse(cx);
        }),
      )
      .child(headerRow)
      .when(this.expanded, (el) =>
        el.child(
          v_flex()
            .id("history-list")
            .flex_1()
            .min_h(0)
            .px(8)
            .pb(6)
            .gap(1)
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
      );
  }
}
