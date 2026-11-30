import { describe, expect, it } from "vitest";

import { CONTINENTS, COUNTRIES, expandPlaces } from "@/lib/places";

describe("country and continent selection", () => {
  it("offers every country", () => {
    expect(COUNTRIES.length).toBeGreaterThanOrEqual(193);
    expect(new Set(COUNTRIES.map((c) => c.code)).size).toBe(COUNTRIES.length);
    expect(COUNTRIES.find((c) => c.code === "NG")?.name).toBe("Nigeria");
  });

  it("turns a continent into all of its countries", () => {
    const africa = expandPlaces(["africa"]);

    expect(africa).toHaveLength(54);
    expect(africa).toContain("KE");
    expect(africa).not.toContain("FR");
  });

  it("mixes continents and single countries without duplicates", () => {
    const picked = expandPlaces(["oceania", "AU", "DE"]);

    expect(picked.filter((c) => c === "AU")).toHaveLength(1);
    expect(picked).toContain("DE");
    expect(expandPlaces(["world"])).toHaveLength(
      CONTINENTS.find((c) => c.id === "world")?.codes.length ?? 0,
    );
  });
});
