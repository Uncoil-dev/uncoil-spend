// USD per million tokens: [input, output, cache read]. List prices, so a subscription plan costs less than shown.
// Checked on 22 December 2026 against platform.claude.com/docs/en/about-claude/pricing and the pages of each model under
// developers.openai.com/api/docs/models. A model that is not listed has no price: it never borrows one from a similar name.
const PRICES = {
  "claude-fable-5-2": [8, 40, 0.2],
  "claude-fable-5-1": [10, 50, 0.25],
  "claude-fable-5": [10, 50, 1],
  "claude-opus-5-6": [4, 20, 0.2],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-opus-4-8": [5, 25, 0.5],
  "claude-opus-4-7": [5, 25, 0.5],
  "claude-opus-4-6": [5, 25, 0.5],
  "claude-opus-4-5": [5, 25, 0.5],
  "claude-opus-4-1": [15, 75, 1.5],
  "claude-opus-4": [15, 75, 1.5],
  "claude-sonnet-5-6": [2, 10, 0.1],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-sonnet-5": [2, 10, 0.2],
  "claude-sonnet-4-6": [3, 15, 0.3],
  "claude-sonnet-4-5": [3, 15, 0.3],
  "claude-sonnet-4": [3, 15, 0.3],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
  "claude-haiku-4-5": [1, 5, 0.1],
  "gpt-6.3-astra": [8, 40, 0.4],
  "gpt-6.2-astra": [8, 40, 0.4],
  "gpt-6.2-sol": [2, 10, 0.1],
  "gpt-6.1-sol": [2, 10, 0.1],
  "gpt-6.1-terra": [1, 5, 0.05],
  "gpt-6-astra": [10, 50, 1],
  "gpt-6-sol": [2, 10, 0.2],
  "gpt-6-luna": [0.1, 0.5, 0.01],
  "gpt-5.6": [5, 30, 0.5], // OpenAI routes this name to gpt-5.6-sol
  "gpt-5.6-sol": [5, 30, 0.5],
  "gpt-5.6-terra": [2, 12, 0.2],
  "gpt-5.6-luna": [0.2, 1.2, 0.02],
  "gpt-5.5": [5, 30, 0.5],
  "gpt-5.4": [2.5, 15, 0.25],
  "gpt-5.4-mini": [0.75, 4.5, 0.075],
  "gpt-5.4-nano": [0.2, 1.25, 0.02],
  "gpt-5.3-codex": [1.75, 14, 0.175],
  "gpt-5.2": [1.75, 14, 0.175],
  "gpt-5.2-codex": [1.75, 14, 0.175],
  "gpt-5.1": [1.25, 10, 0.125],
  "gpt-5.1-codex": [1.25, 10, 0.125],
  "gpt-5.1-codex-max": [1.25, 10, 0.125],
  "gpt-5.1-codex-mini": [0.25, 2, 0.025],
  "gpt-5": [1.25, 10, 0.125],
  "gpt-5-codex": [1.25, 10, 0.125],
  "gpt-5-mini": [0.25, 2, 0.025],
  "gpt-5-nano": [0.05, 0.4, 0.005],
  "o4-mini": [1.1, 4.4, 0.275],
  "o3": [2, 8, 0.5],
};

/** Claude models with a published fast mode price: twice the normal rates, for cached tokens too. */
const FAST_MODELS = new Set(["claude-fable-5-2", "claude-opus-5-6", "claude-opus-5-5", "claude-opus-5"]);
const FAST_FACTOR = 2;

/** The rates for a prompt of this size. Some models charge the whole request more once the prompt is long. */
function atSize(id, [input, output, cacheRead], promptTokens) {
  if (id === "claude-haiku-5-5" && promptTokens > 100_000) return [0.5, 2.5, 0.05];
  if (/^gpt-(6|5\.6|5\.5|5\.4$)/.test(id) && promptTokens > 272_000) return [input * 2, output * 1.5, cacheRead * 2];
  return [input, output, cacheRead];
}

/** Rates for a model id, with or without its release date, or undefined when the exact model, or its fast mode, has no known price. */
export function priceOf(model = "", promptTokens = 0, fast = false) {
  const id = model.replace(/\[1m\]$/, "").replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  if (!Object.hasOwn(PRICES, id) || (fast && !FAST_MODELS.has(id))) return undefined;
  return atSize(id, PRICES[id], promptTokens).map((rate) => rate * (fast ? FAST_FACTOR : 1));
}

/** Cache writes cost 1.25x the input price, on Claude and from GPT-5.6 on. */
const CACHE_WRITE_FACTOR = 1.25;
/** Writes kept for an hour cost 2x. */
const LONG_CACHE_WRITE_FACTOR = 2;

/** Older OpenAI models have no separate price for cache writes. */
const writeFactorOf = (model) => (/^(o\d|gpt-5(?!\.[6-9]))/.test(model) ? 1 : CACHE_WRITE_FACTOR);

/** What cache writes cost in USD at this input rate. `cacheWriteLong` is the part of `cacheWrite` kept for an hour. */
export function cacheWriteCost(model, inputRate, { cacheWrite = 0, cacheWriteLong = 0 }) {
  return (((cacheWrite - cacheWriteLong) * writeFactorOf(model) + cacheWriteLong * LONG_CACHE_WRITE_FACTOR) * inputRate) / 1e6;
}

/**
 * Cost of one model call in USD, or undefined for a model without a known price.
 * `input` is uncached input, `cacheRead` and `cacheWrite` are cached parts, all counted separately.
 */
export function costOf(model, { input = 0, cacheRead = 0, cacheWrite = 0, cacheWriteLong = 0, output = 0, fast = false }) {
  const price = priceOf(model, input + cacheRead + cacheWrite, fast);
  if (!price) return undefined;
  const [i, o, c] = price;
  return (input * i + cacheRead * c + output * o) / 1e6 + cacheWriteCost(model, i, { cacheWrite, cacheWriteLong });
}
