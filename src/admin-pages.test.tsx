// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pages } from "./admin";
import { DEFAULT_SETTINGS } from "./plan";

const LIBRARY_URL = "/_emdash/admin/plugins/image-upscale/library";
const image = {
  id: "01M4E5ZF7SY21Q7V7G1NN8AK00",
  filename: "photo.png",
  mimeType: "image/png",
  width: 800,
  height: 600,
  size: 1000,
  createdAt: "2026-01-01T00:00:00Z",
  fileUrl: "/_emdash/api/media/file/photo.png",
  copy: null,
  transparent: false,
};
const copy = { id: "copy", filename: "photo-upscaled.webp", fileUrl: "/copy.webp", mimeType: "image/webp", width: 1632, height: 1224 };
const post = { collection: "posts", id: "p1", title: "A post" };

let routes: Record<string, (body: any) => unknown>;
let calls: Array<{ route: string; body: any }>;
let root: Root;
const callsTo = (route: string) => calls.filter((call) => call.route === route);

vi.mock("./replace", async (original) => ({
  ...(await original<typeof import("./replace")>()),
  replaceInPosts: vi.fn(async () => replaceResult),
}));
let replaceResult: unknown;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.getAnimations = () => [];
  // jsdom has no Navigation API, so pushes are announced here.
  const navigation = new EventTarget();
  Object.assign(window, { navigation });
  const push = History.prototype.pushState;
  vi.spyOn(window.history, "pushState").mockImplementation(function (this: History, ...args) {
    push.apply(window.history, args);
    navigation.dispatchEvent(Object.assign(new Event("currententrychange"), { navigationType: "push" }));
  });
  calls = [];
  routes = {
    settings: () => DEFAULT_SETTINGS,
    "site-info": () => ({ defaultLocale: "en", collections: [{ slug: "posts", label: "Posts", labelSingular: "Post" }] }),
    library: () => ({ items: [image], total: 1, page: 1, perPage: 25 }),
    image: () => image,
    usage: () => ({ entries: [], otherReferences: [] }),
    "cleanup/summary": () => ({ counts: null, olderCopiesChecked: true }),
    "batch/jobs": () => ({ queueEnabled: false, jobs: [] }),
    "entries/info": () => [],
  };
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const route = String(input).split("/plugins/image-upscale/")[1] ?? String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ route, body });
    const answer = routes[route];
    return answer
      ? Response.json({ success: true, data: await answer(body) })
      : Response.json({ success: false, error: { message: `no ${route}` } }, { status: 404 });
  });
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const wait = (ms = 50) => act(() => vi.advanceTimersByTimeAsync(ms));
async function open(page: keyof typeof pages, url: string) {
  window.history.replaceState(null, "", url);
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const Page = pages[page];
  act(() => root.render(<Page />));
  await wait(500);
}
const text = () => document.body.textContent ?? "";
const button = (name: string | RegExp) => {
  const found = [...document.querySelectorAll<HTMLElement>("button")].find((element) => {
    const label = (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
    return typeof name === "string" ? label === name : name.test(label);
  });
  if (!found) throw new Error(`No button ${name} in: ${text()}`);
  return found;
};
async function click(element: HTMLElement) {
  act(() => element.click());
  await wait();
}
const searchBox = () => document.querySelector<HTMLInputElement>('input[placeholder^="Search"]')!;
async function type(value: string, ms: number) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(searchBox(), value);
    searchBox().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait(ms);
}

describe("library search", () => {
  it("stays cleared when the sidebar link resets the list", async () => {
    await open("/library", LIBRARY_URL);
    await type("foo", 500);
    expect(window.location.search).toBe("?q=foo");

    act(() => window.history.pushState(null, "", LIBRARY_URL));
    await wait(1000);
    expect(searchBox().value).toBe("");
    expect(window.location.search).toBe("");
    expect(callsTo("library").at(-1)!.body.search).toBe("");
  });

  it("drops text still waiting to be searched when the list is reset", async () => {
    await open("/library", `${LIBRARY_URL}?q=foo`);
    await type("foobar", 100);
    act(() => window.history.pushState(null, "", LIBRARY_URL));
    await wait(1000);
    expect(searchBox().value).toBe("");
    expect(window.location.search).toBe("");
  });

  it("keeps the text as typed once its own search runs", async () => {
    await open("/library", LIBRARY_URL);
    await type("foo ", 500);
    expect(searchBox().value).toBe("foo ");
  });
});

/** What Back and Forward do: the URL changes, then popstate fires. */
async function traverse(url: string) {
  act(() => {
    window.history.replaceState(null, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await wait(500);
}
const imageUrl = `${LIBRARY_URL}?image=${image.id}`;
const row = () => document.querySelector<HTMLElement>("tbody tr td:nth-child(3)")!;

describe("open image", () => {
  it("is loaded fresh when it's opened again after an upscale", async () => {
    routes.usage = () => ({ entries: [post], otherReferences: [] });
    routes.upscale = () => {
      routes.image = () => ({ ...image, copy });
      const usage = { entries: [post], otherReferences: [] };
      return {
        mode: "new",
        mediaId: "copy",
        originalMediaId: image.id,
        width: 1632,
        height: 1224,
        fileUrl: "/copy.webp",
        originalDeleted: false,
        original: image,
        upscaled: copy,
        usage,
      };
    };
    await open("/library", LIBRARY_URL);
    await click(row());
    await click(button("Upscale"));
    expect(callsTo("upscale")).toHaveLength(1);

    await traverse(LIBRARY_URL);
    await traverse(imageUrl);
    expect(text()).toContain("Compare with its upscaled copy");
  });

  const replaceAll = async ({ deleteOriginal }: { deleteOriginal: boolean }) => {
    routes.image = () => ({ ...image, copy });
    routes.usage = () => ({ entries: [post], otherReferences: [] });
    routes["/_emdash/api/content/posts/p1"] = () => ({ item: { id: "p1", status: "published", locale: "en", data: { title: "A post" } } });
    replaceResult = {
      posts: [{ ...post, outcome: "published" }],
      originalDeleted: deleteOriginal,
      remaining: { entries: [], otherReferences: [] },
    };
    await open("/library", imageUrl);
    await click(button(/^Replace in post/));
    await wait(500);
    routes.usage = () => ({ entries: [], otherReferences: [] });
    routes.image = () => ({ ...image, filename: "photo (original).png", copy });
    await click(button("Replace in 1 post"));
    await click(button("Done"));
    await wait(500);
  };

  it("shows its new name and usage after its posts are replaced", async () => {
    await replaceAll({ deleteOriginal: false });
    expect(text()).toContain("Viewing photo (original).png");
    expect(() => button(/^Replace in post/)).toThrow();
  });

  it("closes once a replace deleted it", async () => {
    await replaceAll({ deleteOriginal: true });
    expect(window.location.search).toBe("");
    expect(text()).not.toContain("Viewing");
  });
});

describe("deleting an image", () => {
  const confirmDelete = async () => {
    routes["media/delete"] = () => ({ deleted: true, usage: { entries: [], otherReferences: [] } });
    await open("/cleanup", "/_emdash/admin/plugins/image-upscale/cleanup?filter=unused");
    await click(button("Delete photo.png"));
    await click(document.querySelector<HTMLElement>("[role=dialog] [role=checkbox]")!);
    await click(button("Delete 1 image"));
  };
  const seconds = async (count: number) => {
    for (let second = 0; second < count; second++) await wait(1000);
  };

  it("waits 10 seconds, then deletes it once", async () => {
    await confirmDelete();
    await seconds(9);
    expect(callsTo("media/delete")).toHaveLength(0);
    await seconds(5);
    expect(callsTo("media/delete").map((call) => call.body)).toEqual([{ mediaId: image.id }]);
  });

  it("deletes nothing after Undo, or when the page is left", async () => {
    await confirmDelete();
    expect(document.activeElement?.textContent).toBe("Undo");
    await click(button("Undo"));
    await seconds(12);
    await click(button("Delete photo.png"));
    await click(document.querySelector<HTMLElement>("[role=dialog] [role=checkbox]")!);
    await click(button("Delete 1 image"));
    act(() => root.render(null));
    await seconds(12);
    expect(callsTo("media/delete")).toHaveLength(0);
  });

  it("deletes once when Delete now is clicked twice", async () => {
    await confirmDelete();
    const deleteNow = button("Delete now");
    act(() => {
      deleteNow.click();
      deleteNow.click();
    });
    await seconds(12);
    expect(callsTo("media/delete")).toHaveLength(1);
  });
});
