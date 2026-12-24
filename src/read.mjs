// Reads local Claude Code and Codex session logs into one flat list of model calls.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { parseTranscript, readAgents } from "./claude-session.mjs";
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

/** The turns the Claude Code plugin has sent from this computer. */
function pluginTurns(home) {
  const dir = join(home, ".claude", "uncoil-state");
  const sent = new Set();
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    // the plugin has not run here
  }
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
    try {
      const state = JSON.parse(readFileSync(join(dir, name), "utf8"));
      // The oldest versions saved only the list.
      for (const turnId of Array.isArray(state) ? state : (state.turns ?? [])) sent.add(turnId);
    } catch {
      // an unreadable file is skipped
    }
  }
  return sent;
}

/** One session from Claude Code and its subagents, read the way the tracing plugin reads it, so both give a call the same ids and start time. */
export function parseClaude(text, file = "", agents = []) {
  const session = parseTranscript(text, agents);
  const out = [];
  const add = (turn, call, agent, complete, readFrom) => {
    const owner = turn.follows ?? turn;
    const cacheRead = call.cacheReadTokens;
    const cacheWrite = call.cacheWriteTokens;
    const at = call.endedAt;
    if (call.model === "<synthetic>" || at === undefined) return;
    const fileSession = session.sessionId ?? basename(file, ".jsonl");
    const sessionId = owner.sessionId ?? fileSession;
    // Plugin 0.3.1 and older sent these under the turn and session they were read from.
    const moved = Boolean(turn.follows) || sessionId !== fileSession;
    out.push({ tool: "claude", sessionId, moved, readFrom, callId: call.id, turnId: owner.id, turn: label(owner.prompt), cwd: call.cwd, model: call.model ?? "unknown", at, startedAt: call.startedAt, agent, complete, input: call.inputTokens - cacheRead - cacheWrite, cacheRead, cacheWrite, cacheWriteLong: call.cacheWriteLongTokens, output: call.outputTokens, fast: call.fast, summary: Boolean(call.summary) });
  };
  for (const turn of session.turns) for (const call of turn.calls) add(turn, call, false, Boolean(call.stopReason) || turn.done || call !== turn.calls.at(-1), turn.id);
  for (const { turn, call, subagent, complete } of session.agentCalls) add(turn, call, subagent, complete);
  return out;
}

/** One rollout file from Codex. `input_tokens` there includes tokens read from and written to the cache, so both are split out. */
export function parseCodex(text, file = "") {
  const out = [];
  let sessionId = basename(file, ".jsonl");
  let cwd;
  let model = "unknown";
  let turnId;
  let turnLabel = "";
  let startedAt;
  let turnStart = 0;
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
      startedAt = Date.parse(line.timestamp);
      turnStart = out.length;
    } else if (line.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted")) {
      for (const call of out.slice(turnStart)) call.complete = true;
    } else if (line.type === "event_msg" && p.type === "user_message" && !turnLabel) {
      turnLabel = label(String(p.message ?? ""));
    } else if (line.type === "event_msg" && p.type === "item_completed" && p.item?.type === "UserMessage" && !turnLabel) {
      // Codex 0.150 and newer.
      turnLabel = label(p.item.content);
    } else if (line.type === "event_msg" && p.type === "token_count" && p.info?.last_token_usage) {
      const total = p.info.total_token_usage?.total_tokens ?? 0;
      if (total !== 0 && total === lastTotal) continue; // the same reading logged twice
      lastTotal = total;
      const u = p.info.last_token_usage;
      const promptTokens = u.input_tokens ?? 0;
      const cacheRead = Math.min(promptTokens, u.cached_input_tokens ?? 0);
      const cacheWrite = Math.min(promptTokens - cacheRead, u.cache_write_input_tokens ?? 0);
      const at = Date.parse(line.timestamp);
      if (Number.isNaN(at)) continue;
      out.push({ tool: "codex", sessionId, callId: `${turnId ?? "t"}-${out.length}`, turnId, turn: turnLabel, cwd, model, at, startedAt, agent: false, complete: false, input: promptTokens - cacheRead - cacheWrite, cacheRead, cacheWrite, output: u.output_tokens ?? 0 });
    }
  }
  return out;
}

export function readAll({ home = homedir(), tool = "all", since = 0 } = {}) {
  const calls = [];
  const sources = [];
  const seen = new Map();
  const sentTurns = pluginTurns(home);
  if (tool !== "codex") sources.push([join(process.env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "projects"), parseClaude]);
  if (tool !== "claude") sources.push([join(process.env.CODEX_HOME || join(home, ".codex"), "sessions"), parseCodex]);
  for (const [dir, parse] of sources) {
    for (const file of walk(dir)) {
      try {
        // Subagent files are read with the session they belong to.
        if (parse === parseClaude && file.split(sep).includes("subagents")) continue;
        const agents = parse === parseClaude ? readAgents(file) : [];
        if (since && statSync(file).mtimeMs < since && !agents.some((agent) => agent.changedAt >= since)) continue;
        for (const call of parse(readFileSync(file, "utf8"), file, agents)) {
          // A forked session starts with a copy of the first one's calls.
          if (parse === parseClaude) {
            const first = seen.get(call.callId);
            if ((first || call.moved) && sentTurns.has(call.readFrom)) (first ?? call).alreadySent = true;
            if (first) continue;
            seen.set(call.callId, call);
          }
          calls.push(call);
        }
      } catch {
        // an unreadable file is skipped
      }
    }
  }
  const repos = new Map();
  return calls
    // A Codex turn is sent as one record, so a turn that began before the period is left out whole.
    .filter((c) => (c.tool === "codex" ? (c.startedAt ?? c.at) : c.at) >= since)
    .map((c) => {
      if (!repos.has(c.cwd)) repos.set(c.cwd, repoName(c.cwd));
      return { ...c, repo: repos.get(c.cwd), cost: costOf(c.model, c) };
    })
    .sort((a, b) => a.at - b.at);
}
