import { apiFetch, isRecord, parseApiResponse } from "emdash/plugin-utils";
import type { ReplaceApi, ReplacementMedia, VersionedContent } from "./replace";
import type { MediaUsage } from "./upscale";

const API_BASE = "/_emdash/api/plugins/image-upscale";
// Matches the usage route's cap; replacing needs every post that uses the image.
const REPLACE_USAGE_ENTRIES = 500;

/** A plugin route's error, with the code the route set (PluginRouteError), so the admin can react to specific ones. */
export class RouteError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
  }
}

export async function callRoute<T>(route: string, body?: unknown): Promise<T> {
  const response = await apiFetch(`${API_BASE}/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) {
    const failure: unknown = await response.json().catch(() => null);
    const error = isRecord(failure) && isRecord(failure.error) ? failure.error : {};
    throw new RouteError(
      typeof error.message === "string" ? error.message : "The image upscale plugin request failed",
      typeof error.code === "string" ? error.code : null,
    );
  }
  return parseApiResponse<T>(response);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function emdashApi<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await apiFetch(`/_emdash/api/${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return parseApiResponse<T>(response, `EmDash's ${method} /${path} request failed`);
}

const contentPath = (collection: string, id: string) => `content/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`;

/** Content edits go through EmDash's REST API, like the post editor: drafts, edit locks and the usage index stay right. */
export const replaceApi: ReplaceApi = {
  getMedia: async (id) => (await emdashApi<{ item: ReplacementMedia }>(`media/${encodeURIComponent(id)}`)).item,
  findUsage: (mediaId) => callRoute<MediaUsage>("usage", { mediaId, includeContent: true, entriesPerCollection: REPLACE_USAGE_ENTRIES }),
  getContent: (collection, id) => emdashApi<VersionedContent>(contentPath(collection, id)),
  saveContent: (collection, id, body) => emdashApi<VersionedContent>(contentPath(collection, id), "PUT", body),
  publishContent: (collection, id, rev) => emdashApi(`${contentPath(collection, id)}/publish`, "POST", rev ? { _rev: rev } : {}),
  deleteMedia: (mediaId) => callRoute<{ deleted: boolean; usage: MediaUsage }>("media/delete", { mediaId }),
};

export function editorUrl(collection: string, id: string): string {
  return `/_emdash/admin/content/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`;
}
