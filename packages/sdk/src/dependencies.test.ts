// Installing Memora should stay light: ethers alone is 16 MB. Signing and
// recovery come from @memora-hq/memora-protocol (built on @noble/curves).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const packages = ["sdk", "verifier", "cli"];

describe("published package dependencies", () => {
  it.each(packages)("%s does not depend on ethers at runtime", (name) => {
    const manifest = JSON.parse(readFileSync(new URL(`../../${name}/package.json`, import.meta.url), "utf8"));
    expect(Object.keys(manifest.dependencies ?? {})).not.toContain("ethers");
  });
});
