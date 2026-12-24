// Optional: send the spend (never prompts, answers or code) to an Uncoil project so it shows on the Costs page.
// Ids and start times match the Claude Code and Codex tracing plugins: Uncoil needs both to see that a step was already sent.
import { createHash } from "node:crypto";

const id = (...parts) => createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 32);
export const HOSTS = { eu: "https://eu.cloud.uncoil.dev", us: "https://us.cloud.uncoil.dev" };

export function hostFor(env = process.env) {
  const key = env.UNCOIL_API_KEY ?? "";
  const region = env.UNCOIL_REGION || /^uncoil_sk_live_(eu|us)_/.exec(key)?.[1] || "eu";
  return (env.UNCOIL_HOST || HOSTS[region] || HOSTS.eu).replace(/\/+$/, "");
}

// Work without an end mark is over once its turn has been quiet this long, for example after an interrupt.
const QUIET_MS = 60 * 60 * 1000;

/** What else sets the price of a call, in the shape the Claude Code plugin sends it: cache writes kept for an hour, and fast mode. */
function priced(c) {
  const usage = {
    ...(c.cacheWriteLong ? { cache_creation: { ephemeral_1h_input_tokens: c.cacheWriteLong } } : {}),
    ...(c.fast ? { speed: "fast" } : {}),
  };
  return Object.keys(usage).length ? { usage } : {};
}

export function spansFor(calls, now = Date.now()) {
  const lastAt = new Map();
  for (const c of calls) lastAt.set(c.turnId, Math.max(lastAt.get(c.turnId) ?? 0, c.at));
  const spans = [];
  const codex = new Map();
  for (const c of calls) {
    // An older plugin stored this call under another id, so sending it would count it twice.
    if (c.alreadySent) continue;
    // A call or Codex turn still being written would be stored with only part of its tokens.
    if (!c.complete && now - lastAt.get(c.turnId) < QUIET_MS) continue;
    const runId = id(c.sessionId, c.turnId ?? "none");
    const base = { runId, sessionId: c.sessionId, tags: [c.tool === "codex" ? "codex" : "claude-code", `repo:${c.repo}`, "uncoil-spend"], traceName: c.tool === "codex" ? "Codex turn" : "Claude Code turn", spanType: "llm_call", modelId: c.model, input: "[not sent]", output: "[not sent]" };
    if (c.tool === "codex") {
      const t = codex.get(runId) ?? { ...base, spanId: id(runId, "model"), createdAt: new Date(c.startedAt ?? c.at).toISOString(), latencyMs: 0, inputTokens: 0, outputTokens: 0, metadata: { source: "uncoil-spend", cacheReadTokens: 0, cacheWriteTokens: 0 } };
      // Uncoil refuses a step without a duration. The last token reading is the closest thing here to the end of the turn.
      t.latencyMs = Math.max(t.latencyMs, c.at - (c.startedAt ?? c.at));
      t.inputTokens += c.input + c.cacheRead + c.cacheWrite;
      t.metadata.cacheReadTokens += c.cacheRead;
      t.metadata.cacheWriteTokens += c.cacheWrite;
      t.outputTokens += c.output;
      codex.set(runId, t);
      continue;
    }
    spans.push({ ...base, spanId: id(runId, "model", c.callId), createdAt: new Date(c.startedAt ?? c.at).toISOString(), latencyMs: 0, inputTokens: c.input + c.cacheRead + c.cacheWrite, outputTokens: c.output, metadata: { source: "uncoil-spend", cacheReadTokens: c.cacheRead, cacheWriteTokens: c.cacheWrite, ...priced(c), ...(c.summary ? { purpose: "compact" } : {}), subagent: c.agent } });
  }
  return [...spans, ...codex.values()];
}

export async function send(calls, { apiKey, host, fetchImpl = fetch }) {
  let sent = 0;
  let failed = 0;
  for (const span of spansFor(calls)) {
    let ok = false;
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      try {
        const res = await fetchImpl(`${host}/api/ingest`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify(span), signal: AbortSignal.timeout(8000) });
        ok = res.ok;
        if (!ok && res.status !== 429 && res.status < 500) break;
      } catch {
        // network error: retry
      }
      if (!ok) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
    ok ? sent++ : failed++;
  }
  return { sent, failed };
}
