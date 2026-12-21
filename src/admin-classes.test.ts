import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// Plugin pages get no Tailwind build of their own: only classes in EmDash's prebuilt admin CSS do anything.
const adminCss = readFileSync(createRequire(import.meta.url).resolve("@emdash-cms/admin/styles.css"), "utf8");
const MARKER_CLASSES = new Set(["group"]);

// className="…", or the string literals in className={…}, template literals included; `"key" in object` isn't a class.
function classNamesIn(source: string): string[] {
  const values = [...source.matchAll(/className=(?:"([^"]*)"|\{((?:[^{}]|\{[^{}]*\})*)\})/g)].flatMap(([, literal, expression = ""]) => {
    if (literal !== undefined) return [literal];
    const code = expression.replace(/["'][^"']*["']\s+in\s/g, "");
    const templates = [...code.matchAll(/`([^`]*)`/g)].map((match) => match[1]);
    const strings = templates.flatMap((template) => [...template.matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1]));
    const quoted = [code.replace(/`[^`]*`/g, ""), ...strings].flatMap((part) =>
      [...part.matchAll(/["']([^"']*)["']/g)].map((match) => match[1]),
    );
    return [...templates.map((template) => template.replace(/\$\{[^}]*\}/g, " ")), ...quoted];
  });
  return values.flatMap((value) => value.split(/\s+/)).filter(Boolean);
}

function inAdminCss(className: string): boolean {
  const selector = `.${className.replace(/[:[\]/.%()#,!]/g, "\\$&")}`;
  return [..."{:,> ["].some((next) => adminCss.includes(selector + next));
}

describe("admin classes", () => {
  it("only uses classes EmDash's admin stylesheet defines", () => {
    const files = readdirSync(new URL(".", import.meta.url)).filter((file) => /^admin.*\.tsx$/.test(file));
    const used = new Set(files.flatMap((file) => classNamesIn(readFileSync(new URL(file, import.meta.url), "utf8"))));
    const missing = [...used].filter((className) => !MARKER_CLASSES.has(className) && !inAdminCss(className));
    expect(missing).toEqual([]);
  });
});
