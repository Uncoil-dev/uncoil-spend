// Turns a Claude Code session transcript (one JSON object per line) into a list of turns.
// A turn starts at a prompt the person typed and holds every model call and tool call until the next prompt.

// uncoil-spend ships a copy of this file as spend/src/claude-session.mjs, and scripts/validate.mjs checks that the two match.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

function ms(timestamp) {
  const value = Date.parse(timestamp);
  return Number.isNaN(value) ? undefined : value;
}

function isPrompt(line) {
  if (line.type !== "user" || line.isMeta || line.isCompactSummary || line.isSidechain) return false;
  const content = line.message?.content;
  if (typeof content === "string") return true;
  return Array.isArray(content) && content.length > 0 && !content.some((part) => part?.type === "tool_result");
}

/** Background work that finishes writes its notice as a user line. Nobody typed it, so it is not a new turn. */
function isNotice(line) {
  return line.origin?.kind === "task-notification" || (typeof line.message?.content === "string" && line.message.content.startsWith("<task-notification>"));
}

function readLines(text) {
  const lines = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw));
    } catch {
      // A partly written last line is skipped and read on the next run.
    }
  }
  return lines;
}

const newTurn = (id, at, prompt) => ({ id, startedAt: at, endedAt: at, prompt, answer: "", calls: [], tools: [], done: false });

/** The tokens of one model call. `fast` is set when it ran in fast mode, which has its own higher price. */
function tokensOf(usage) {
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
  return {
    // Input counts cached tokens too, the same way the Uncoil SDKs count Anthropic usage.
    inputTokens: (usage.input_tokens ?? 0) + cacheReadTokens + cacheWriteTokens,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens,
    cacheWriteTokens,
    // The part of the cache writes kept for an hour, which costs more than the usual five minutes.
    cacheWriteLongTokens: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    fast: usage.speed === "fast",
  };
}

/** Adds one model reply or tool result line to the turn or subagent it belongs to. */
function addLine(turn, line) {
  const at = ms(line.timestamp);
  if (at !== undefined) turn.endedAt = at;
  // A tool result or Claude Code's own request to go on means another reply is coming.
  if (line.type === "user" || line.type === "assistant") turn.waiting = line.type === "user";

  if (line.type === "assistant" && line.message?.model === "<synthetic>") {
    // Claude Code's own note, such as an API error. No model was called.
    turn.answer = textOf(line.message.content) || turn.answer;
  } else if (line.type === "assistant" && line.message) {
    const message = line.message;
    let call = turn.calls.find((c) => c.id === message.id);
    if (!call) {
      // The model call started when its input was ready: the end of the previous step.
      const previous = turn.calls.at(-1);
      const lastTool = turn.tools.at(-1);
      const startedAt = Math.max(previous?.endedAt ?? turn.startedAt ?? at ?? 0, lastTool?.endedAt ?? 0) || at;
      call = { id: message.id ?? line.uuid ?? `call-${turn.calls.length + 1}`, cwd: line.cwd, model: message.model, startedAt, endedAt: at, text: "", toolIds: [], inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWriteLongTokens: 0, fast: false };
      turn.calls.push(call);
      // History copied into a forked session names the session that made the call.
      turn.sessionId ??= line.requestSessionId;
    }
    call.endedAt = at ?? call.endedAt;
    // Claude Code writes one line per content block and repeats the usage on each, so the last line wins.
    if (message.usage) Object.assign(call, tokensOf(message.usage));
    if (message.stop_reason) call.stopReason = message.stop_reason;
    for (const part of message.content ?? []) {
      if (part?.type === "text" && part.text) {
        call.text = call.text ? `${call.text}\n${part.text}` : part.text;
        turn.answer = part.text;
      } else if (part?.type === "tool_use") {
        call.toolIds.push(part.id);
        turn.tools.push({ id: part.id, callId: call.id, name: part.name, input: part.input, startedAt: at, endedAt: at });
      }
    }
  } else if (line.type === "user" && Array.isArray(line.message?.content)) {
    for (const part of line.message.content) {
      if (part?.type !== "tool_result") continue;
      const tool = turn.tools.find((t) => t.id === part.tool_use_id);
      if (!tool) continue;
      tool.returned = true;
      tool.agentId = line.toolUseResult?.agentId;
      tool.endedAt = at ?? tool.endedAt;
      tool.output = textOf(part.content) || (typeof part.content === "string" ? part.content : undefined);
      if (part.is_error) tool.error = true;
    }
  }
}

const hasAnswered = (turn) => turn.calls.at(-1)?.stopReason === "end_turn";

/**
 * The calls Claude Code makes to summarize a conversation, typed as /compact or on its own. They are in a file apart: one line
 * with what was sent, the lines of the request, then one line with the usage that came back, each naming the line before it.
 */
function summaryCalls(text) {
  const calls = [];
  const sentBy = new Map();
  for (const line of readLines(text)) {
    const record = line.attachment?.type === "model_call" ? line.attachment : undefined;
    const sent = record?.sent ? { model: record.sent.model, startedAt: ms(line.timestamp), agentId: record.sent.from?.runs?.[0]?.agentId } : sentBy.get(line.parentUuid);
    if (!sent) continue;
    sentBy.set(line.uuid, sent);
    if (!record?.came?.usage || !sent.model) continue;
    calls.push({ agentId: sent.agentId, call: { id: line.uuid, summary: true, cwd: line.cwd, model: sent.model.replace(/\[1m\]$/, ""), startedAt: sent.startedAt, endedAt: ms(line.timestamp), text: "", toolIds: [], stopReason: record.came.stop_reason ?? undefined, ...tokensOf(record.came.usage) } });
  }
  return calls;
}

/** The files Claude Code writes next to a session for its subagents, including nested ones, and for the calls that summarize it. */
export function readAgents(transcriptPath) {
  const agents = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // no subagents
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === "calls.jsonl.record") {
        try {
          agents.push({ summaries: true, text: readFileSync(path, "utf8"), changedAt: statSync(path).mtimeMs });
        } catch {
          // an unreadable file is tried again after the next turn
        }
      } else if (/^agent-.+\.jsonl$/.test(entry.name)) {
        try {
          const agent = { id: basename(entry.name, ".jsonl").slice("agent-".length), text: readFileSync(path, "utf8"), changedAt: statSync(path).mtimeMs };
          try {
            agent.meta = JSON.parse(readFileSync(path.replace(/\.jsonl$/, ".meta.json"), "utf8"));
          } catch {
            // older versions have no details file
          }
          agents.push(agent);
        } catch {
          // an unreadable file is tried again after the next turn
        }
      }
    }
  };
  walk(join(transcriptPath.replace(/\.jsonl$/, ""), "subagents"));
  return agents;
}

/**
 * Reads a session and the files of its subagents, given as { id, meta, text }, or { summaries, text } for the calls that summarize the conversation.
 * `turns` holds the main conversation. A turn with `follows` was not typed by the person and belongs to that earlier turn's run.
 * `agentCalls` holds each subagent model call once, with the turn that started the subagent, and `agentTools` the tools they used.
 * A call that summarized the conversation is there too, with the turn that was open, and has `call.summary`.
 * The two are apart so a call still counts when Claude Code was killed while its tool ran.
 */
export function parseTranscript(text, agents = []) {
  let sessionId;
  const turns = [];
  const inline = new Map();
  let turn;

  for (const line of readLines(text)) {
    sessionId ??= line.sessionId;
    if (line.isSidechain) {
      // Older Claude Code versions wrote subagent work into the session file itself.
      if (!turn) continue;
      if (!inline.has(turn)) inline.set(turn, newTurn(undefined, ms(line.timestamp), ""));
      addLine(inline.get(turn), line);
      continue;
    }

    if (isPrompt(line)) {
      const at = ms(line.timestamp);
      const prompt = textOf(line.message.content);
      const next = newTurn(line.uuid ?? `turn-${turns.length + 1}`, at, prompt);
      if (turn && isNotice(line)) {
        const toolId = /<tool-use-id>([^<]+)</.exec(prompt)?.[1];
        const starter = turns.find((t) => t.tools.some((tool) => tool.id === toolId)) ?? turn;
        next.follows = starter.follows ?? starter;
      }
      turn = next;
      turns.push(turn);
      continue;
    }
    // A stop hook can send Claude back to work after its answer. That answer was already sent, so what follows continues the same run.
    if (turn && line.type === "user" && line.isMeta && hasAnswered(turn)) {
      turn = { ...newTurn(line.uuid ?? `turn-${turns.length + 1}`, ms(line.timestamp), textOf(line.message?.content)), follows: turn.follows ?? turn };
      turns.push(turn);
      continue;
    }
    if (turn) addLine(turn, line);
  }
  // Every turn but the last is finished; the hook marks the last one when Claude Code stops.
  turns.forEach((t, index) => (t.done = index < turns.length - 1));

  const seen = new Set(turns.flatMap((t) => t.calls.map((call) => call.id)));
  const starters = new Map();
  const addStarters = (owner, tools) => {
    for (const tool of tools) {
      starters.set(tool.id, { turn: owner, toolId: tool.id });
      if (tool.agentId) starters.set(tool.agentId, { turn: owner, toolId: tool.id });
    }
  };
  for (const t of turns) addStarters(t, t.tools);

  const agentCalls = [];
  const agentTools = [];
  const addCalls = (work, owner, toolId, ended) => {
    work.calls.forEach((call, index) => {
      // A forked subagent's file repeats the model call that started it, so a message counts only where it is first seen.
      if (seen.has(call.id)) return;
      seen.add(call.id);
      const tools = work.tools.filter((tool) => tool.callId === call.id);
      const over = ended || call !== work.calls.at(-1);
      agentCalls.push({ id: `agent:${call.id}`, turn: owner, toolId, subagent: true, call, index, prompt: work.prompt, complete: over || Boolean(call.stopReason) });
      for (const tool of tools) agentTools.push({ id: `agent:${tool.id}`, turn: owner, tool, complete: over || Boolean(tool.returned) });
      addStarters(owner, tools);
    });
  };
  // This work always ended before its turn did, and only finished turns are sent.
  for (const [owner, work] of inline) addCalls(work, owner, undefined, true);

  const turnAt = (at = 0) => turns.findLast((t) => (t.startedAt ?? 0) <= at) ?? turns[0];
  const files = agents.filter((agent) => !agent.summaries).map(({ id, meta, text: content }) => {
    const lines = readLines(content);
    const first = lines.find((line) => line.type === "user" || line.type === "assistant");
    const work = newTurn(id, ms(first?.timestamp), first?.type === "user" ? textOf(first.message?.content) : "");
    for (const line of lines) addLine(work, line);
    return { id, meta: meta ?? {}, work };
  });
  // Outer subagents first, so the ones they started find their turn.
  files.sort((a, b) => (a.meta.spawnDepth ?? 1) - (b.meta.spawnDepth ?? 1) || (a.work.startedAt ?? 0) - (b.work.startedAt ?? 0));
  for (const { id, meta, work } of files) {
    const starter = starters.get(meta.toolUseId) ?? starters.get(id);
    // Without a link to the tool call, the turn that was open when the subagent started is the closest match.
    const owner = starter?.turn ?? turnAt(work.startedAt);
    if (owner) addCalls(work, owner, starter?.toolId, meta.finished === true);
  }
  for (const { agentId, call } of agents.filter((agent) => agent.summaries).flatMap((agent) => summaryCalls(agent.text))) {
    const starter = starters.get(agentId);
    const owner = starter?.turn ?? turnAt(call.startedAt);
    if (!owner || seen.has(call.id)) continue;
    seen.add(call.id);
    agentCalls.push({ id: `agent:${call.id}`, turn: owner, toolId: starter?.toolId, subagent: Boolean(agentId), call, index: 0, complete: true });
  }
  return { sessionId, turns, agentCalls, agentTools };
}
