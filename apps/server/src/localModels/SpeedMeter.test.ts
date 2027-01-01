import { describe, expect, it } from "vite-plus/test";

import { speedMeter } from "./SpeedMeter.ts";

const token = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';

describe("speedMeter", () => {
  it("counts streamed tokens, also when an event is split over two chunks", () => {
    const meter = speedMeter();
    let speed: number | null = null;
    for (let index = 0; index <= 20; index += 1) {
      meter(token.slice(0, 4), index * 100);
      speed = meter(token.slice(4), index * 100) ?? speed;
    }
    expect(speed).toBeCloseTo(10);
  });

  it("says nothing before there is enough to measure", () => {
    const meter = speedMeter();
    expect(meter(token, 0)).toBeNull();
    expect(meter(token, 2000)).toBeNull();
  });

  it("prefers the speed the engine reports", () => {
    const end =
      'data: {"choices":[],"timings":{"prompt_per_second":90.1,"predicted_n":40,"predicted_per_second":12.5}}\n\n';
    expect(speedMeter()(end, 0)).toBe(12.5);
  });

  it("reads one whole JSON answer and ignores a very short one", () => {
    const answer = (tokens: number) =>
      `{"choices":[],"timings":{"predicted_n":${tokens},"predicted_per_second":70}}`;
    expect(speedMeter()(answer(30), 0)).toBe(70);
    expect(speedMeter()(answer(2), 0)).toBeNull();
  });
});
