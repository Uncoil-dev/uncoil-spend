import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autopsy, groupBy } from "../src/analyze.mjs";
import { main, parseArgs } from "../src/cli.mjs";
import { costOf } from "../src/prices.mjs";
import { parseClaude, parseCodex, readAll } from "../src/read.mjs";
import { render } from "../src/report.mjs";
import { send, spansFor } from "../src/send.mjs";

const jl = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n");
const asst = (t, id, usage, extra = {}) => ({ type: "assistant", sessionId: "s1", uuid: `u-${id}-${t}`, cwd: "/work/shop", timestamp: t, message: { id, model: "claude-sonnet-5-5", content: [], usage }, ...extra });
const prompt = (t, uuid, text) => ({ type: "user", sessionId: "s1", uuid, cwd: "/work/shop", timestamp: t, message: { content: text } });

const claude = jl(
  prompt("2026-12-01T10:00:00Z", "p1", "Fix the checkout bug"),
  asst("2026-12-01T10:00:01Z", "m1", { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 20000, output_tokens: 5 }),
  asst("2026-12-01T10:00:02Z", "m1", { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 20000, output_tokens: 300 }),
  asst("2026-12-01T10:01:00Z", "m2", { input_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 100, output_tokens: 50 }),
  prompt("2026-12-01T10:30:00Z", "p2", "Now add tests"),
  asst("2026-12-01T10:30:05Z", "m3", { input_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 20100, output_tokens: 80 }),
  asst("2026-12-01T10:30:06Z", "m4", { input_tokens: 100, output_tokens: 100 }, { isSidechain: true }),
);

test("a model reply that logs usage twice counts once, and subagent calls are kept apart", () => {
  const calls = parseClaude(claude, "s1.jsonl");
  assert.equal(calls.length, 4);
  const m1 = calls.find((c) => c.callId === "m1");
  assert.equal(m1.output, 300);
  assert.equal(m1.cacheWrite, 20000);
  assert.equal(calls.filter((c) => c.agent).length, 1);
  assert.equal(m1.turn, "Fix the checkout bug");
});

test("cost: cache reads are cheap, cache writes cost 25% more than input", () => {
  // sonnet-5-5: $2 in, $10 out, $0.1 cached per million
  assert.equal(costOf("claude-sonnet-5-5-20261201", { input: 1e6 }), 2);
  assert.equal(costOf("claude-sonnet-5-5", { cacheRead: 1e6 }), 0.1);
  assert.equal(costOf("claude-sonnet-5-5", { cacheWrite: 1e6 }), 2.5);
  assert.equal(costOf("some-new-model", { input: 5 }), undefined);
});

test("a cache rewrite after 5+ idle minutes is called out with what it cost; a quick follow-up is not", () => {
  const calls = parseClaude(claude).map((c) => ({ ...c, cost: costOf(c.model, c) }));
  const { findings } = autopsy(calls);
  const cold = findings.find((f) => f.kind === "cold-cache");
  assert.equal(cold.count, 1);
  assert.equal(cold.detail[0].gapMin, 29);
  // 20,100 tokens * ($2 * 1.25 - $0.1) per million
  assert.ok(Math.abs(cold.cost - (20100 * 2.4) / 1e6) < 1e-9);
});

test("codex: cached tokens are split out of input and a repeated reading is not counted twice", () => {
  const text = jl(
    { timestamp: "2026-12-02T09:00:00Z", type: "session_meta", payload: { id: "c1", cwd: "/work/api" } },
    { timestamp: "2026-12-02T09:00:01Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
    { timestamp: "2026-12-02T09:00:01Z", type: "turn_context", payload: { model: "gpt-5.4" } },
    { timestamp: "2026-12-02T09:00:02Z", type: "event_msg", payload: { type: "user_message", message: "list files" } },
    { timestamp: "2026-12-02T09:00:03Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 }, total_token_usage: { total_tokens: 1050 } } } },
    { timestamp: "2026-12-02T09:00:04Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 }, total_token_usage: { total_tokens: 1050 } } } },
  );
  const calls = parseCodex(text);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].input, calls[0].cacheRead, calls[0].output, calls[0].turn], [400, 600, 50, "list files"]);
});

test("end to end: reads both tools from disk, groups by day, repo and session", async () => {
  const home = mkdtempSync(join(tmpdir(), "spend-"));
  mkdirSync(join(home, ".claude", "projects", "shop"), { recursive: true });
  writeFileSync(join(home, ".claude", "projects", "shop", "s1.jsonl"), claude);
  const calls = readAll({ home, since: Date.parse("2026-11-01") });
  assert.equal(calls.length, 4);
  assert.equal(groupBy(calls, "day")[0].key, "2026-12-01");
  assert.equal(groupBy(calls, "repo")[0].key, "shop");
  assert.equal(groupBy(calls, "session").length, 1);
  const lines = [];
  await main(["--since", "2026-11-01", "--by", "repo"], { out: (s) => lines.push(s), home });
  assert.match(lines.join("\n"), /Spend \(list price\)/);
  assert.match(lines.join("\n"), /cold-cache/);
});

test("send uses the tracing plugins' ids, so a turn they already sent is updated and never double counted", async () => {
  const calls = parseClaude(claude).map((c) => ({ ...c, repo: "shop" }));
  const spans = spansFor(calls);
  assert.equal(spans.length, 4);
  assert.equal(spans.find((s) => s.tags.includes("repo:shop")).input, "[not sent]");
  const seen = [];
  const r = await send(calls, { apiKey: "k", host: "https://x", fetchImpl: async (url, init) => (seen.push({ url, auth: init.headers.authorization }), { ok: true }) });
  assert.deepEqual(r, { sent: 4, failed: 0 });
  const { createHash } = await import("node:crypto");
  const id = (...a) => createHash("sha1").update(a.join("|")).digest("hex").slice(0, 32);
  const runId = id("s1", "p1");
  assert.equal(spans[0].runId, runId);
  assert.equal(spans[0].spanId, id(runId, "model", "m1"));
  assert.equal(seen[0].url, "https://x/api/ingest");
  assert.equal(seen[0].auth, "Bearer k");
});

test("bad options give a clear message", () => {
  assert.throws(() => parseArgs(["--tool", "vim"]), /--tool/);
  assert.throws(() => parseArgs(["--nope"]), /Unknown option/);
});

test("the summary line says 1 session, not 1 sessions", () => {
  const calls = parseClaude(claude, "s1.jsonl");
  assert.match(render(calls), /across 1 session, 4 model calls\n/);
  assert.match(render(calls.slice(0, 1)), /across 1 session, 1 model call\n/);
  assert.match(render([{ ...calls[0], cost: undefined }]), /\n1 call on a model without a known price, counted as \$0\./);
});
