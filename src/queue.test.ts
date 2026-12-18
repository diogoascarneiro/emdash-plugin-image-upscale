import { describe, expect, it, vi } from "vitest";
import { processImageUpscaleBatch, type UpscaleQueueMessage, type UpscaleQueueRuntime } from "./queue";

function message(id: string, body: unknown, attempts = 1) {
  return { id, body, attempts, ack: vi.fn(), retry: vi.fn() } satisfies UpscaleQueueMessage;
}

function runtimeWith(handle: (path: string, body: unknown) => Promise<{ success: boolean; data?: unknown }>) {
  const calls: unknown[][] = [];
  const handlePluginApiRoute = vi.fn(async (pluginId: string, method: string, path: string, request: Request) => {
    const body = await request.json();
    calls.push([pluginId, method, path, body]);
    return handle(path, body);
  });
  return { runtime: { handlePluginApiRoute } satisfies UpscaleQueueRuntime, calls };
}

const settingsRoute = (imagesAtATime: number) => ({ success: true, data: { imagesAtATime } });

describe("processImageUpscaleBatch", () => {
  it("reads settings first, routes each message kind, and acks on success", async () => {
    const { runtime, calls } = runtimeWith(async (path) => (path === "settings" ? settingsRoute(4) : { success: true }));
    const batch = message("1", { kind: "batch", jobId: "job-1", mediaId: "m1" });
    const auto = message("2", { kind: "auto", mediaId: "m2" });

    await processImageUpscaleBatch([batch, auto], runtime);

    expect(calls).toEqual([
      ["image-upscale", "POST", "settings", {}],
      ["image-upscale", "POST", "batch/item", { jobId: "job-1", mediaId: "m1" }],
      ["image-upscale", "POST", "auto-upscale", { mediaId: "m2" }],
    ]);
    expect(batch.ack).toHaveBeenCalledOnce();
    expect(auto.ack).toHaveBeenCalledOnce();
  });

  it("retries when the route reports failure", async () => {
    const { runtime } = runtimeWith(async (path) => (path === "settings" ? settingsRoute(4) : { success: false }));
    const failing = message("1", { kind: "auto", mediaId: "m1" });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await processImageUpscaleBatch([failing], runtime);

    expect(failing.retry).toHaveBeenCalledOnce();
    expect(failing.ack).not.toHaveBeenCalled();
  });

  it("acks a malformed body without calling a route", async () => {
    const { runtime, calls } = runtimeWith(async () => settingsRoute(4));
    const malformed = message("1", { kind: "batch", jobId: "", mediaId: "m1" });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await processImageUpscaleBatch([malformed], runtime);

    expect(malformed.ack).toHaveBeenCalledOnce();
    expect(calls.map(([, , path]) => path)).toEqual(["settings"]);
  });

  it("never runs more routes at once than imagesAtATime", async () => {
    let inFlight = 0;
    let peak = 0;
    const { runtime } = runtimeWith(async (path) => {
      if (path === "settings") return settingsRoute(2);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { success: true };
    });
    const messages = Array.from({ length: 6 }, (_, index) => message(String(index), { kind: "auto", mediaId: `m${index}` }));

    await processImageUpscaleBatch(messages, runtime);

    expect(peak).toBe(2);
    for (const each of messages) expect(each.ack).toHaveBeenCalledOnce();
  });

  describe("after the retries run out", () => {
    const failItem = (recordFailure: () => Promise<{ success: boolean }>) =>
      runtimeWith(async (path) => {
        if (path === "settings") return settingsRoute(4);
        if (path === "batch/record-failure") return recordFailure();
        return { success: false };
      });

    it("records a batch message as failed and acks it", async () => {
      const { runtime, calls } = failItem(async () => ({ success: true }));
      const last = message("1", { kind: "batch", jobId: "job-1", mediaId: "m1" }, 4);
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await processImageUpscaleBatch([last], runtime);

      // The raw route error goes to the logs; the Batch jobs tab gets a fixed sentence.
      expect(calls.at(-1)).toEqual([
        "image-upscale",
        "POST",
        "batch/record-failure",
        { jobId: "job-1", mediaId: "m1", message: expect.stringContaining("kept failing after 3 retries") },
      ]);
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ event: "image_upscale_queue_message_failed", error: expect.stringContaining("batch/item failed") }),
      );
      expect(last.ack).toHaveBeenCalledOnce();
      expect(last.retry).not.toHaveBeenCalled();
    });

    it("keeps retrying while attempts are within the limit", async () => {
      const { runtime, calls } = failItem(async () => ({ success: true }));
      const third = message("1", { kind: "batch", jobId: "job-1", mediaId: "m1" }, 3);
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      await processImageUpscaleBatch([third], runtime);

      expect(third.retry).toHaveBeenCalledOnce();
      expect(calls.map(([, , path]) => path)).not.toContain("batch/record-failure");
    });

    it("retries when recording the failure fails too", async () => {
      const { runtime } = failItem(async () => ({ success: false }));
      const last = message("1", { kind: "batch", jobId: "job-1", mediaId: "m1" }, 4);
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      await processImageUpscaleBatch([last], runtime);

      expect(last.retry).toHaveBeenCalledOnce();
      expect(last.ack).not.toHaveBeenCalled();
    });

    it("always retries auto messages", async () => {
      const { runtime, calls } = failItem(async () => ({ success: true }));
      const auto = message("1", { kind: "auto", mediaId: "m1" }, 10);
      vi.spyOn(console, "error").mockImplementation(() => undefined);

      await processImageUpscaleBatch([auto], runtime);

      expect(auto.retry).toHaveBeenCalledOnce();
      expect(calls.map(([, , path]) => path)).not.toContain("batch/record-failure");
    });
  });
});
