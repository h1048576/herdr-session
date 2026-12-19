// Standalone scanner for local AI coding agent session stores.
// Zero external dependencies; reads Antigravity, Claude Code, Codex, Droid, and Pi.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{3,127}$/;
const MAX_TITLE_LEN = 96;
const DAY_MS = 24 * 60 * 60 * 1000;

const CLAUDE_BARE_SLASH_RE = /^\/(?:exit|quit|clear|compact|status|help|model|cost|resume|doctor|memory|config|mcp|permissions|init|bug|logout|login)(?:\s|$)/i;
const DROID_GENERIC_TITLE_RE = /^(?:new session|新会话)$/i;
const PI_TRIVIAL_GREETING_RE = /^(?:hi|hello|hey|yo|sup|ping|test|你好|嗨|哈喽|在吗)[!！?？.\s]*$/i;
const IGNORED_PROMPT_RE = /git-commit/i;

function isIgnoredPrompt(...texts) {
  return texts.some((t) => typeof t === "string" && IGNORED_PROMPT_RE.test(t));
}

function parseArgs(argv) {
  let homeDir = os.homedir();
  let days = 30;
  let maxPerAgent = 100;
  let maxTotal = 150;
  const skip = new Set();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--skip-droid" || arg === "--skip-pi") {
      skip.add(arg.slice(7));
    } else if (arg === "--home" && i + 1 < argv.length) {
      homeDir = argv[++i];
    } else if (arg.startsWith("--home=")) {
      homeDir = arg.slice("--home=".length);
    } else if (arg === "--days" && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) days = n;
    } else if (arg.startsWith("--days=")) {
      const n = Number(arg.slice("--days=".length));
      if (Number.isFinite(n) && n > 0) days = n;
    } else if (arg === "--max-per-agent" && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) maxPerAgent = Math.floor(n);
    } else if (arg.startsWith("--max-per-agent=")) {
      const n = Number(arg.slice("--max-per-agent=".length));
      if (Number.isFinite(n) && n > 0) maxPerAgent = Math.floor(n);
    } else if (arg === "--max-total" && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) maxTotal = Math.floor(n);
    } else if (arg.startsWith("--max-total=")) {
      const n = Number(arg.slice("--max-total=".length));
      if (Number.isFinite(n) && n > 0) maxTotal = Math.floor(n);
    }
  }

  return { homeDir, days, maxPerAgent, maxTotal, skip };
}

function cleanTitle(raw) {
  if (raw == null) return "";
  let text = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  if (text.length > MAX_TITLE_LEN) {
    text = text.slice(0, MAX_TITLE_LEN - 1).trimEnd() + "…";
  }
  return text;
}

function normalizeCwd(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim();
  if (!s) return "";

  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = s.replace(/^file:\/\//i, "");
      try {
        s = decodeURIComponent(s);
      } catch {}
      if (/^\/[A-Za-z]:[\\/]/.test(s)) {
        s = s.slice(1);
      }
    }
  }

  if (s.startsWith("\\\\?\\UNC\\")) {
    s = "\\\\" + s.slice("\\\\?\\UNC\\".length);
  } else if (s.startsWith("\\\\?\\")) {
    s = s.slice("\\\\?\\".length);
  }

  if (/^[A-Za-z]:[\\/]/.test(s)) {
    s = s.replace(/\//g, "\\").replace(/\\+$/, "");
    if (/^[A-Za-z]:$/.test(s)) s += "\\";
  } else if (s.length > 1) {
    s = s.replace(/[\\/]+$/, "");
  }

  return s;
}

function parseTimestamp(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw <= 0) return 0;
    return Math.round(raw < 1e11 ? raw * 1000 : raw);
  }
  if (typeof raw !== "string") return 0;
  let s = raw.trim();
  if (!s) return 0;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.round(num < 1e11 ? num * 1000 : num);
  }
  // Normalize "YYYY-MM-DD HH:MM:SS.fffffff+00:00" to ISO-8601 with <= 3 fractional digits.
  s = s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, "$1T$2");
  s = s.replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(s);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
    } else if (part && typeof part === "object") {
      if ((part.type === "text" || part.type === "input_text" || !part.type) && typeof part.text === "string") {
        parts.push(part.text);
      }
    }
  }
  return parts.join(" ");
}

async function walkJsonlFiles(rootDir, cutoffMs, skipSettingsLocks = false) {
  const files = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        // Droid settings locks contain only lock metadata.
        if (skipSettingsLocks && /\.settings\.json\.lock(?:\..+\.pending)?$/.test(entry.name)) continue;
        stack.push(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(path.join(dir, entry.name));
      }
    }
  }

  // Bound in-flight stats and preserve traversal order for timestamp ties.
  let cursor = 0;
  const results = new Array(files.length);
  // A worker keeps one stat in flight. Use callbacks here to avoid allocating
  // several promises for each old file in large archives.
  function collect() {
    return new Promise((resolve) => {
      function next() {
        if (cursor >= files.length) return resolve();
        const index = cursor++;
        const filePath = files[index];
        fs.stat(filePath, (err, stat) => {
          if (!err && stat.mtimeMs >= cutoffMs) results[index] = { filePath, stat };
          next();
        });
      }
      next();
    });
  }
  await Promise.all(Array.from({ length: Math.min(16, files.length) }, collect));
  return results.filter(Boolean);
}

// Keep only the current line and a chunk. The decoder carries split UTF-8 sequences.
function* jsonLines(filePath, buffer = Buffer.allocUnsafe(64 * 1024)) {
  const fd = fs.openSync(filePath, "r");
  try {
    const decoder = new StringDecoder("utf8");
    let tail = "";
    for (;;) {
      const size = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      const chunk = decoder.write(buffer.subarray(0, size));
      let start = 0;
      for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", start)) {
        const line = (tail + chunk.slice(start, end)).trim();
        tail = "";
        if (line) yield line;
        start = end + 1;
      }
      tail += chunk.slice(start);
    }
    const last = (tail + decoder.end()).trim();
    if (last) yield last;
  } finally {
    fs.closeSync(fd);
  }
}

function cleanClaudeDisplay(rawDisplay, pastedContents) {
  let text = String(rawDisplay ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";

  if (pastedContents && typeof pastedContents === "object") {
    if (/^\[Pasted text #\d+[^\]]*\]$/.test(text)) {
      const first = Object.values(pastedContents)[0];
      const content = typeof first === "string" ? first : first?.content;
      if (!content) return "";
      text = String(content);
    } else if (/\[Pasted text #\d+[^\]]*\]/.test(text)) {
      text = text.replace(/\[Pasted text #(\d+)[^\]]*\]/g, (_m, id) => {
        const entry = pastedContents[id] ?? pastedContents[`#${id}`];
        const content = typeof entry === "string" ? entry : entry?.content;
        return content ? String(content) : "";
      });
    }
  }

  text = text
    .replace(/\[Image #\d+\]/g, "")
    .replace(/\[Pasted text #\d+[^\]]*\]/g, "")
    .trim();

  return cleanTitle(text);
}

function scanAntigravity({ homeDir, cutoffMs }) {
  const dbPath = path.join(homeDir, ".gemini", "antigravity-cli", "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return [];

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, workspace_uris, last_modified_time, last_user_input_time
         FROM conversation_summaries
         WHERE nesting_depth = 0
           AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)`,
      )
      .iterate();

    const out = [];
    for (const row of rows) {
      const sessionId = String(row.conversation_id ?? "").trim();
      if (!SAFE_ID_RE.test(sessionId)) continue;

      const lastMod = parseTimestamp(row.last_modified_time);
      const lastUser = parseTimestamp(row.last_user_input_time);
      const finishedAt = lastMod || lastUser || 0;
      if (finishedAt < cutoffMs) continue;

      const createdAt =
        lastUser && lastMod ? Math.min(lastUser, lastMod) : lastUser || lastMod || finishedAt;

      let cwd = "";
      if (typeof row.workspace_uris === "string" && row.workspace_uris.trim()) {
        try {
          const uris = JSON.parse(row.workspace_uris);
          if (Array.isArray(uris)) {
            const firstUri =
              uris.find((u) => typeof u === "string" && /^file:\/\//i.test(u.trim())) ||
              uris.find((u) => typeof u === "string" && u.trim());
            if (firstUri) cwd = normalizeCwd(firstUri);
          }
        } catch {}
      }

      const title = cleanTitle(row.title) || cleanTitle(row.preview);
      if (isIgnoredPrompt(row.title, row.preview, title)) continue;
      out.push({
        agent: "antigravity",
        sessionId,
        title,
        cwd,
        createdAt,
        finishedAt,
      });
    }
    return out;
  } finally {
    db.close();
  }
}

function scanClaude({ homeDir, cutoffMs }) {
  const filePath = path.join(homeDir, ".claude", "history.jsonl");
  if (!fs.existsSync(filePath)) return [];

  const bySession = new Map();
  for (const line of jsonLines(filePath)) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const sessionId = typeof obj.sessionId === "string" ? obj.sessionId.trim() : "";
    if (!SAFE_ID_RE.test(sessionId)) continue;

    const ts = parseTimestamp(obj.timestamp);
    const cwd = normalizeCwd(obj.project);
    const cleaned = cleanClaudeDisplay(obj.display, obj.pastedContents);
    const isSlash = Boolean(cleaned) && CLAUDE_BARE_SLASH_RE.test(cleaned);

    let entry = bySession.get(sessionId);
    if (!entry) {
      entry = {
        sessionId,
        createdAt: ts,
        finishedAt: ts,
        cwd: "",
        cwdTs: -1,
        meaningfulTitle: "",
        meaningfulTs: -1,
        fallbackTitle: "",
        fallbackTs: -1,
      };
      bySession.set(sessionId, entry);
    }

    if (ts > 0) {
      if (entry.createdAt <= 0 || ts < entry.createdAt) entry.createdAt = ts;
      if (ts > entry.finishedAt) entry.finishedAt = ts;
    }

    if (cwd && ts >= entry.cwdTs) {
      entry.cwd = cwd;
      entry.cwdTs = ts;
    }

    if (cleaned) {
      if (!isSlash) {
        if (ts >= entry.meaningfulTs) {
          entry.meaningfulTitle = cleaned;
          entry.meaningfulTs = ts;
        }
      } else if (ts >= entry.fallbackTs) {
        entry.fallbackTitle = cleaned;
        entry.fallbackTs = ts;
      }
    }
  }

  const out = [];
  for (const entry of bySession.values()) {
    if (entry.finishedAt < cutoffMs) continue;
    const title = entry.meaningfulTitle || entry.fallbackTitle;
    if (isIgnoredPrompt(title, entry.meaningfulTitle, entry.fallbackTitle)) continue;
    out.push({
      agent: "claude",
      sessionId: entry.sessionId,
      title,
      cwd: entry.cwd,
      createdAt: entry.createdAt || entry.finishedAt,
      finishedAt: entry.finishedAt,
    });
  }
  return out;
}

function readCodexThreadNames(homeDir) {
  const indexPath = path.join(homeDir, ".codex", "session_index.jsonl");
  const map = new Map();
  if (!fs.existsSync(indexPath)) return map;

  try {
    for (const line of jsonLines(indexPath)) {
      try {
        const obj = JSON.parse(line);
        const id = typeof obj.id === "string" ? obj.id.trim() : "";
        const name = cleanTitle(obj.thread_name);
        if (id && name) {
          map.set(id, name);
        }
      } catch {}
    }
  } catch {}
  return map;
}

function scanCodexFallbackHistory(homeDir, cutoffMs, threadNameMap) {
  const historyPath = path.join(homeDir, ".codex", "history.jsonl");
  if (!fs.existsSync(historyPath)) return [];

  const bySession = new Map();
  for (const line of jsonLines(historyPath)) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const sessionId = typeof obj.session_id === "string" ? obj.session_id.trim() : "";
    if (!SAFE_ID_RE.test(sessionId)) continue;

    const ts = parseTimestamp(obj.ts);

    let entry = bySession.get(sessionId);
    if (!entry) {
      entry = {
        sessionId,
        createdAt: ts,
        finishedAt: ts,
        firstText: "",
      };
      bySession.set(sessionId, entry);
    }

    if (ts > 0) {
      if (entry.createdAt <= 0 || ts < entry.createdAt) entry.createdAt = ts;
      if (ts > entry.finishedAt) entry.finishedAt = ts;
    }
    if (!entry.firstText) entry.firstText = cleanTitle(obj.text);
  }

  const out = [];
  for (const entry of bySession.values()) {
    if (entry.finishedAt < cutoffMs) continue;
    const threadName = cleanTitle(threadNameMap.get(entry.sessionId));
    const title = threadName || entry.firstText;
    if (isIgnoredPrompt(threadName, entry.firstText, title)) continue;
    out.push({
      agent: "codex",
      sessionId: entry.sessionId,
      title,
      cwd: "",
      createdAt: entry.createdAt || entry.finishedAt,
      finishedAt: entry.finishedAt,
    });
  }
  return out;
}

function scanCodex({ homeDir, cutoffMs }) {
  const threadNameMap = readCodexThreadNames(homeDir);
  const dbPath = path.join(homeDir, ".codex", "state_5.sqlite");

  if (!fs.existsSync(dbPath)) {
    return scanCodexFallbackHistory(homeDir, cutoffMs, threadNameMap);
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cutoffSec = Math.floor(cutoffMs / 1000);
    const rows = db
      .prepare(
        `SELECT id, cwd, title, name, first_user_message, created_at, updated_at, created_at_ms, updated_at_ms
         FROM threads
         WHERE archived = 0
           AND (attached_thread_parent_id IS NULL OR attached_thread_parent_id = '')
           AND (source IS NULL OR source NOT LIKE '{"subagent":%')
           AND updated_at >= ?`,
      )
      .iterate(cutoffSec);

    const out = [];
    for (const row of rows) {
      const sessionId = String(row.id ?? "").trim();
      if (!SAFE_ID_RE.test(sessionId)) continue;

      const createdAt =
        Number(row.created_at_ms) || (Number(row.created_at) ? Number(row.created_at) * 1000 : 0);
      const finishedAt =
        Number(row.updated_at_ms) ||
        (Number(row.updated_at) ? Number(row.updated_at) * 1000 : 0) ||
        createdAt;
      if (finishedAt < cutoffMs) continue;

      const threadName = threadNameMap.get(sessionId);
      if (isIgnoredPrompt(threadName, row.name, row.title, row.first_user_message)) continue;

      const title =
        cleanTitle(threadName) ||
        cleanTitle(row.name) ||
        cleanTitle(row.title) ||
        cleanTitle(row.first_user_message);

      out.push({
        agent: "codex",
        sessionId,
        title,
        cwd: normalizeCwd(row.cwd),
        createdAt: Math.round(createdAt || finishedAt),
        finishedAt: Math.round(finishedAt),
      });
    }
    return out;
  } catch {
    return scanCodexFallbackHistory(homeDir, cutoffMs, threadNameMap);
  } finally {
    if (db) db.close();
  }
}

async function scanDroid({ homeDir, cutoffMs }) {
  const rootDir = path.join(homeDir, ".factory", "sessions");
  const files = await walkJsonlFiles(rootDir, cutoffMs, true);
  const buffer = Buffer.allocUnsafe(8 * 1024);
  const out = [];

  for (const { filePath, stat } of files) {
    const lines = jsonLines(filePath, buffer);
    try {
      const header = JSON.parse(lines.next().value);
      if (header?.type !== "session_start") continue;
      const sessionId = typeof header.id === "string" ? header.id.trim() : "";
      if (!SAFE_ID_RE.test(sessionId)) continue;
      const cwd = normalizeCwd(header.cwd);
      const rawHeaderTitle = cleanTitle(header.title);
      const isGenericTitle = !rawHeaderTitle || DROID_GENERIC_TITLE_RE.test(rawHeaderTitle);

      let earliestTs = parseTimestamp(header.timestamp || header.createdAt || header.time);
      let userPromptTitle = "";
      let inspectedEarlyLines = 0;

      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }

        if (inspectedEarlyLines < 2) {
          inspectedEarlyLines++;
          const ts = parseTimestamp(obj.timestamp || obj.createdAt || obj.time);
          if (ts > 0 && (earliestTs <= 0 || ts < earliestTs)) {
            earliestTs = ts;
          }
        }

        if (
          isGenericTitle &&
          !userPromptTitle &&
          obj?.type === "message" &&
          obj.message?.role === "user" &&
          !obj.message?.hookEventName
        ) {
          const text = extractMessageText(obj.message.content)
            .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
            .trim();
          const cleaned = cleanTitle(text);
          if (cleaned) {
            userPromptTitle = cleaned;
          }
        }
        if (inspectedEarlyLines >= 2 && (!isGenericTitle || userPromptTitle)) break;
      }

      const title = isGenericTitle ? userPromptTitle : rawHeaderTitle;
      if (!title || isIgnoredPrompt(rawHeaderTitle, userPromptTitle, title)) continue;

      const finishedAt = Math.round(stat.mtimeMs);
      const birthMs = stat.birthtimeMs && stat.birthtimeMs > 0 ? Math.round(stat.birthtimeMs) : finishedAt;
      const createdAt = earliestTs > 0 ? earliestTs : Math.min(birthMs, finishedAt);

      out.push({
        agent: "droid",
        sessionId,
        title,
        cwd,
        createdAt,
        finishedAt,
      });
    } catch {
      // A session may disappear or have an incomplete header.
    } finally {
      lines.return();
    }
  }

  return out;
}

async function scanPi({ homeDir, cutoffMs }) {
  const rootDir = path.join(homeDir, ".pi", "agent", "sessions");
  const files = await walkJsonlFiles(rootDir, cutoffMs);
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const out = [];

  for (const { filePath, stat } of files) {
    const lines = jsonLines(filePath, buffer);
    try {
      const header = JSON.parse(lines.next().value);
      if (header?.type !== "session") continue;
      const sessionId = typeof header.id === "string" ? header.id.trim() : "";
      if (!SAFE_ID_RE.test(sessionId)) continue;
      const cwd = normalizeCwd(header.cwd);
      let customName = "";
      let firstPrompt = "";
      let firstMeaningfulPrompt = "";

      for (const line of lines) {
        // Skip large tool outputs, but allow later renames and escaped JSON keys.
        const mayName = line.includes('"session_info"');
        const mayPrompt = !firstMeaningfulPrompt && line.includes('"user"');
        if (!mayName && !mayPrompt && !line.includes("\\u")) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }

        if (obj?.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
          const cleaned = cleanTitle(obj.name);
          if (cleaned) customName = cleaned;
        } else if (obj?.type === "message" && obj.message?.role === "user") {
          const cleaned = cleanTitle(extractMessageText(obj.message.content));
          if (!cleaned) continue;
          if (!firstPrompt) firstPrompt = cleaned;
          if (!firstMeaningfulPrompt && !PI_TRIVIAL_GREETING_RE.test(cleaned)) {
            firstMeaningfulPrompt = cleaned;
          }
        }
      }

      const bestPrompt = firstMeaningfulPrompt || firstPrompt;
      const title = customName || bestPrompt;
      if (isIgnoredPrompt(customName, firstPrompt, firstMeaningfulPrompt, title)) continue;
      const finishedAt = Math.round(stat.mtimeMs);
      const headerTs = parseTimestamp(header.timestamp);
      const birthMs = stat.birthtimeMs && stat.birthtimeMs > 0 ? Math.round(stat.birthtimeMs) : finishedAt;
      const createdAt = headerTs || Math.min(birthMs, finishedAt);

      out.push({
        agent: "pi",
        sessionId,
        title,
        cwd,
        createdAt,
        finishedAt,
      });
    } catch {
      // A session may disappear or have an incomplete header.
    } finally {
      lines.return();
    }
  }

  return out;
}

const LOCAL_AGENT_ADAPTERS = {
  antigravity: scanAntigravity,
  claude: scanClaude,
  codex: scanCodex,
  droid: scanDroid,
  pi: scanPi,
};

function dedupeAndClamp(items, maxPerAgent) {
  const byId = new Map();
  for (const item of items) {
    if (!item || !SAFE_ID_RE.test(item.sessionId) || isIgnoredPrompt(item.title)) continue;
    const prev = byId.get(item.sessionId);
    if (!prev) {
      byId.set(item.sessionId, item);
      continue;
    }
    const newer = (item.finishedAt || 0) >= (prev.finishedAt || 0) ? item : prev;
    const older = newer === item ? prev : item;
    byId.set(item.sessionId, {
      agent: newer.agent,
      sessionId: newer.sessionId,
      title: newer.title || older.title || "",
      cwd: newer.cwd || older.cwd || "",
      createdAt:
        newer.createdAt && older.createdAt
          ? Math.min(newer.createdAt, older.createdAt)
          : newer.createdAt || older.createdAt || 0,
      finishedAt: newer.finishedAt || older.finishedAt || 0,
    });
  }

  return [...byId.values()]
    .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))
    .slice(0, maxPerAgent);
}

async function main() {
  const { homeDir, days, maxPerAgent, maxTotal, skip } = parseArgs(process.argv.slice(2));
  const scannedAt = Date.now();
  const cutoffMs = scannedAt - days * DAY_MS;

  const sessions = [];
  const stats = {};
  const errors = {};

  // Start file metadata requests first. Merge in adapter order, even for ties.
  const agents = Object.keys(LOCAL_AGENT_ADAPTERS);
  const scan = async (agent) => {
    if (skip.has(agent)) return [];
    try {
      const rawItems = await LOCAL_AGENT_ADAPTERS[agent]({ homeDir, cutoffMs, maxPerAgent });
      return dedupeAndClamp(rawItems, maxPerAgent);
    } catch (err) {
      errors[agent] = err instanceof Error ? err.message : String(err);
      return [];
    }
  };
  const pending = new Map(["droid", "pi"].map((agent) => [agent, scan(agent)]));
  for (const agent of agents) {
    const items = await (pending.get(agent) || scan(agent));
    stats[agent] = items.length;
    sessions.push(...items);
  }

  sessions.sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
  const cappedSessions = sessions.slice(0, maxTotal);

  process.stdout.write(
    JSON.stringify({
      ok: true,
      scannedAt,
      sessions: cappedSessions,
      stats,
      errors,
    }),
  );
}

await main();
