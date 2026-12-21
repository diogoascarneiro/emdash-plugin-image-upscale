import { apiFetch } from "emdash/plugin-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callRoute, RouteError } from "./admin-api";

vi.mock("emdash/plugin-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("emdash/plugin-utils")>()),
  apiFetch: vi.fn(),
}));

const respond = (body: BodyInit, status: number) => vi.mocked(apiFetch).mockResolvedValue(new Response(body, { status }));

describe("callRoute", () => {
  beforeEach(() => vi.resetAllMocks());

  it("returns the data of a successful call", async () => {
    respond(JSON.stringify({ data: { ok: 1 } }), 200);
    await expect(callRoute("upscale", { mediaId: "m1" })).resolves.toEqual({ ok: 1 });
    expect(vi.mocked(apiFetch).mock.calls[0]![0]).toBe("/_emdash/api/plugins/image-upscale/upscale");
  });

  it("throws a RouteError with the route's code and message", async () => {
    respond(JSON.stringify({ error: { code: "TRANSPARENT_IMAGE", message: "Has transparent areas." } }), 400);
    await expect(callRoute("upscale")).rejects.toMatchObject({ code: "TRANSPARENT_IMAGE", message: "Has transparent areas." });
    await expect(callRoute("upscale")).rejects.toBeInstanceOf(RouteError);
  });

  it("falls back to a generic message and a null code when the body isn't JSON or has no error", async () => {
    respond("<html>Bad gateway</html>", 502);
    await expect(callRoute("upscale")).rejects.toMatchObject({ code: null, message: "The image upscale plugin request failed" });
    respond(JSON.stringify({ error: { code: 5 } }), 500);
    await expect(callRoute("upscale")).rejects.toMatchObject({ code: null, message: "The image upscale plugin request failed" });
  });
});
