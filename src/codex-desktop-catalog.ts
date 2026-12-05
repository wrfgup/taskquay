import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as z from "zod/v4";

// Desktop owns the catalog. Older releases stored it in a JSON file.
const savedProject = z.object({ id: z.string(), name: z.string(), rootPaths: z.array(z.string()).min(1),
  createdAt: z.number(), updatedAt: z.number() }).passthrough();
const catalog = z.object({
  "local-projects": z.record(z.string(), savedProject),
  "app-server-project-id-by-legacy-project-id-by-host": z.record(z.string(), z.record(z.string(), z.string())).optional(),
  "thread-project-assignments": z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export class DesktopProjectMissingError extends Error {
  constructor() { super("Desktop client has not saved this project. App-server registration alone is insufficient; complete the Desktop client registration before starting a model."); }
}
export class DesktopMappingPendingError extends Error {
  constructor() { super("Desktop project mapping is missing or ambiguous; client migration must complete first."); }
}

export function inspectDesktopCatalog(value: unknown, roots: string[], home: string, key: (path: string) => string) {
  const state = catalog.parse(value);
  const matches = Object.values(state["local-projects"]).filter(p => roots.every(root => p.rootPaths.some(saved => key(root) === key(saved))));
  if (matches.length > 1) throw new Error("Ambiguous Desktop saved project roots.");
  if (matches.length === 0) throw new DesktopProjectMissingError();
  const project = matches[0]!;
  if (state["local-projects"][project.id]?.id !== project.id) throw new Error("Desktop project key mismatch.");
  const hosts = Object.entries(state["app-server-project-id-by-legacy-project-id-by-host"] ?? {})
    .filter(([host]) => host.startsWith("local:") && key(host.slice(6)) === key(home));
  if (hosts.length > 1) throw new Error("Ambiguous Desktop provider-home mapping.");
  if (hosts.length !== 1 || !hosts[0]![1][project.id]) throw new DesktopMappingPendingError();
  const threadIds = Object.entries(state["thread-project-assignments"] ?? {}).flatMap(([id, raw]) => {
    const assignment = z.object({ projectKind: z.literal("local"), projectId: z.string() }).passthrough().safeParse(raw);
    return assignment.success && assignment.data.projectId === project.id ? [id] : [];
  });
  return { clientProjectId: project.id, projectId: hosts[0]![1][project.id]!, threadIds };
}

export async function readDesktopCatalog(roots: string[], home: string, key: (path: string) => string) {
  const databasePath = join(home, ".codex-global-state.sqlite");
  const database = await stat(databasePath, { throwIfNoEntry: false });
  if (database) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const rows = z.array(z.object({ key: z.string(), value: z.string() })).parse(db.prepare(
        `SELECT key, value FROM settings WHERE scope = 'global' AND key IN (
          'local-projects', 'app-server-project-id-by-legacy-project-id-by-host', 'thread-project-assignments'
        )`,
      ).all());
      return inspectDesktopCatalog(Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)])), roots, home, key);
    } finally {
      db.close();
    }
  }
  return inspectDesktopCatalog(JSON.parse(await readFile(join(home, ".codex-global-state.json"), "utf8")), roots, home, key);
}
