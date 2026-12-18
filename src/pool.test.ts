import { describe, expect, it } from "vitest";
import { runWithConcurrency } from "./pool";

describe("runWithConcurrency", () => {
  it("runs every item, never more than `concurrency` at once", async () => {
    let running = 0;
    let peak = 0;
    const done: number[] = [];
    await runWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      done.push(item);
    });
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(peak).toBe(3);
  });

  it("stops taking new items once asked to stop", async () => {
    const done: number[] = [];
    await runWithConcurrency(
      [1, 2, 3, 4, 5],
      1,
      async (item) => void done.push(item),
      () => done.length >= 2,
    );
    expect(done).toEqual([1, 2]);
  });
});
