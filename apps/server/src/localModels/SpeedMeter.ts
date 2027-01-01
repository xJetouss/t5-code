// T5 Code: how fast a local model writes, read from its answer as it passes through the gateway.

/** Shorter answers say more about the clock than about the model. */
const MIN_TOKENS = 8;
const MIN_LIVE_MS = 500;
const TAIL_CHARS = 4096;
const EVENT_START = "\ndata: {";

const lastNumber = (text: string, key: string): number => {
  const at = text.lastIndexOf(`"${key}":`);
  return at === -1 ? 0 : Number.parseFloat(text.slice(at + key.length + 3)) || 0;
};

/**
 * Fed with an answer's text and the time it came; returns the tokens per second known so far, or
 * null. Engines stream one event per token. The speed llama.cpp reports at the end replaces the
 * count, since it leaves out the time the client took.
 */
export function speedMeter(): (text: string, now: number) => number | null {
  let tail = "\n";
  let firstAt: number | null = null;
  let events = 0;
  return (text, now) => {
    // An event's start may be split over two chunks: look again at the end of the last one.
    const fresh = tail.slice(1 - EVENT_START.length) + text;
    const added = fresh.split(EVENT_START).length - 1;
    tail = (tail + text).slice(-TAIL_CHARS);
    if (lastNumber(tail, "predicted_n") >= MIN_TOKENS) {
      const reported = lastNumber(tail, "predicted_per_second");
      if (reported > 0) return reported;
    }
    if (added === 0) return null;
    if (firstAt === null) {
      firstAt = now;
      return null;
    }
    events += added;
    const elapsed = now - firstAt;
    return events >= MIN_TOKENS && elapsed >= MIN_LIVE_MS ? (events * 1000) / elapsed : null;
  };
}
