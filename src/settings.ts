import type { PluginContext } from "emdash";
import { DEFAULT_SETTINGS, resolveSettings, type UpscaleSettings } from "./plan";

export async function readSettings(ctx: PluginContext): Promise<UpscaleSettings> {
  const keys = Object.keys(DEFAULT_SETTINGS);
  const entries = await Promise.all(keys.map(async (key) => [key, await ctx.settings.get(key)] as const));
  return resolveSettings(Object.fromEntries(entries));
}
