import test from "node:test";
import assert from "node:assert/strict";
import { verifiedDesktopVersion } from "./codex-projects.js";

test("only independently verified Desktop protocol versions are admitted", () => {
  assert(verifiedDesktopVersion("codex-cli 0.153.4\r\n"));
  assert(verifiedDesktopVersion("codex-cli 0.154.0-alpha.6.2\n"));
  assert(verifiedDesktopVersion("codex-cli 0.155.0-alpha.9.2\n"));
  assert(verifiedDesktopVersion("codex-cli 0.159.2\r\n"));
  assert(verifiedDesktopVersion("codex-cli 0.163.0-alpha.10.2\r\n"));
  assert(verifiedDesktopVersion("codex-cli 0.167.0-alpha.3.2\r\n"));
  for (const value of ["codex-cli 0.167.0-alpha.3.3", "codex-cli 0.163.0", "codex-cli 0.163.0-alpha.10.3", "codex-cli 0.163.0-alpha.10.2\nextra"]) {
    assert.equal(verifiedDesktopVersion(value), false);
  }
  for (const value of ["codex-cli 0.159.3", "codex-cli 0.160.0", "codex-cli 0.159.2\nextra", "codex-cli 0.155.0", "codex-cli 0.155.0-alpha.9.3", "codex-cli 0.154.0", "codex-cli 0.154.0-alpha.6.3", "codex-cli 0.135.0", "codex-cli 0.154.0-alpha.6.2\nextra", "other-cli 0.153.4", ""]) {
    assert.equal(verifiedDesktopVersion(value), false);
  }
});
