import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { REFUSAL_CODE_DESCRIPTIONS } from "../src/refusals.js";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("packaged agent skill", () => {
  it("documents every refusal code from the one runtime registry", () => {
    const skill = readFileSync(join(packageRoot, "SKILL.md"), "utf8");

    for (const code of Object.keys(REFUSAL_CODE_DESCRIPTIONS)) {
      expect(skill, `SKILL.md is missing ${code}`).toContain(`\`${code}\``);
    }
  });

  it("states the exact protocol boundary and all four harnesses", () => {
    const skill = readFileSync(join(packageRoot, "SKILL.md"), "utf8");

    expect(skill).toContain(
      "the payment binds the URL and the transfer; the method and body are schema-validated but not payment-bound",
    );
    for (const harness of ["Claude Code", "Claude Desktop", "Cursor", "VS Code"]) {
      expect(skill).toContain(harness);
    }
  });
});
