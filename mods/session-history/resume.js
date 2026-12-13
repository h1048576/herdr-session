// Resume command parser and builder for Herdr session history.

const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{4,128}$/;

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
  if (s === "pi") return "pi";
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

function extractPromptTitle(lines) {
  // Look from bottom up for the most recent meaningful prompt line.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = cleanLine(lines[i]);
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

  // Also inspect launch argv (e.g. a resumed tab closed before the agent printed its exit banner)
  const argvText = Array.isArray(terminalMeta?.argv) ? terminalMeta.argv.join(" ") : "";
  if (!result.sessionId && argvText) {
    const agyArgv = argvText.match(/--conversation(?:=|\s+)'?([a-zA-Z0-9._-]{8,128})'?/);
    const claudeArgv = argvText.match(/--resume(?:=|\s+)'?([a-zA-Z0-9._-]{8,128})'?/);
    const codexArgv = argvText.match(/\b(?:codex|cxx)\b[^\n]*?\bresume\s+'?([a-zA-Z0-9._-]{8,128})'?/);
    const ocArgv = argvText.match(/\bopencode\b[^\n]*?(?:-s|--session)(?:=|\s+)'?([a-zA-Z0-9._-]{6,128})'?/);
    if (agyArgv && SAFE_ID_RE.test(agyArgv[1])) {
      result.agent = "antigravity";
      result.sessionId = agyArgv[1];
    } else if (claudeArgv && SAFE_ID_RE.test(claudeArgv[1])) {
      result.agent = "claude";
      result.sessionId = claudeArgv[1];
    } else if (codexArgv && SAFE_ID_RE.test(codexArgv[1])) {
      result.agent = "codex";
      result.sessionId = codexArgv[1];
    } else if (ocArgv && SAFE_ID_RE.test(ocArgv[1])) {
      result.agent = "opencode";
      result.sessionId = ocArgv[1];
    }
  }

  if (!screenText || typeof screenText !== "string") {
    return result;
  }

  const normalized = screenText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  // 1. Antigravity: `agy --conversation=<uuid>`
  const agyMatches = [...normalized.matchAll(/(?:^|[\s$`])(?:xai\s+)?agy\b[^\n]*?--conversation(?:=|\s+)([a-zA-Z0-9._-]{8,128})/g)];
  if (agyMatches.length > 0) {
    const last = agyMatches[agyMatches.length - 1];
    const sid = last[1];
    if (SAFE_ID_RE.test(sid)) {
      result.agent = "antigravity";
      result.sessionId = sid;
      result.resumeCmd = `agy --conversation=${sid}`;
      result.detectedFromScreen = true;
    }
  }

  // 2. Claude Code: `claude ... --resume <uuid>`
  const claudeMatches = [...normalized.matchAll(/(?:^|[\s$`])claude\b([^\n]*?)--resume(?:=|\s+)([a-zA-Z0-9._-]{8,128})/g)];
  if (claudeMatches.length > 0) {
    const last = claudeMatches[claudeMatches.length - 1];
    const sid = last[2];
    if (SAFE_ID_RE.test(sid)) {
      result.agent = "claude";
      result.sessionId = sid;
      result.resumeCmd = `claude --dangerously-skip-permissions --resume ${sid}`;
      result.detectedFromScreen = true;
    }
  }

  // 3. Codex: `codex resume <uuid>` and optional title line
  const codexMatches = [...normalized.matchAll(/(?:^|[\s$`])codex\s+resume\s+([a-zA-Z0-9._-]{8,128})/g)];
  if (codexMatches.length > 0) {
    const last = codexMatches[codexMatches.length - 1];
    const sid = last[1];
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
  if (!result.sessionId) {
    const ocMatch = normalized.match(/(?:^|[\s$`])opencode\b[^\n]*?(?:-s|--session)(?:=|\s+)([a-zA-Z0-9._-]{6,128})/);
    if (ocMatch && SAFE_ID_RE.test(ocMatch[1])) {
      result.agent = "opencode";
      result.sessionId = ocMatch[1];
      result.resumeCmd = `opencode --session ${ocMatch[1]}`;
      result.detectedFromScreen = true;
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
    } else if (/^\$\s+gemini(?:\s|$)/m.test(normalized)) {
      result.agent = "gemini";
      result.detectedFromScreen = true;
    }
  }

  // 6. Fallback prompt-based title when not already extracted
  if (!result.title) {
    result.title = extractPromptTitle(lines);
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
