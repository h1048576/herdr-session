// Session discovery, enrichment, persistence, and formatting helpers.

import {
  normalizeAgentKey,
  extractAlmaSession,
  extractResumeFromArgv,
  parseScreenForResume,
  formatDisplayResumeCommand,
} from "./resume.js";

export const SHARED_STORE = "sessionHistory.store.v1";
export const SHARED_LOCAL_STORE = "sessionHistory.local.v1";
export const STORAGE_HISTORY = "herdr.sessionHistory.items.v3";
export const STORAGE_PARSED = "herdr.sessionHistory.parsed.v3";
export const STORAGE_DISMISSED = "herdr.sessionHistory.dismissed.v1";
export const STORAGE_LIVE = "herdr.sessionHistory.live.v2";
export const STORAGE_UI = "herdr.sessionHistory.ui.v1";

export const MAX_HISTORY_ITEMS = 100;
export const MAX_VISIBLE_HISTORY_ITEMS = 100;
export const MAX_MERGED_HISTORY_ITEMS = 150;
export const MAX_HISTORY_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PARSED_CACHE = 240;
const IGNORED_PROMPT_RE = /git-commit/i;

export function isIgnoredHistoryItem(item) {
  if (!item || typeof item !== "object") return false;
  return (
    IGNORED_PROMPT_RE.test(String(item.title || "")) ||
    IGNORED_PROMPT_RE.test(String(item.parsedTitle || "")) ||
    IGNORED_PROMPT_RE.test(String(item.rawTitle || ""))
  );
}

export const AGENT_META = {
  antigravity: { name: "Antigravity", icon: "icons/antigravity.svg", tint: false },
  claude: { name: "Claude Code", icon: "icons/claude.svg", tint: false },
  codex: { name: "Codex", icon: "icons/codex.svg", tint: false },
  opencode: { name: "OpenCode", icon: "icons/opencode.svg", tint: true },
  pi: { name: "Pi", icon: "icons/pi.svg", tint: true },
  omp: { name: "oh-my-pi", icon: "icons/omp.svg", tint: true },
  gemini: { name: "Gemini", icon: "icons/gemini.svg", tint: true },
  cursor: { name: "Cursor", icon: "icons/cursor.svg", tint: true },
  copilot: { name: "Copilot", icon: "icons/copilot.svg", tint: true },
  grok: { name: "Grok", icon: "icons/grok.svg", tint: true },
  kimi: { name: "Kimi", icon: "icons/kimi.svg", tint: false },
  qoder: { name: "Qoder", icon: "icons/qoder.svg", tint: true },
  droid: { name: "Droid", icon: "icons/agent.svg", tint: true },
  shell: { name: "Terminal", icon: "icons/shell.svg", tint: true },
};

const AGENT_BY_KEY = new Map(
  Object.entries(AGENT_META).map(([key, meta]) => [key, Object.freeze({ key, ...meta })]),
);

export function getAgentMeta(agentKey) {
  return AGENT_BY_KEY.get(normalizeAgentKey(agentKey)) || AGENT_BY_KEY.get("shell");
}

export function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  return `${Math.floor(d / 30)}mo`;
}

const MAX_CWD_LEN = 26;

export function shortenCwd(path) {
  if (!path || path.length <= MAX_CWD_LEN) return path;

  const win = path.match(/^([A-Za-z]:)[\\/](.*)$/);
  if (win) {
    const drive = win[1];
    const parts = win[2].split(/[\\/]+/).filter(Boolean);
    if (parts.length > 2) {
      const short = `${drive}\\...\\${parts.slice(-2).join("\\")}`;
      if (short.length < path.length) return short;
    }
    return path;
  }

  if (path.startsWith("~/") || path.startsWith("~\\")) {
    const sep = path[1];
    const parts = path.slice(2).split(/[\\/]+/).filter(Boolean);
    if (parts.length > 2) {
      const short = `~${sep}...${sep}${parts.slice(-2).join(sep)}`;
      if (short.length < path.length) return short;
    }
    return path;
  }

  if (path.startsWith("/")) {
    const parts = path.slice(1).split("/").filter(Boolean);
    if (parts.length > 2) {
      const short = `/.../${parts.slice(-2).join("/")}`;
      if (short.length < path.length) return short;
    }
    return path;
  }

  return path;
}

export function formatCwd(cwd, homeDir, machine = null) {
  if (!cwd) return "";
  let display = cwd;
  if (!machine && homeDir) {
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
  return shortenCwd(display);
}

export function folderBasename(path) {
  if (!path) return "";
  const cleaned = path.replace(/[\\/]+$/, "");
  if (!cleaned) return path;
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

export function coreTerminalsPath(homeDir, platform) {
  if (!homeDir) return null;
  if (platform === "windows") {
    return `${homeDir}\\AppData\\Local\\herdr-core\\default\\terminals.json`;
  }
  if (platform === "macos") {
    return `${homeDir}/Library/Application Support/herdr-core/default/terminals.json`;
  }
  return `${homeDir}/.local/share/herdr-core/default/terminals.json`;
}

function joinPath(homeDir, rel, platform) {
  const sep = platform === "windows" ? "\\" : "/";
  return `${homeDir.replace(/[\\/]+$/, "")}${sep}${rel.replace(/[\\/]+/g, sep)}`;
}

/**
 * Load optional sessionId -> user prompt title lookup from local Claude/Codex history files.
 * Safe against missing or >1MiB files.
 */
export async function loadLocalAgentTitles(readTextFile, homeDir, platform, cache = {}) {
  const titles = new Map();
  if (!homeDir) return titles;

  const read = async (path) => {
    try {
      return await readTextFile(joinPath(homeDir, path, platform));
    } catch {
      return null;
    }
  };
  const [claudeRaw, codexRaw] = await Promise.all([read(".claude/history.jsonl"), read(".codex/history.jsonl")]);
  if (cache.titles && cache.claudeRaw === claudeRaw && cache.codexRaw === codexRaw) return cache.titles;

  const cleanPrompt = (rawText, pastedContents) => {
    let text = String(rawText ?? "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    // Expand Claude Code's `[Pasted text #1 +N lines]` placeholder when possible
    if (/^\[Pasted text #\d+[^\]]*\]$/.test(text) && pastedContents && typeof pastedContents === "object") {
      const first = Object.values(pastedContents)[0];
      const content = typeof first === "string" ? first : first?.content;
      if (content) {
        text = String(content).replace(/\s+/g, " ").trim();
      } else {
        return "";
      }
    }
    text = text.replace(/\[Image #\d+\]/g, "").replace(/\s+/g, " ").trim();
    if (/^\[Pasted text #\d+/.test(text)) return "";
    return text.length > 96 ? text.slice(0, 96) + "…" : text;
  };

  const parseJsonl = (raw, kind) => {
    if (!raw) return;
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (kind === "claude" && obj.sessionId && obj.display) {
          const text = cleanPrompt(obj.display, obj.pastedContents);
          if (text) titles.set(obj.sessionId, text);
        } else if (kind === "codex" && obj.session_id && obj.text && !titles.has(obj.session_id)) {
          const text = cleanPrompt(obj.text, null);
          if (text) titles.set(obj.session_id, text);
        }
      } catch {}
    }
  };

  parseJsonl(claudeRaw, "claude");
  parseJsonl(codexRaw, "codex");
  Object.assign(cache, { claudeRaw, codexRaw, titles });
  return titles;
}

/**
 * Scan local disk stores for Antigravity, Claude Code, Codex, Droid, and Pi sessions
 * via the bundled Node.js ESM helper script.
 */
export async function fetchLocalAgentSessions(exec, appHomeDir, homeDir, platform, options = {}) {
  const empty = { sessions: [], ok: false, scannedAt: 0, stats: {}, errors: {} };
  if (typeof exec !== "function" || !appHomeDir || !homeDir) return empty;

  const days = Number.isFinite(Number(options.days)) && Number(options.days) > 0 ? Number(options.days) : 30;
  const maxPerAgent =
    Number.isFinite(Number(options.maxPerAgent)) && Number(options.maxPerAgent) > 0
      ? Math.floor(Number(options.maxPerAgent))
      : MAX_VISIBLE_HISTORY_ITEMS;
  const maxTotal =
    Number.isFinite(Number(options.maxTotal)) && Number(options.maxTotal) > 0
      ? Math.floor(Number(options.maxTotal))
      : MAX_MERGED_HISTORY_ITEMS;
  const timeout =
    Number.isFinite(Number(options.timeout)) && Number(options.timeout) > 0 ? Number(options.timeout) : 15000;

  // Keep complete per-agent results in memory only while the folder watch is valid.
  // The global cap must be applied *after* mixing cached and fresh sessions.
  const watches = options.watches;
  const cached = new Map();
  const now = Date.now();
  for (const [agent, watch] of watches || []) {
    const age = now - watch.scannedAt;
    if (!options.force && watch.sessions && age >= 0 && age < 10 * 60 * 1000 &&
        watch.days === days && watch.limit === maxPerAgent) {
      cached.set(agent, watch);
    }
  }
  const scriptPath = joinPath(appHomeDir, "mods/session-history/scan-local-sessions.mjs", platform);
  try {
    const res = await exec(
      "node",
      [
        "--no-warnings",
        scriptPath,
        "--home",
        homeDir,
        "--days",
        String(days),
        "--max-per-agent",
        String(maxPerAgent),
        "--max-total",
        String(watches?.size ? Math.max(maxTotal, 5 * maxPerAgent) : maxTotal),
        ...[...cached.keys()].map((agent) => "--skip-" + agent),
      ],
      { timeout },
    );
    if (!res || res.code !== 0 || !res.stdout) return empty;

    const data = JSON.parse(res.stdout);
    if (!data || typeof data !== "object" || !Array.isArray(data.sessions)) return empty;

    const sessions = [];
    for (const raw of data.sessions) {
      if (!raw || typeof raw !== "object") continue;
      const agent = normalizeAgentKey(raw.agent);
      const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
      if (!agent || !sessionId) continue;
      sessions.push({
        agent,
        sessionId,
        title: typeof raw.title === "string" ? raw.title : "",
        cwd: typeof raw.cwd === "string" ? raw.cwd : "",
        createdAt: Number(raw.createdAt) || 0,
        finishedAt: Number(raw.finishedAt) || Number(raw.createdAt) || 0,
      });
    }

    const scannedAt = Number(data.scannedAt) || Date.now();
    const stats = data.stats && typeof data.stats === "object" ? data.stats : {};
    for (const [agent, watch] of cached) {
      if (watches.get(agent) !== watch) {
        // A file changed while the helper was running. Retry once without reuse.
        return fetchLocalAgentSessions(exec, appHomeDir, homeDir, platform, { ...options, force: true });
      }
      const recent = watch.sessions.filter((s) => s.finishedAt >= scannedAt - days * 86400000);
      sessions.push(...recent);
      stats[agent] = recent.length;
    }
    for (const [agent, watch] of watches || []) {
      if (cached.has(agent)) continue;
      watch.sessions = null;
      if (data.errors?.[agent] || data.ok === false) continue;
      const rows = sessions.filter((s) => s.agent === agent);
      if (rows.length === stats[agent]) {
        watch.sessions = rows;
        watch.scannedAt = scannedAt;
        watch.days = days;
        watch.limit = maxPerAgent;
      }
    }
    if (cached.size) {
      // Match the scanner's stable tie order, with Droid and Pi last.
      const order = { droid: 1, pi: 2 };
      sessions.sort((a, b) => b.finishedAt - a.finishedAt || (order[a.agent] || 0) - (order[b.agent] || 0));
    }
    return {
      sessions: sessions.slice(0, maxTotal),
      ok: Boolean(data.ok !== false),
      scannedAt,
      stats,
      errors: data.errors && typeof data.errors === "object" ? data.errors : {},
    };
  } catch {
    return empty;
  }
}

export function filterHerdrPersistedItems(items) {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item && (item.source !== "local-store" || Boolean(item.address)))
    .slice(0, MAX_HISTORY_ITEMS)
    .map((item) => {
      // Earlier versions stored view-only data alongside the session.
      if (!item._agentMeta) return item;
      const { _agentMeta, _displayDir, _dirKey, _displayCmd, _searchHay, ...record } = item;
      return record;
    });
}

function extractCoreResume(t) {
  const words = t?.resume?.words;
  const entries = [];
  if (words && typeof words === "object") {
    for (const w of Object.values(words)) {
      const rec = w?.record;
      if (!rec || !Array.isArray(rec.argv) || rec.argv.length === 0) continue;
      entries.push({ rec, time: Number(w.time || 0) });
    }
  }
  entries.sort((a, b) => b.time - a.time);

  for (const { rec } of entries) {
    const parsed = extractResumeFromArgv(rec.argv);
    if (parsed) {
      return {
        resumeArgv: rec.argv,
        resumeCwd: rec.reported_cwd || rec.owner_cwd || "",
        resumeAgent: parsed.agent,
        resumeSessionId: parsed.sessionId,
      };
    }
  }

  const latest = entries[0]?.rec || null;
  const fallbackParsed = extractResumeFromArgv(t?.argv);
  return {
    resumeArgv: latest ? latest.argv : [],
    resumeCwd: latest ? (latest.reported_cwd || latest.owner_cwd || "") : "",
    resumeAgent: fallbackParsed?.agent || null,
    resumeSessionId: fallbackParsed?.sessionId || null,
  };
}

/**
 * Read finished & live terminal records from herdr-core (terminals.json + hc ls --all).
 */
export async function fetchCoreTerminals(readTextFile, hc, homeDir, platform, cache = null, poll = false) {
  const byAddr = new Map();
  let ok = false;
  const listTerminals = async () => {
    try {
      return await hc(["ls", "--all", "--json"]);
    } catch {
      return null;
    }
  };
  // Only quiet timer ticks may reuse a successful two-source snapshot.
  // Do not extend its lifetime on a hit: hc-only changes still get a full poll.
  const now = Date.now();
  const reuse = poll && cache?.result && now >= cache.time && now - cache.time < 60000;
  const listing = reuse ? null : listTerminals();
  let snapshot = null;
  let listed = false;

  // 1. Try terminals.json directly (rich metadata: finished_ms, created_ms, last_cwd, labels, printed)
  const path = coreTerminalsPath(homeDir, platform);
  if (path) {
    try {
      const raw = await readTextFile(path);
      if (raw) {
        if (reuse && raw === cache.raw) return cache.result;
        const doc = JSON.parse(raw);
        if (doc && typeof doc === "object") {
          ok = true;
          snapshot = raw;
          const entries = Object.values(doc?.terminals ?? {});
          for (const t of entries) {
            if (!t?.address) continue;
            const resumeInfo = extractCoreResume(t);
            byAddr.set(t.address, {
              address: t.address,
              state: t.state || "finished",
              app: t.status?.app || null,
              argv: Array.isArray(t.argv) ? t.argv : [],
              resumeArgv: resumeInfo.resumeArgv,
              resumeCwd: resumeInfo.resumeCwd,
              resumeAgent: resumeInfo.resumeAgent,
              resumeSessionId: resumeInfo.resumeSessionId,
              reported: Boolean(t.reported),
              turn: Number(t.turn || 0),
              cwd: t.last_cwd || resumeInfo.resumeCwd || t.cwd || "",
              initialCwd: t.cwd || "",
              labels: t.labels || {},
              where: t.labels?.where || "",
              title: t.title || "",
              name: t.name || null,
              createdAt: Number(t.created_ms || 0),
              finishedAt: Number(t.finished_ms || t.status_ms || t.created_ms || 0),
              printed: Number(t.printed || 0),
            });
          }
        }
      }
    } catch {}
  }

  // 2. Also query `hc ls --all --json` as canonical fallback / supplement
  try {
    const r = await (listing || listTerminals());
    if (r?.code === 0 && r.stdout) {
      const data = JSON.parse(r.stdout);
      if (data && typeof data === "object") {
        ok = true;
        listed = Array.isArray(data.terminals);
        const list = listed ? data.terminals : [];
        for (const t of list) {
          if (!t?.address) continue;
          const existing = byAddr.get(t.address);
          if (existing) {
            existing.state = t.state || existing.state;
            if (!existing.app && t.agent && !/[\\/]|bash|zsh|fish|pwsh|cmd/i.test(t.agent)) {
              existing.app = t.agent;
            }
            if (!existing.cwd && t.cwd) existing.cwd = t.cwd;
            if (!existing.where && t.where) existing.where = t.where;
            if (typeof t.turn === "number" && t.turn > existing.turn) existing.turn = t.turn;
          } else {
            byAddr.set(t.address, {
              address: t.address,
              state: t.state || "finished",
              app: t.agent && !/[\\/]|bash|zsh|fish|pwsh|cmd/i.test(t.agent) ? t.agent : null,
              argv: [],
              resumeArgv: [],
              resumeCwd: "",
              resumeAgent: null,
              resumeSessionId: null,
              reported: Boolean(t.turn > 0 || (t.agent && !/[\\/]|bash|zsh|fish|pwsh|cmd/i.test(t.agent))),
              turn: Number(t.turn || 0),
              cwd: t.cwd || "",
              initialCwd: t.cwd || "",
              labels: {},
              where: t.where || "",
              title: "",
              name: t.name || null,
              createdAt: 0,
              finishedAt: 0,
              printed: 0,
            });
          }
        }
      }
    }
  } catch {}

  const result = { terminals: [...byAddr.values()], ok };
  if (cache) {
    cache.time = now;
    cache.raw = listed ? snapshot : null;
    cache.result = cache.raw ? result : null;
  }
  return result;
}

export function isTransientNoise(term, parsed) {
  if (parsed?.sessionId) return false;
  if (/(?:verify|check)-\d+/i.test(term.where || "") && term.turn === 0) return true;
  if (parsed?.agent) return false;
  if (term.reported || term.turn > 0) return false;
  if (extractAlmaSession(term.labels)) return false;
  if (term.name) return false;
  const dur = term.finishedAt && term.createdAt ? term.finishedAt - term.createdAt : 0;
  // Filter quick test/scratch shells that never printed real output or lasted < 12s.
  if (term.printed <= 2 || (dur > 0 && dur < 12000)) return true;
  return false;
}

function cleanWhereLabel(where) {
  if (!where || typeof where !== "string") return "";
  const parts = where.split("/").map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const tabPart = parts.slice(1).join(" / ");
    // Ignore default numeric tab names like "1", "2"
    if (!/^\d+$/.test(tabPart)) return tabPart;
  }
  return "";
}

function pickSessionTitle(item, titleMap) {
  // Prefer Codex's concise generated session title and local-store titles when available.
  if (item.parsedTitle && (item.agent === "codex" || item.source === "local-store")) {
    return item.parsedTitle;
  }
  if (item.sessionId && titleMap?.has(item.sessionId)) {
    return titleMap.get(item.sessionId);
  }
  if (item.parsedTitle) return item.parsedTitle;
  if (item.paneName) return item.paneName;
  if (item.tabName && !/^\d+$/.test(item.tabName)) return item.tabName;
  const whereTitle = cleanWhereLabel(item.where);
  if (whereTitle) return whereTitle;
  if (item.rawTitle && !/cmd\.exe|bash\.exe|pwsh\.exe|powershell/i.test(item.rawTitle)) {
    return item.rawTitle;
  }
  const meta = getAgentMeta(item.agent);
  const folder = folderBasename(item.cwd);
  if (meta.key !== "shell") {
    return folder && folder !== "~" ? `${meta.name} · ${folder}` : meta.name;
  }
  return folder || "Terminal";
}

/**
 * Parse newly finished terminals via `hc read <address>` (cached per address).
 */
export async function enrichFinishedTerminals(finishedList, parsedCache, hc, maxReads = 12, rescanned = null) {
  let dirty = false;
  const pending = [];
  for (const term of finishedList) {
    const force = rescanned && (term.reported || term.turn > 0);
    if (!force && parsedCache[term.address]) continue;
    const alma = extractAlmaSession(term.labels);
    const score = (term.reported ? 2 : 0) + (term.turn > 0 ? 2 : 0) +
      (alma ? 3 : 0) + (term.resumeSessionId ? 3 : 0);
    // Cheap to recognize on every pass. Negative entries would evict real snapshots.
    if (!score && term.turn === 0 && term.printed <= 2) continue;
    pending.push({ term, alma, score });
  }

  pending.sort((a, b) => b.score - a.score || (b.term.finishedAt || 0) - (a.term.finishedAt || 0));
  const limit = Math.min(maxReads, pending.length);
  let cursor = 0;
  async function readNext() {
    while (cursor < limit) {
      const { term, alma } = pending[cursor++];
      // Retain known results beyond the manual refresh budget.
      if (term.reported || term.turn > 0) rescanned?.add(term.address);
      try {
        const r = await hc(["read", term.address]);
        const parsed = parseScreenForResume(r.code === 0 ? r.stdout : "", term);
        parsedCache[term.address] = { ...parsed, checkedAt: Date.now() };
      } catch {
        parsedCache[term.address] = {
          agent: alma?.agent || term.resumeAgent || null,
          sessionId: alma?.sessionId || term.resumeSessionId || null,
          resumeCmd: null,
          title: null,
          checkedAt: Date.now(),
        };
      }
      dirty = true;
    }
  }
  // Limit simultaneous subprocesses and large screen snapshots.
  if (limit > 0) await Promise.all(Array.from({ length: Math.min(3, limit) }, readNext));

  // Trim cache if it grows too large
  const keys = Object.keys(parsedCache);
  if (keys.length > MAX_PARSED_CACHE) {
    keys
      .sort((a, b) => (parsedCache[a]?.checkedAt || 0) - (parsedCache[b]?.checkedAt || 0))
      .slice(0, keys.length - MAX_PARSED_CACHE)
      .forEach((k) => delete parsedCache[k]);
    dirty = true;
  }

  return dirty;
}

/**
 * Merge live-closed records, core finished terminals, persisted history, and local agent stores.
 */
export function buildMergedHistory({
  coreTerminals,
  liveSnapshot,
  storedHistory,
  parsedCache,
  titleMap,
  dismissedSet,
  liveAddressSet,
  localAgentSessions = [],
  maxItems = MAX_MERGED_HISTORY_ITEMS,
  allowLiveFallback = (coreTerminals?.length ?? 0) > 0 || (liveAddressSet?.size ?? 0) > 0,
}) {
  const candidates = [];

  // 1. Stored history items (kept even after hc rm)
  for (const item of storedHistory || []) {
    if (!item?.id) continue;
    if (item.address && liveAddressSet.has(item.address)) continue;
    if (dismissedSet.has(item.id) || (item.address && dismissedSet.has(item.address))) continue;
    candidates.push({ ...item });
  }

  // 2. Core finished terminals
  const coreFinishedSet = new Set();
  for (const term of coreTerminals || []) {
    if (term.state !== "finished") continue;
    coreFinishedSet.add(term.address);
    if (liveAddressSet.has(term.address)) continue;
    const parsed = parsedCache[term.address] || null;
    const tracked = liveSnapshot[term.address] || null;
    const alma = extractAlmaSession(term.labels);

    const agent =
      normalizeAgentKey(parsed?.agent) ||
      normalizeAgentKey(alma?.agent) ||
      normalizeAgentKey(term.resumeAgent) ||
      normalizeAgentKey(tracked?.agent) ||
      normalizeAgentKey(term.app) ||
      null;
    const sessionId =
      parsed?.sessionId ||
      alma?.sessionId ||
      term.resumeSessionId ||
      tracked?.sessionId ||
      null;

    if (isTransientNoise(term, { agent, sessionId }) && !tracked?.wasAgent) {
      continue;
    }

    const id = sessionId ? `${agent || "agent"}:${sessionId}` : `term:${term.address}`;
    if (dismissedSet.has(id) || dismissedSet.has(term.address)) continue;

    const record = {
      id,
      address: term.address,
      agent: agent || "shell",
      sessionId,
      resumeCmd: parsed?.resumeCmd || tracked?.resumeCmd || null,
      cwd: tracked?.cwd || term.cwd || term.resumeCwd || term.initialCwd || "",
      where: term.where || tracked?.where || "",
      spaceName: tracked?.spaceName || "",
      tabName: tracked?.tabName || "",
      paneName: tracked?.paneName || "",
      rawTitle: tracked?.title || term.title || "",
      parsedTitle: parsed?.title || tracked?.parsedTitle || "",
      finishedAt: term.finishedAt || tracked?.lastSeenAt || term.createdAt || Date.now(),
      createdAt: term.createdAt || tracked?.startedAt || 0,
      turn: term.turn || 0,
      reported: Boolean(term.reported || tracked?.wasAgent || term.resumeAgent),
      hasCoreSnapshot: true,
      source: "herdr",
    };
    candidates.push(record);
  }

  // 2b. Live-snapshot fallback for closed agent sessions dropped by herdr-core
  if (allowLiveFallback) {
    for (const tracked of Object.values(liveSnapshot || {})) {
      if (!tracked?.address) continue;
      if (liveAddressSet.has(tracked.address) || coreFinishedSet.has(tracked.address)) continue;

      const agent = normalizeAgentKey(tracked.agent);
      const sessionId = tracked.sessionId || null;
      const resumeCmd = tracked.resumeCmd || null;
      if (!tracked.wasAgent && !agent && !sessionId && !resumeCmd) continue;

      const id = sessionId ? `${agent || "agent"}:${sessionId}` : `term:${tracked.address}`;
      if (dismissedSet.has(id) || dismissedSet.has(tracked.address)) continue;

      const record = {
        id,
        address: tracked.address,
        agent: agent || "shell",
        sessionId,
        resumeCmd,
        cwd: tracked.cwd || "",
        where: tracked.where || "",
        spaceName: tracked.spaceName || "",
        tabName: tracked.tabName || "",
        paneName: tracked.paneName || "",
        rawTitle: tracked.title || "",
        parsedTitle: tracked.parsedTitle || "",
        finishedAt: tracked.lastSeenAt || tracked.startedAt || Date.now(),
        createdAt: tracked.startedAt || 0,
        turn: 0,
        reported: Boolean(tracked.wasAgent || agent),
        hasCoreSnapshot: false,
        source: "herdr",
      };
      candidates.push(record);
    }
  }

  // 2c. Local on-disk agent sessions (Antigravity, Claude Code, Codex, Droid, Pi)
  for (const local of localAgentSessions || []) {
    if (!local || typeof local !== "object") continue;
    const agent = normalizeAgentKey(local.agent);
    const sessionId = typeof local.sessionId === "string" ? local.sessionId.trim() : "";
    if (!agent || !sessionId) continue;

    const id = `${agent}:${sessionId}`;
    if (dismissedSet.has(id)) continue;

    const createdAt = Number(local.createdAt) || 0;
    const finishedAt = Number(local.finishedAt) || createdAt || 0;
    const record = {
      id,
      address: null,
      agent,
      sessionId,
      resumeCmd: null,
      cwd: typeof local.cwd === "string" ? local.cwd : "",
      where: "",
      spaceName: "",
      tabName: "",
      paneName: "",
      rawTitle: "",
      parsedTitle: typeof local.title === "string" ? local.title : "",
      finishedAt,
      createdAt,
      turn: 0,
      reported: true,
      hasCoreSnapshot: false,
      source: "local-store",
    };
    candidates.push(record);
  }

  // 3. Deduplicate: prefer sessionId key, keeping the richest / most recent record
  const merged = new Map();
  for (const item of candidates) {
    const key = item.sessionId ? `${item.agent || "agent"}:${item.sessionId}` : item.id;
    item.id = key;
    if (dismissedSet.has(key) || (item.address && dismissedSet.has(item.address))) continue;

    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, item);
      continue;
    }

    const newer = (item.finishedAt || 0) >= (prev.finishedAt || 0) ? item : prev;
    const older = newer === item ? prev : item;
    const combined = {
      ...older,
      ...newer,
      address: newer.address || older.address || null,
      agent: newer.agent !== "shell" ? newer.agent : older.agent,
      sessionId: newer.sessionId || older.sessionId,
      resumeCmd: newer.resumeCmd || older.resumeCmd,
      cwd: newer.cwd || older.cwd,
      where: newer.where || older.where,
      spaceName: newer.spaceName || older.spaceName,
      rawTitle: newer.rawTitle || older.rawTitle,
      parsedTitle: newer.parsedTitle || older.parsedTitle,
      paneName: newer.paneName || older.paneName,
      tabName: newer.tabName || older.tabName,
      createdAt:
        newer.createdAt && older.createdAt
          ? Math.min(newer.createdAt, older.createdAt)
          : newer.createdAt || older.createdAt || 0,
      finishedAt: Math.max(newer.finishedAt || 0, older.finishedAt || 0),
      turn: Math.max(Number(newer.turn || 0), Number(older.turn || 0)),
      reported: Boolean(newer.reported || older.reported),
      hasCoreSnapshot: Boolean(newer.hasCoreSnapshot || older.hasCoreSnapshot),
      source:
        older.source === "herdr" || newer.source === "herdr" || older.address || newer.address
          ? "herdr"
          : "local-store",
    };
    merged.set(key, combined);
  }

  // 3b. Collapse `term:<address>` placeholder records when another record for the same address has a sessionId
  const sessionByAddr = new Map();
  for (const item of merged.values()) {
    if (!item.address || !item.sessionId) continue;
    const prev = sessionByAddr.get(item.address);
    if (!prev || (item.finishedAt || 0) >= (prev.finishedAt || 0)) {
      sessionByAddr.set(item.address, item);
    }
  }
  for (const [key, placeholder] of merged) {
    if (placeholder.sessionId || !placeholder.address || key !== `term:${placeholder.address}`) continue;
    const target = sessionByAddr.get(placeholder.address);
    if (!target) continue;
    target.spaceName = target.spaceName || placeholder.spaceName || "";
    target.tabName = target.tabName || placeholder.tabName || "";
    target.paneName = target.paneName || placeholder.paneName || "";
    target.cwd = target.cwd || placeholder.cwd || "";
    target.where = target.where || placeholder.where || "";
    target.rawTitle = target.rawTitle || placeholder.rawTitle || "";
    target.parsedTitle = target.parsedTitle || placeholder.parsedTitle || "";
    target.createdAt = target.createdAt || placeholder.createdAt || 0;
    target.hasCoreSnapshot = Boolean(target.hasCoreSnapshot || placeholder.hasCoreSnapshot);
    merged.delete(key);
  }

  const cutoff = Date.now() - MAX_HISTORY_AGE_MS;

  const recent = [];
  for (const item of merged.values()) {
    if (item.finishedAt && item.finishedAt < cutoff) continue;
    item.title = pickSessionTitle(item, titleMap);
    if (!isIgnoredHistoryItem(item)) recent.push(item);
  }
  recent.sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  const result = recent.slice(0, maxItems);
  for (const item of result) item.displayCommand = formatDisplayResumeCommand(item);
  return result;
}
