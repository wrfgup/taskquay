import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { assertAllowedPath, canonicalPathIdentity, expandHomePath, normalizeWslPath, resolveAllowedPath } from "./roots.js";

const home = homedir();

const wslProject = "\\\\wsl.localhost\\ubuntu\\home\\owner\\OpenViking";
assert.equal(normalizeWslPath("\\\\wsl$\\Ubuntu\\home\\owner\\OpenViking"), wslProject);
assert.equal(normalizeWslPath("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\owner\\OpenViking"), wslProject);
assert.equal(normalizeWslPath("//WSL.LOCALHOST/Ubuntu/home/owner/OpenViking"), wslProject);
assert.equal(normalizeWslPath("C:\\Project\\OpenViking"), undefined);
assert.equal(normalizeWslPath("\\\\server\\share\\OpenViking"), undefined);

assert.equal(expandHomePath("~"), home);
assert.equal(expandHomePath("~/personal/devspace"), resolve(home, "personal", "devspace"));
assert.equal(expandHomePath("~user/project"), "~user/project");
assert.equal(expandHomePath("$HOME/project"), "$HOME/project");

test("~ paths are allowed under absolute and ~ allowed roots", () => {
  assert.equal(
    assertAllowedPath("~/personal/devspace", [join(home, "personal")]),
    resolve(home, "personal", "devspace"),
  );

  assert.equal(
    assertAllowedPath("~/personal/devspace", ["~/personal"]),
    resolve(home, "personal", "devspace"),
  );
});

test("~ paths resolve against the home directory instead of the working directory", () => {
  // Home expansion applies before working-directory resolution, so a `~` path
  // resolves against the home directory rather than becoming a literal `~`
  // directory inside the workspace.
  assert.equal(
    resolveAllowedPath("~/personal/devspace", "/workspace", [join(home, "personal")]),
    resolve(home, "personal", "devspace"),
  );
});

if (process.platform === "win32") {
  assert.equal(canonicalPathIdentity(wslProject), wslProject);
  assert.equal(canonicalPathIdentity("C:\\Project\\OpenViking"), "c:\\project\\openviking");
  assert.equal(assertAllowedPath("\\\\wsl$\\Ubuntu\\home\\owner\\OpenViking\\src", [wslProject]), "\\\\wsl$\\Ubuntu\\home\\owner\\OpenViking\\src");
  for (const outside of [wslProject.toLowerCase(), `${wslProject}Other`, `${wslProject}\\..\\other`, wslProject.replace("ubuntu", "Debian")]) {
    assert.throws(() => assertAllowedPath(outside, [wslProject]), /outside allowed roots/);
  }
}

test("~ paths outside allowed roots are denied", () => {
  // A `~` path outside the allowed roots is denied instead of being silently
  // mapped inside the workspace. Skill reads rely on this: the denial lets the
  // read fall through to the skill-path resolver.
  assert.throws(
    () => {
      const workspace = resolve(home, "workspace");

      return resolveAllowedPath("~/file.txt", workspace, [workspace]);
    },
    /Path is outside allowed roots/,
  );
});

test("Windows paths on another drive are outside allowed roots", { skip: process.platform !== "win32" }, () => {
  assert.throws(
    () => assertAllowedPath("C:\\Users\\Administrator", ["G:\\Projects\\Dev\\Github\\devspace"]),
    /Path is outside allowed roots/,
  );
});
