// USD per million tokens: [input, output, cache read]. List prices, so a subscription plan costs less than shown.
// Matching is by longest id prefix, so dated model ids still resolve.
const PRICES = {
  "claude-fable-5-2": [8, 40, 0.2],
  "claude-fable-5-1": [10, 50, 0.25],
  "claude-fable-5": [10, 50, 1],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-opus-4-8": [5, 25, 0.5],
  "claude-opus-4-7": [5, 25, 0.5],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-sonnet-5": [2, 10, 0.2],
  "claude-sonnet-4-6": [3, 15, 0.3],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
  "claude-haiku-4-5": [1, 5, 0.1],
  "gpt-5.6-sol": [5, 30, 0.5],
  "gpt-5.6-terra": [2, 12, 0.2],
  "gpt-5.6-luna": [0.2, 1.2, 0.02],
  "gpt-5.5": [5, 30, 0.5],
  "gpt-5.4-mini": [0.75, 4.5, 0.075],
  "gpt-5.4-nano": [0.2, 1.25, 0.02],
  "gpt-5.4": [2.5, 15, 0.25],
  "gpt-5-mini": [0.25, 2, 0.025],
  "gpt-5-nano": [0.05, 0.4, 0.005],
  "gpt-5": [1.25, 10, 0.125],
  "o4-mini": [1.1, 4.4, 0.275],
  "o3": [2, 8, 0.5],
};

const IDS = Object.keys(PRICES).sort((a, b) => b.length - a.length);

export function priceOf(model = "") {
  const id = IDS.find((key) => model.startsWith(key));
  return id ? PRICES[id] : undefined;
}

/** Cache writes cost 1.25x the input price on Anthropic models. */
export const CACHE_WRITE_FACTOR = 1.25;

/**
 * Cost of one model call in USD, or undefined for a model without a known price.
 * `input` is uncached input, `cacheRead` and `cacheWrite` are cached parts, all counted separately.
 */
export function costOf(model, { input = 0, cacheRead = 0, cacheWrite = 0, output = 0 }) {
  const price = priceOf(model);
  if (!price) return undefined;
  const [i, o, c] = price;
  return (input * i + cacheRead * c + cacheWrite * i * CACHE_WRITE_FACTOR + output * o) / 1e6;
}
