// Reads local Claude Code and Codex session logs into one flat list of model calls.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { costOf } from "./prices.mjs";

export function repoName(cwd) {
  if (!cwd) return "(unknown)";
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return basename(dir);
    if (dirname(dir) === dir) return basename(cwd);
  }
}

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.name.endsWith(".jsonl")) yield path;
  }
}

function lines(text) {
  const out = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {
      // a half-written last line
    }
  }
  return out;
}

const label = (content) => {
  const text = typeof content === "string" ? content : (content ?? []).map((p) => (p?.type === "text" ? p.text : "")).join(" ");
  return text.replace(/\s+/g, " ").trim().slice(0, 70);
};

/** One session file from Claude Code. Repeated usage lines of one model reply count once (the last wins). */
export function parseClaude(text, file = "") {
  const calls = new Map();
  let sessionId = basename(file, ".jsonl");
  let turnId;
  let turnLabel = "";
  for (const line of lines(text)) {
    sessionId = line.sessionId ?? sessionId;
    if (line.type === "user" && !line.isMeta && !line.isCompactSummary && !line.isSidechain) {
      const c = line.message?.content;
      const prompt = typeof c === "string" || (Array.isArray(c) && c.length && !c.some((p) => p?.type === "tool_result"));
      if (prompt) {
        turnId = line.uuid;
        turnLabel = label(c);
      }
      continue;
    }
    const m = line.message;
    if (line.type !== "assistant" || !m?.usage) continue;
    const at = Date.parse(line.timestamp);
    if (Number.isNaN(at)) continue;
    const key = m.id ?? line.uuid;
    const u = m.usage;
    const usage = { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 };
    const prev = calls.get(key);
    calls.set(key, { tool: "claude", sessionId, callId: m.id, turnId, turn: turnLabel, repo: undefined, cwd: line.cwd ?? prev?.cwd, model: m.model ?? "unknown", at: prev?.at ?? at, agent: Boolean(line.isSidechain), ...usage });
  }
  return [...calls.values()].filter((c) => c.model !== "<synthetic>");
}

/** One rollout file from Codex. `input_tokens` there includes cached tokens, so the cached part is split out. */
export function parseCodex(text, file = "") {
  const out = [];
  let sessionId = basename(file, ".jsonl");
  let cwd;
  let model = "unknown";
  let turnId;
  let turnLabel = "";
  let lastTotal = -1;
  for (const line of lines(text)) {
    const p = line.payload ?? {};
    if (line.type === "session_meta") {
      sessionId = p.id ?? sessionId;
      cwd = p.cwd ?? cwd;
    } else if (line.type === "turn_context") {
      model = p.model ?? model;
      cwd = p.cwd ?? cwd;
    } else if (line.type === "event_msg" && p.type === "task_started") {
      turnId = p.turn_id;
      turnLabel = "";
    } else if (line.type === "event_msg" && p.type === "user_message" && !turnLabel) {
      turnLabel = label(String(p.message ?? ""));
    } else if (line.type === "event_msg" && p.type === "token_count" && p.info?.last_token_usage) {
      const total = p.info.total_token_usage?.total_tokens ?? 0;
      if (total !== 0 && total === lastTotal) continue; // the same reading logged twice
      lastTotal = total;
      const u = p.info.last_token_usage;
      const cached = u.cached_input_tokens ?? 0;
      const at = Date.parse(line.timestamp);
      if (Number.isNaN(at)) continue;
      out.push({ tool: "codex", sessionId, callId: `${turnId ?? "t"}-${out.length}`, turnId, turn: turnLabel, cwd, model, at, agent: false, input: Math.max(0, (u.input_tokens ?? 0) - cached), cacheRead: cached, cacheWrite: 0, output: u.output_tokens ?? 0 });
    }
  }
  return out;
}

export function readAll({ home = homedir(), tool = "all", since = 0 } = {}) {
  const calls = [];
  const sources = [];
  if (tool !== "codex") sources.push([join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects"), parseClaude]);
  if (tool !== "claude") sources.push([join(process.env.CODEX_HOME || join(home, ".codex"), "sessions"), parseCodex]);
  for (const [dir, parse] of sources) {
    for (const file of walk(dir)) {
      try {
        if (since && statSync(file).mtimeMs < since) continue;
        calls.push(...parse(readFileSync(file, "utf8"), file));
      } catch {
        // an unreadable file is skipped
      }
    }
  }
  const repos = new Map();
  return calls
    .filter((c) => c.at >= since)
    .map((c) => {
      if (!repos.has(c.cwd)) repos.set(c.cwd, repoName(c.cwd));
      return { ...c, repo: repos.get(c.cwd), cost: costOf(c.model, c) };
    })
    .sort((a, b) => a.at - b.at);
}
