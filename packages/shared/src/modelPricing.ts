// T5 Code: whether a model listing marks a model as free, shared by every custom-API provider.
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// A missing (null) price is unknown, not free.
function priceIsZero(value: unknown): boolean | undefined {
  if (typeof value === "number") return value === 0;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value.trim());
    return Number.isNaN(parsed) ? undefined : parsed === 0;
  }
  return undefined;
}

// Only an explicit free marker: a `:free`/`-free`/`_free` suffix, a `free/` namespace or "(free)".
const FREE_NAME = /(?:[-_:]free$|^free\/|\(free\))/i;

function pricesAreZero(prices: Json): boolean | undefined {
  let any = false;
  for (const [key, value] of Object.entries(prices)) {
    if (key === "discount" || key === "currency" || key === "unit") continue;
    const zero = isObject(value) ? pricesAreZero(value) : priceIsZero(value);
    if (zero === undefined) continue;
    any = true;
    if (!zero) return false;
  }
  return any ? true : undefined;
}

/**
 * Free per the listing: a `:free`/`-free` id or name, a free flag or tag, or prices that are all
 * zero in any of the shapes gateways use (OpenRouter `pricing`, models.dev `cost`, flat `price`).
 * Unknown pricing is never free.
 */
export function modelIsFree(id: string, model: Json): boolean | undefined {
  const name = typeof model.name === "string" ? model.name : "";
  if (FREE_NAME.test(id) || FREE_NAME.test(name)) return true;
  if (model.is_free === true || model.free === true) return true;
  if (model.is_free === false || model.free === false) return false;
  for (const key of ["tags", "labels", "capabilities"]) {
    const list = model[key];
    if (Array.isArray(list) && list.some((tag) => typeof tag === "string" && /^free$/i.test(tag)))
      return true;
  }
  for (const key of ["pricing", "cost", "price", "prices"]) {
    const prices = model[key];
    if (isObject(prices)) {
      const zero = pricesAreZero(prices);
      if (zero !== undefined) return zero;
    } else if (prices !== undefined) {
      const zero = priceIsZero(prices);
      if (zero !== undefined) return zero;
    }
  }
  return undefined;
}
