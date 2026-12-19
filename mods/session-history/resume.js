// Resume command parser and builder for Herdr session history.

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{3,127}$/;

export function normalizeAgentKey(raw) {
  if (!raw || typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (
    s === "shell" ||
    s === "program" ||
    s === "bash" ||
    s === "sh" ||
    s === "zsh" ||
    s === "fish" ||
    s === "pwsh" ||
    s === "powershell" ||
    s === "cmd" ||
    s === "terminal"
  ) {
    return null;
  }
  if (s === "antigravity" || s === "agy") return "antigravity";
  if (s === "claude" || s === "claude-code" || s === "claudecode") return "claude";
  if (s === "codex" || s === "openai-codex") return "codex";
  if (s === "opencode") return "opencode";
  if (s === "gemini" || s === "gemini-cli") return "gemini";
  if (s === "pi" || s === "pix") return "pi";
  if (s === "omp" || s === "oh-my-pi") return "omp";
  if (s === "cursor" || s === "cursor-agent") return "cursor";
  if (s === "copilot") return "copilot";
  if (s === "droid") return "droid";
  if (s === "grok") return "grok";
  if (s === "kimi") return "kimi";
  if (s === "qoder" || s === "qodercli") return "qoder";
  if (s === "codebuddy") return "codebuddy";
  return s;
}

export function extractAlmaSession(labels) {
  const val = labels?.["alma.session"];
  if (!val || typeof val !== "string") return null;
  // Format examples: "claude:id:ea08cb80-e7ee-49f7-9d17-30945096355f"
  const m = val.match(/^([a-z0-9_-]+):id:([a-zA-Z0-9._:-]+)$/i);
  if (!m) return null;
  const agent = normalizeAgentKey(m[1]);
  const sessionId = m[2];
  if (!agent || !SAFE_ID_RE.test(sessionId)) return null;
  return { agent, sessionId };
}

function cleanLine(line) {
  return String(line ?? "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPromptTitle(text) {
  // Read backwards without allocating every line of a large terminal snapshot.
  if (!/[>❯]/.test(text)) return null;
  let end = text.length;
  while (end > 0) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const raw = text.slice(start, end);
    end = start - 1;
    if (!/[>❯]/.test(raw)) continue;
    const line = cleanLine(raw);
    if (!line) continue;
    // Antigravity / Claude / Codex user prompt markers: "> ..." or "❯ ..."
    const m = line.match(/^(?:>|❯)\s+(.{2,120})$/);
    if (!m) continue;
    const text = m[1].trim();
    if (!text) continue;
    if (/^(?:\[\]|accept-edits|bypass permissions|esc to cancel|ctrl\+|shift\+|\/status|\/exit|exit|quit)$/i.test(text)) continue;
    if (/^[─━═\-_=.\s]+$/.test(text)) continue;
    return text;
  }
  return null;
}

function stripMatchingQuotes(str) {
  if (typeof str !== "string") return "";
  const s = str.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

function argvBinaryBasename(bin) {
  if (typeof bin !== "string") return "";
  const cleaned = stripMatchingQuotes(bin).replace(/[\\/]+$/, "");
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/);
  return (parts[parts.length - 1] || "").toLowerCase().replace(/\.exe$/i, "");
}

function findArgvOptionId(args, optionNames) {
  for (let i = 0; i < args.length; i++) {
    const rawTok = String(args[i] ?? "");
    for (const opt of optionNames) {
      if (rawTok === opt) {
        if (i + 1 < args.length) {
          const val = stripMatchingQuotes(String(args[i + 1] ?? ""));
          if (val && !val.startsWith("-") && SAFE_ID_RE.test(val)) {
            return val;
          }
        }
      } else if (rawTok.startsWith(`${opt}=`)) {
        const val = stripMatchingQuotes(rawTok.slice(opt.length + 1));
        if (val && SAFE_ID_RE.test(val)) {
          return val;
        }
      }
    }
  }
  return null;
}

const CODEX_VALUE_FLAGS = new Set([
  "-m",
  "--model",
  "-c",
  "--config",
  "-C",
  "--cd",
  "-p",
  "--profile",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
]);

function findCodexResumeId(args) {
  for (let i = 0; i < args.length; i++) {
    if (stripMatchingQuotes(String(args[i] ?? "")).toLowerCase() !== "resume") continue;
    for (let j = i + 1; j < args.length; j++) {
      const rawTok = String(args[j] ?? "");
      if (!rawTok || rawTok === "--") continue;
      if (rawTok.startsWith("-")) {
        if (
          CODEX_VALUE_FLAGS.has(rawTok) &&
          j + 1 < args.length &&
          !String(args[j + 1] ?? "").startsWith("-")
        ) {
          j++;
        }
        continue;
      }
      const val = stripMatchingQuotes(rawTok);
      if (SAFE_ID_RE.test(val)) return val;
      break;
    }
  }
  return null;
}

export function extractResumeFromArgv(argv) {
  if (Array.isArray(argv) && argv.length > 0) {
    const bin = argvBinaryBasename(argv[0]);
    const rest = argv.slice(1);
    if (bin === "droid") {
      const sessionId = findArgvOptionId(rest, ["--resume"]);
      return sessionId ? { agent: "droid", sessionId } : null;
    }
    if (bin === "claude") {
      const sessionId = findArgvOptionId(rest, ["--resume"]);
      return sessionId ? { agent: "claude", sessionId } : null;
    }
    if (bin === "agy" || bin === "antigravity") {
      const sessionId = findArgvOptionId(rest, ["--conversation"]);
      return sessionId ? { agent: "antigravity", sessionId } : null;
    }
    if (bin === "codex" || bin === "cxx") {
      const sessionId = findCodexResumeId(rest);
      return sessionId ? { agent: "codex", sessionId } : null;
    }
    if (bin === "opencode") {
      const sessionId = findArgvOptionId(rest, ["-s", "--session"]);
      return sessionId ? { agent: "opencode", sessionId } : null;
    }
    if (bin === "pi" || bin === "pix") {
      const sessionId = findArgvOptionId(rest, ["--session", "-s"]);
      return sessionId ? { agent: "pi", sessionId } : null;
    }
  }

  const argvText = Array.isArray(argv) ? argv.join(" ") : typeof argv === "string" ? argv : "";
  if (!argvText) return null;

  const droidArgv = argvText.match(
    /(?<![\\/a-zA-Z0-9._-])droid(?:\.exe)?\s+(?:[^;&|\n]*?\s)?--resume(?:=|\s+)(['"]?)([a-zA-Z0-9][a-zA-Z0-9._:-]{3,127})\1(?=$|[\s;&|)'"])/i,
  );
  if (droidArgv && SAFE_ID_RE.test(droidArgv[2])) {
    return { agent: "droid", sessionId: droidArgv[2] };
  }

  const claudeArgv = argvText.match(
    /(?<![\\/a-zA-Z0-9._-])claude(?:\.exe)?\s+(?:[^;&|\n]*?\s)?--resume(?:=|\s+)(['"]?)([a-zA-Z0-9][a-zA-Z0-9._:-]{3,127})\1(?=$|[\s;&|)'"])/i,
  );
  if (claudeArgv && SAFE_ID_RE.test(claudeArgv[2])) {
    return { agent: "claude", sessionId: claudeArgv[2] };
  }

  const agyArgv = argvText.match(
    /(?<![\\/a-zA-Z0-9._-])(?:agy|antigravity)(?:\.exe)?\s+(?:[^;&|\n]*?\s)?--conversation(?:=|\s+)(['"]?)([a-zA-Z0-9][a-zA-Z0-9._:-]{3,127})\1(?=$|[\s;&|)'"])/i,
  );
  if (agyArgv && SAFE_ID_RE.test(agyArgv[2])) {
    return { agent: "antigravity", sessionId: agyArgv[2] };
  }

  const codexArgv = argvText.match(
    /(?<![\\/a-zA-Z0-9._-])(?:codex|cxx)(?:\.exe)?\s+(?:[^;&|\n]*?\s)?resume(?:\s+--?[a-zA-Z0-9._=-]+)*\s+(['"]?)([a-zA-Z0-9][a-zA-Z0-9._:-]{3,127})\1(?=$|[\s;&|)'"])/i,
  );
  if (codexArgv && SAFE_ID_RE.test(codexArgv[2])) {
    return { agent: "codex", sessionId: codexArgv[2] };
  }

  const ocArgv = argvText.match(
    /(?<![\\/a-zA-Z0-9._-])opencode(?:\.exe)?\s+(?:[^;&|\n]*?\s)?(?:-s|--session)(?:=|\s+)(['"]?)([a-zA-Z0-9][a-zA-Z0-9._:-]{3,127})\1(?=$|[\s;&|)'"])/i,
  );
  if (ocArgv && SAFE_ID_RE.test(ocArgv[2])) {
    return { agent: "opencode", sessionId: ocArgv[2] };
  }

  const piArgv = argvText.match(
    /(?<![\\/a-zA-Z0-9._-])(?:pi|pix)(?:\.exe)?\s+(?:[^;&|\n]*?\s)?(?:--session|-s)(?:=|\s+)(['"]?)([a-zA-Z0-9][a-zA-Z0-9._:-]{3,127})\1(?=$|[\s;&|)'"])/i,
  );
  if (piArgv && SAFE_ID_RE.test(piArgv[2])) {
    return { agent: "pi", sessionId: piArgv[2] };
  }

  return null;
}

function lastMatch(text, pattern) {
  let last = null;
  for (const match of text.matchAll(pattern)) last = match;
  return last;
}

/**
 * Inspect terminal snapshot text (`hc read <addr>`) to discover agent kind,
 * resumable session id, exact resume command, and a human-friendly title.
 */
export function parseScreenForResume(screenText, terminalMeta = null) {
  const result = {
    agent: null,
    sessionId: null,
    resumeCmd: null,
    title: null,
    detectedFromScreen: false,
  };

  const alma = extractAlmaSession(terminalMeta?.labels);
  if (alma) {
    result.agent = alma.agent;
    result.sessionId = alma.sessionId;
  }

  // Also inspect resume/launch argv (e.g. a resumed tab closed before the agent printed its exit banner)
  if (!result.sessionId) {
    const fromArgv =
      extractResumeFromArgv(terminalMeta?.resumeArgv) ||
      extractResumeFromArgv(terminalMeta?.argv);
    if (fromArgv) {
      result.agent = fromArgv.agent;
      result.sessionId = fromArgv.sessionId;
    }
  }

  if (!screenText || typeof screenText !== "string") {
    return result;
  }

  const normalized = screenText.replace(/\r\n/g, "\n");

  // 1. Antigravity: `agy --conversation=<uuid>`
  const agyMatch = normalized.includes("--conversation") &&
    lastMatch(normalized, /(?:^|[\s$`])(?:xai\s+)?agy\b[^\n]*?--conversation(?:=|\s+)([a-zA-Z0-9._-]{8,128})/g);
  if (agyMatch) {
    const sid = agyMatch[1];
    if (SAFE_ID_RE.test(sid)) {
      result.agent = "antigravity";
      result.sessionId = sid;
      result.resumeCmd = `agy --conversation=${sid}`;
      result.detectedFromScreen = true;
    }
  }

  // 2. Claude Code: `claude ... --resume <uuid>`
  const claudeMatch = normalized.includes("--resume") &&
    lastMatch(normalized, /(?:^|[\s$`])claude\b([^\n]*?)--resume(?:=|\s+)([a-zA-Z0-9._-]{8,128})/g);
  if (claudeMatch) {
    const sid = claudeMatch[2];
    if (SAFE_ID_RE.test(sid)) {
      result.agent = "claude";
      result.sessionId = sid;
      result.resumeCmd = `claude --dangerously-skip-permissions --resume ${sid}`;
      result.detectedFromScreen = true;
    }
  }

  // 3. Codex: `codex resume <uuid>` and optional title line
  const codexMatch = normalized.includes("codex") &&
    lastMatch(normalized, /(?:^|[\s$`])codex\s+resume\s+([a-zA-Z0-9._-]{8,128})/g);
  if (codexMatch) {
    const sid = codexMatch[1];
    if (SAFE_ID_RE.test(sid)) {
      result.agent = "codex";
      result.sessionId = sid;
      result.resumeCmd = `codex resume ${sid}`;
      result.detectedFromScreen = true;
    }
  }
  const codexTitleMatch = normalized.match(/Or run codex resume --all and select ([^\r\n]+?)\.?(?:\r?\n|$)/);
  if (codexTitleMatch?.[1]) {
    const title = cleanLine(codexTitleMatch[1]).replace(/\.$/, "").trim();
    if (title) result.title = title;
  }

  // 4. OpenCode: `opencode -s <id>` or `opencode --session <id>`
  if (!result.sessionId && normalized.includes("opencode")) {
    const ocMatch = normalized.match(/(?:^|[\s$`])opencode\b[^\n]*?(?:-s|--session)(?:=|\s+)([a-zA-Z0-9._-]{6,128})/);
    if (ocMatch && SAFE_ID_RE.test(ocMatch[1])) {
      result.agent = "opencode";
      result.sessionId = ocMatch[1];
      result.resumeCmd = `opencode --session ${ocMatch[1]}`;
      result.detectedFromScreen = true;
    }
  }

  // 4b. Droid: `droid --resume <id>`
  if (!result.sessionId) {
    const droidMatch = /--resume/i.test(normalized) &&
      lastMatch(normalized, /(?:^|[\s$`])droid(?:\.exe)?\b[^\n]*?--resume(?:=|\s+)(['"]?)([a-zA-Z0-9][a-zA-Z0-9._:-]{3,127})\1/gi);
    if (droidMatch) {
      const sid = droidMatch[2];
      if (SAFE_ID_RE.test(sid)) {
        result.agent = "droid";
        result.sessionId = sid;
        result.resumeCmd = `droid --resume ${sid}`;
        result.detectedFromScreen = true;
      }
    }
  }

  // 4c. Pi: `pi --session <id>` or `pi -s <id>`
  if (!result.sessionId) {
    const piMatch = /-s/i.test(normalized) &&
      lastMatch(normalized, /(?:^|[\s$`])(?:pi|pix)(?:\.exe)?\b[^\n]*?(?:--session|-s)(?:=|\s+)(['"]?)([a-zA-Z0-9][a-zA-Z0-9._:-]{3,127})\1/gi);
    if (piMatch) {
      const sid = piMatch[2];
      if (SAFE_ID_RE.test(sid)) {
        result.agent = "pi";
        result.sessionId = sid;
        result.resumeCmd = `pi --session ${sid}`;
        result.detectedFromScreen = true;
      }
    }
  }

  // 5. Fallback agent detection from unambiguous CLI banners/prompts (never match bare directory names)
  if (!result.agent) {
    if (/\bClaude Code v\d|Resume this session with:\s*\n\s*claude\b|\bbypass permissions on \(shift\+tab|^\$\s+ccx(?:\s|$)/m.test(normalized)) {
      result.agent = "claude";
      result.detectedFromScreen = true;
    } else if (/\bAntigravity CLI\b|Resume with -c \(or command below\):|^\$\s+(?:ggx|xai\s+agy)(?:\s|$)/m.test(normalized)) {
      result.agent = "antigravity";
      result.detectedFromScreen = true;
    } else if (/\bOpenAI Codex\b|To continue this session, run:\s*\n\s*codex resume\b|^\$\s+cxx(?:\s|$)/m.test(normalized)) {
      result.agent = "codex";
      result.detectedFromScreen = true;
    } else if (/^\$\s+(?:ocx|opencode)(?:\s|$)/m.test(normalized)) {
      result.agent = "opencode";
      result.detectedFromScreen = true;
    } else if (/^\$\s+(?:pix|pi)(?:\s|$)/m.test(normalized)) {
      result.agent = "pi";
      result.detectedFromScreen = true;
    } else if (/^\$\s+gemini(?:\s|$)/m.test(normalized)) {
      result.agent = "gemini";
      result.detectedFromScreen = true;
    }
  }

  // 6. Fallback prompt-based title when not already extracted
  if (!result.title) {
    result.title = extractPromptTitle(normalized);
  }

  return result;
}

export function formatDisplayResumeCommand(session) {
  const agent = normalizeAgentKey(session?.agent);
  const sid = session?.sessionId;
  if (sid && SAFE_ID_RE.test(sid)) {
    if (agent === "antigravity") return `agy --dangerously-skip-permissions --conversation=${sid}`;
    if (agent === "claude") return `claude --dangerously-skip-permissions --resume ${sid}`;
    if (agent === "codex") return `codex resume ${sid}`;
    if (agent === "opencode") return `opencode --session ${sid}`;
    if (agent === "droid") return `droid --resume ${sid}`;
    if (agent === "pi") return `pi --session ${sid}`;
  }
  return session?.resumeCmd || null;
}

function shellQuoteSingle(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

/**
 * Build shell command snippet executed inside an interactive login shell,
 * falling back to an interactive shell after the agent exits.
 */
export function buildShellResumeSnippet(session) {
  const agent = normalizeAgentKey(session?.agent);
  const sid = session?.sessionId;
  if (sid && SAFE_ID_RE.test(sid)) {
    const qid = shellQuoteSingle(sid);
    if (agent === "antigravity") {
      return `if declare -F xai >/dev/null 2>&1; then xai agy --dangerously-skip-permissions --conversation=${qid}; else agy --dangerously-skip-permissions --conversation=${qid}; fi`;
    }
    if (agent === "claude") {
      return `claude --dangerously-skip-permissions --resume ${qid}`;
    }
    if (agent === "codex") {
      return `if declare -F cxx >/dev/null 2>&1; then cxx resume ${qid}; else codex --yolo --no-daemon resume ${qid}; fi`;
    }
    if (agent === "opencode") {
      return `opencode --session ${qid}`;
    }
    if (agent === "droid") {
      return `droid --resume ${qid}`;
    }
    if (agent === "pi") {
      return `pi --session ${qid}`;
    }
  }
  if (session?.resumeCmd && typeof session.resumeCmd === "string") {
    return session.resumeCmd;
  }
  return null;
}

/**
 * Build argv for `tab.new` / `pane.split` to restore a session in its folder.
 * Returns null argv if the session should just open a plain shell in `folder`.
 */
export function buildLaunchArgs(session, platform = "windows") {
  const snippet = buildShellResumeSnippet(session);
  if (!snippet) return null;

  if (platform === "windows") {
    const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
    const script = `${snippet}; exec "${bash}" --login -i`;
    return [bash, "--login", "-i", "-c", script];
  }

  const script = `${snippet}; exec "\${SHELL:-/bin/sh}" -i`;
  return ["/bin/sh", "-lc", script];
}
