import { describe, expect, it } from "vitest";
import { readUrlState, urlSearch } from "./admin";

describe("library URL state", () => {
  it("leaves defaults out, so the plain page has a clean URL", () => {
    expect(urlSearch("library", readUrlState("library", "").query, null)).toBe("");
  });

  it("round-trips the query and the open image", () => {
    const search = "?filter=all&q=og+image&type=case_studies&sort=smallest&page=3&image=01M4E5ZF7SY21Q7V7G1NN8AK00";
    const { query, imageId } = readUrlState("library", search);
    expect(query).toEqual({ page: 3, search: "og image", collection: "case_studies", filter: "all", sort: "smallest" });
    expect(imageId).toBe("01M4E5ZF7SY21Q7V7G1NN8AK00");
    expect(urlSearch("library", query, imageId)).toBe(search);
  });

  it("drops values a page doesn't offer", () => {
    const { query } = readUrlState("cleanup", "?filter=all&sort=random&page=-2");
    expect(query).toMatchObject({ filter: "used-with-copy", sort: "newest", page: 1 });
    expect(readUrlState("library", "?filter=unused").query.filter).toBe("candidates");
  });
});
