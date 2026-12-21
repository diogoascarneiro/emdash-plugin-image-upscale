import { describe, expect, it } from "vitest";
import { groupTranslations } from "./translations";

const post = (id: string, locale: string, translationGroup: string | null = "G1", collection = "posts") => ({
  collection,
  id,
  locale,
  translationGroup,
});

describe("groupTranslations", () => {
  it("puts translations under the entry in the default locale, wherever it was listed", () => {
    const groups = groupTranslations([post("ja", "ja-jp"), post("en", "en-us"), post("de", "de-de")], "en-us");
    expect(groups).toEqual([{ main: post("en", "en-us"), translations: [post("ja", "ja-jp"), post("de", "de-de")] }]);
  });

  it("falls back to the first entry when none is in the default locale", () => {
    const [group] = groupTranslations([post("zh-tw", "zh-tw"), post("zh-cn", "zh-cn")], "en-us");
    expect(group.main.id).toBe("zh-tw");
    expect(group.translations.map((entry) => entry.id)).toEqual(["zh-cn"]);
  });

  it("keeps separate entries, other collections and entries without a group apart", () => {
    const entries = [post("a", "en-us", "G1"), post("b", "en-us", "G2"), post("c", "en-us", "G1", "pages"), post("d", "en-us", null)];
    expect(groupTranslations(entries, "en-us").map((group) => [group.main.id, group.translations.length])).toEqual([
      ["a", 0],
      ["b", 0],
      ["c", 0],
      ["d", 0],
    ]);
  });

  it("matches the default locale regardless of case", () => {
    expect(groupTranslations([post("fr", "fr-fr"), post("en", "EN-US")], "en-us")[0].main.id).toBe("en");
  });

  it("falls back to the first entry when there is no default locale", () => {
    const [group] = groupTranslations([post("fr", "fr-fr"), post("en", "en-us")], null);
    expect(group.main.id).toBe("fr");
    expect(group.translations.map((entry) => entry.id)).toEqual(["en"]);
  });

  it("handles entries with no locale and with an undefined translation group", () => {
    const entries = [
      { collection: "posts", id: "a" },
      { collection: "posts", id: "b", locale: null },
    ];
    expect(groupTranslations(entries, "en-us")).toEqual([
      { main: entries[0], translations: [] },
      { main: entries[1], translations: [] },
    ]);
  });

  it("returns nothing for no entries", () => {
    expect(groupTranslations([], "en-us")).toEqual([]);
  });
});
