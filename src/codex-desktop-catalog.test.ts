import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DesktopProjectMissingError, inspectDesktopCatalog, readDesktopCatalog } from "./codex-desktop-catalog.js";
import { projectPathKey, registerProject } from "./codex-projects.js";

const home = "C:\\Users\\fixture\\.codex", root = "D:\\projects\\voice-memory";
const state = { "local-projects": { client: { id: "client", name: "voice-memory", rootPaths: [root], createdAt: 1, updatedAt: 1 } },
  "app-server-project-id-by-legacy-project-id-by-host": { [`local:${home}`]: { client: "canonical" } },
  "thread-project-assignments": { original: { projectKind: "local", projectId: "client" } }, future: "preserve" };

test("app-server registration is not Desktop client registration", () => {
  assert.throws(() => inspectDesktopCatalog({ "local-projects": {} }, [root], home, projectPathKey), /has not saved/);
  assert.throws(() => inspectDesktopCatalog({ "local-projects": [] }, [root], home, projectPathKey));
  assert.throws(() => inspectDesktopCatalog({ ...state, "app-server-project-id-by-legacy-project-id-by-host": {} }, [root], home, projectPathKey), /mapping/);
  assert.deepEqual(inspectDesktopCatalog(state, ["d:/projects/voice-memory"], home, projectPathKey),
    { clientProjectId: "client", projectId: "canonical", threadIds: ["original"] });
  assert.equal(state.future, "preserve");
});

test("Desktop SQLite catalog takes precedence over the legacy JSON snapshot", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "devspace-desktop-catalog-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, ".codex-global-state.json"), JSON.stringify(state));
  const migrated = { ...state, "thread-project-assignments": { recent: { projectKind: "local", projectId: "client" } } };
  const db = new DatabaseSync(join(directory, ".codex-global-state.sqlite"));
  try {
    db.exec("CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY (scope, key))");
    const insert = db.prepare("INSERT INTO settings VALUES ('global', ?, ?)");
    for (const [key, value] of Object.entries(migrated)) insert.run(key, JSON.stringify(value));
    const key = (value: string) => value === home ? directory : projectPathKey(value);
    const mappings = { [`local:${directory}`]: { client: "canonical" } };
    db.prepare("UPDATE settings SET value = ? WHERE key = 'app-server-project-id-by-legacy-project-id-by-host'").run(JSON.stringify(mappings));
    assert.deepEqual(await readDesktopCatalog([root], directory, key), {
      clientProjectId: "client", projectId: "canonical", threadIds: ["recent"],
    });
    db.prepare("UPDATE settings SET value = '{}' WHERE key = 'local-projects'").run();
    await assert.rejects(readDesktopCatalog([root], directory, key), DesktopProjectMissingError);
  } finally {
    db.close();
  }
});

test("client assignment disambiguates an earlier server-only registration without creating or deleting projects", async () => {
  const projects = ["server-only", "canonical"].map(id => ({ id, name: "voice-memory", roots: [{ path: root }], createdAt: 1, updatedAt: 1, position: 0, metadata: {} }));
  const thread = { id: "original", cwd: root, projectId: "server-only" };
  const methods: string[] = [];
  const receipt = await registerProject({ home, command: "fixture", close: async () => {}, request: async (method, params: any) => {
    methods.push(method);
    if (method === "project/list") return { data: projects, nextCursor: null };
    if (method === "project/read") return { project: projects.find(p=>p.id===params.projectId) };
    if (method === "thread/read") return { thread: { ...thread } };
    if (method === "thread/metadata/update") { thread.projectId = params.projectId; return {}; }
    throw new Error("Unexpected mutation");
  } }, { roots: [root], expectedHome: home, threadIds: ["original"], desktopCatalog: inspectDesktopCatalog(state, [root], home, projectPathKey) });
  assert.equal(receipt.status, "persisted_registration");
  assert.equal(receipt.clientRegistration, "verified");
  assert.equal(receipt.projectId, "canonical");
  assert.equal(thread.projectId, "canonical");
  assert(!methods.includes("project/create"));
});
