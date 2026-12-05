import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { databasePath, openDatabase } from "./db/client.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { SqliteOAuthClientsStore, SqliteOAuthStore } from "./oauth-store.js";

const oauthConfig = {
  ownerToken: "test-owner-token-that-is-long-enough",
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 2592000,
  scopes: ["devspace"],
  allowedResourceUrls: ["https://tunnel.example.com/v1/mcp/tunnel_123"],
  allowedRedirectHosts: ["chatgpt.com"],
};

const mcpUrl = new URL("https://agent.example.com/mcp");
const tunnelUrl = new URL(oauthConfig.allowedResourceUrls[0]!);
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";

test("the database opens in WAL mode with every migration applied and private permissions", async (t) => {
  await testDatabaseConfiguration(await stateDirFixture(t, "database-configuration"));
});

test("clients and tokens persist across restarts with only token hashes stored", async (t) => {
  testPersistenceAndTokenHashing(await stateDirFixture(t, "persistence"));
});

test("expired tokens are not returned after reopening the store", async (t) => {
  testExpiredTokenCleanup(await stateDirFixture(t, "expiration"));
});

test("refresh token rotation succeeds once and a losing rotation stores nothing", async (t) => {
  testTransactionalTokenRotation(await stateDirFixture(t, "rotation"));
});

test("provider tokens survive restarts, honor the resource policy, rotate, and revoke", async (t) => {
  await testProviderRestartRotationAndRevocation(await stateDirFixture(t, "provider"));
});

test("refresh tokens without a resource are rejected when no alias is configured", async (t) => {
  await testRefreshResourcePolicy(await stateDirFixture(t, "refresh-policy"));
});

async function stateDirFixture(t: TestContext, name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "devspace-oauth-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  return join(root, name);
}

test("tunnel resource aliases remain bound across token operations", async (t) => {
  await testResourceAliases(await stateDirFixture(t, "resource-aliases"));
});

async function testDatabaseConfiguration(stateDir: string): Promise<void> {
  const database = openDatabase(stateDir);

  try {
    assert.equal(database.sqlite.prepare("pragma journal_mode").get()?.journal_mode, "wal");
    assert.equal(database.sqlite.prepare("pragma synchronous").get()?.synchronous, 1);
    assert.equal(database.sqlite.prepare("pragma busy_timeout").get()?.timeout, 5000);
    assert.equal(database.sqlite.prepare("pragma foreign_keys").get()?.foreign_keys, 1);

    const migrations = database.sqlite
      .prepare("select version, name from devspace_schema_migrations order by version")
      .all();
    assert.deepEqual(migrations.map((row) => ({ ...row })), [
      { version: 1, name: "workspace-state" },
      { version: 2, name: "oauth-state" },
      { version: 3, name: "local-agent-sessions" },
      { version: 4, name: "workspace-conversation-bindings" },
      { version: 5, name: "local-agent-structured-errors" },
      { version: 6, name: "local-agent-effort-rename" },
      { version: 7, name: "execution-coordination" },
      { version: 8, name: "idempotent-agent-task-identity" },
      { version: 9, name: "provider-usage-snapshots" },
      { version: 10, name: "bounded-read-admission-and-context-affinity" },
      { version: 11, name: "project-console-work-ledger" },
      { version: 12, name: "bounded-agent-progress" },
      { version: 13, name: "workspace-recovery-state" },
      { version: 14, name: "successful-execution-responses" },
      { version: 15, name: "agent-history-handoff-lineage" },
      { version: 16, name: "local-agent-turns" },
      { version: 17, name: "managed-agent-turn-control" },
      { version: 18, name: "local-agent-provider-instances" },
      { version: 19, name: "local-agent-generic-acp-driver" },
      { version: 20, name: "local-agent-turn-events" },
      { version: 21, name: "local-agent-authority" },
      { version: 22, name: "dynamic-workflows" },
      { version: 23, name: "local-agent-worktrees" },
      { version: 24, name: "workspace-activity" },
    ]);
  } finally {
    database.close();
  }

  if (process.platform !== "win32") {
    assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await stat(databasePath(stateDir))).mode & 0o777, 0o600);
  }
}

function testPersistenceAndTokenHashing(stateDir: string): void {
  const accessToken = "access-token-example";
  const refreshToken = "refresh-token-example";
  const firstStore = new SqliteOAuthStore(stateDir);
  const firstClients = new SqliteOAuthClientsStore(firstStore, oauthConfig.allowedRedirectHosts);

  const client = firstClients.registerClient({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });

  firstStore.saveTokenPair({
    accessTokenHash: hashToken(accessToken),
    accessToken: {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      resource: mcpUrl.href,
    },
    refreshTokenHash: hashToken(refreshToken),
    refreshToken: {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 2592000,
      resource: mcpUrl.href,
    },
  });
  firstStore.close();

  const database = openDatabase(stateDir);

  try {
    const accessHashes = database.sqlite
      .prepare("select token_hash from oauth_access_tokens")
      .all()
      .map((row) => row.token_hash);

    const refreshHashes = database.sqlite
      .prepare("select token_hash from oauth_refresh_tokens")
      .all()
      .map((row) => row.token_hash);

    assert.deepEqual(accessHashes, [hashToken(accessToken)]);
    assert.deepEqual(refreshHashes, [hashToken(refreshToken)]);
    assert.equal(accessHashes.includes(accessToken), false);
    assert.equal(refreshHashes.includes(refreshToken), false);
  } finally {
    database.close();
  }

  const restoredStore = new SqliteOAuthStore(stateDir);

  try {
    const restoredClient = restoredStore.getClient(client.client_id);
    assert.equal(restoredClient?.client_id, client.client_id);
    assert.equal(restoredStore.getAccessToken(hashToken(accessToken))?.resource, mcpUrl.href);
    assert.equal(restoredStore.getRefreshToken(hashToken(refreshToken))?.clientId, client.client_id);
  } finally {
    restoredStore.close();
  }
}

function testExpiredTokenCleanup(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);

  const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
    redirect_uris: [redirectUri],
  });

  const expiredAt = Math.floor(Date.now() / 1000) - 1;
  store.saveTokenPair({
    accessTokenHash: "expired-access-hash",
    accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt: expiredAt },
    refreshTokenHash: "expired-refresh-hash",
    refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt: expiredAt },
  });
  store.close();

  const reopened = new SqliteOAuthStore(stateDir);

  try {
    assert.equal(reopened.getAccessToken("expired-access-hash"), undefined);
    assert.equal(reopened.getRefreshToken("expired-refresh-hash"), undefined);
  } finally {
    reopened.close();
  }
}

function testTransactionalTokenRotation(stateDir: string): void {
  const store = new SqliteOAuthStore(stateDir);

  try {
    const client = new SqliteOAuthClientsStore(store, oauthConfig.allowedRedirectHosts).registerClient({
      redirect_uris: [redirectUri],
    });

    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    store.saveRefreshToken("old-refresh-hash", {
      clientId: client.client_id,
      scopes: ["devspace"],
      expiresAt,
    });

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "new-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
          refreshTokenHash: "new-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
        },
        "old-refresh-hash",
      ),
      true,
    );
    assert.equal(store.getRefreshToken("old-refresh-hash"), undefined);
    assert.ok(store.getAccessToken("new-access-hash"));
    assert.ok(store.getRefreshToken("new-refresh-hash"));

    assert.equal(
      store.saveTokenPair(
        {
          accessTokenHash: "losing-access-hash",
          accessToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
          refreshTokenHash: "losing-refresh-hash",
          refreshToken: { clientId: client.client_id, scopes: ["devspace"], expiresAt },
        },
        "old-refresh-hash",
      ),
      false,
    );
    assert.equal(store.getAccessToken("losing-access-hash"), undefined);
    assert.equal(store.getRefreshToken("losing-refresh-hash"), undefined);
  } finally {
    store.close();
  }
}

async function testProviderRestartRotationAndRevocation(stateDir: string): Promise<void> {
  const firstProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);
  assert.equal(firstProvider.isResourceAllowed(mcpUrl), true);
  assert.equal(firstProvider.isResourceAllowed(new URL(`${mcpUrl.href}/session`)), true);
  assert.equal(firstProvider.isResourceAllowed(tunnelUrl), true);
  assert.equal(firstProvider.isResourceAllowed(new URL(`${tunnelUrl.href}/session`)), false);
  assert.equal(firstProvider.isResourceAllowed(new URL(`${tunnelUrl.href}?other=1`)), false);

  const client = await firstProvider.clientsStore.registerClient?.({
    redirect_uris: [redirectUri],
    client_name: "ChatGPT",
  });

  assert.ok(client);

  const code = "code-test-123";
  firstProvider["codes"].set(code, {
    clientId: client.client_id,
    params: {
      redirectUri,
      codeChallenge: "challenge",
      scopes: ["devspace"],
      resource: tunnelUrl,
    },
    expiresAtMs: Date.now() + 60_000,
  });
  await assert.rejects(
    firstProvider.exchangeAuthorizationCode(client, code, undefined, redirectUri, mcpUrl),
    InvalidGrantError,
  );

  const issued = await firstProvider.exchangeAuthorizationCode(
    client,
    code,
    undefined,
    redirectUri,
    tunnelUrl,
  );

  assert.ok(issued.refresh_token);
  firstProvider.close();

  const removedAliasProvider = new SingleUserOAuthProvider(
    { ...oauthConfig, allowedResourceUrls: [] }, mcpUrl, stateDir,
  );

  try {
    for (const resource of [undefined, tunnelUrl, mcpUrl]) {
      await assert.rejects(
        removedAliasProvider.exchangeRefreshToken(client, issued.refresh_token, undefined, resource),
        InvalidGrantError,
      );
    }
  } finally {
    removedAliasProvider.close();
  }

  const secondProvider = new SingleUserOAuthProvider(oauthConfig, mcpUrl, stateDir);

  try {
    const verified = await secondProvider.verifyAccessToken(issued.access_token);
    assert.equal(verified.clientId, client.client_id);
    assert.equal(verified.resource?.href, tunnelUrl.href);

    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, issued.refresh_token, ["devspace"], mcpUrl),
      InvalidGrantError,
    );

    const refreshed = await secondProvider.exchangeRefreshToken(
      client,
      issued.refresh_token,
      ["devspace"],
      tunnelUrl,
    );

    assert.ok(refreshed.refresh_token);
    assert.notEqual(refreshed.access_token, issued.access_token);

    const inherited = await secondProvider.exchangeRefreshToken(client, refreshed.refresh_token);
    assert.ok(inherited.refresh_token);
    assert.equal((await secondProvider.verifyAccessToken(inherited.access_token)).resource?.href, tunnelUrl.href);

    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, issued.refresh_token, ["devspace"], tunnelUrl),
      InvalidGrantError,
    );

    await secondProvider.revokeToken(client, { token: inherited.access_token });
    await assert.rejects(secondProvider.verifyAccessToken(inherited.access_token), InvalidTokenError);

    await secondProvider.revokeToken(client, { token: inherited.refresh_token });
    await assert.rejects(
      secondProvider.exchangeRefreshToken(client, inherited.refresh_token, ["devspace"], tunnelUrl),
      InvalidGrantError,
    );
  } finally {
    secondProvider.close();
  }
}

async function testRefreshResourcePolicy(stateDir: string): Promise<void> {
  const store = new SqliteOAuthStore(stateDir);
  const client = store.registerClient({ redirect_uris: [redirectUri] }, oauthConfig.allowedRedirectHosts);

  for (const [token, resource] of [["canonical", mcpUrl.href], ["missing", undefined]] as const) {
    store.saveRefreshToken(hashToken(token), {
      clientId: client.client_id, scopes: ["devspace"],
      expiresAt: Math.floor(Date.now() / 1000) + 3600, resource,
    });
  }

  store.close();
  const provider = new SingleUserOAuthProvider({ ...oauthConfig, allowedResourceUrls: [] }, mcpUrl, stateDir);

  try {
    await assert.rejects(provider.exchangeRefreshToken(client, "missing"), InvalidGrantError);
    const tokens = await provider.exchangeRefreshToken(client, "canonical");
    assert.equal((await provider.verifyAccessToken(tokens.access_token)).resource?.href, mcpUrl.href);
  } finally {
    provider.close();
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

async function testResourceAliases(stateDir: string): Promise<void> {
  const alias = new URL("https://tunnel.example.com/v1/mcp/tunnel-owned");
  const provider = new SingleUserOAuthProvider({ ...oauthConfig, resourceAliases: [alias.href] }, mcpUrl, stateDir);
  try {
    const client = await provider.clientsStore.registerClient?.({redirect_uris: [redirectUri]});
    assert.ok(client);
    let location = "";
    const response = {
      req: {method: "POST", body: {owner_token: oauthConfig.ownerToken}},
      redirect: (_status: number, url: string) => { location = url; },
    } as unknown as Parameters<SingleUserOAuthProvider["authorize"]>[2];
    const params = {redirectUri, codeChallenge: "challenge", scopes: ["devspace"], resource: alias};
    for (const resource of [undefined, new URL(alias.href + "/child"), new URL("https://tunnel.example.com/v1/mcp/tunnel-other")]) {
      await assert.rejects(provider.authorize(client, {...params, resource}, response), /Invalid or missing OAuth resource/);
    }
    await provider.authorize(client, params, response);
    const code = new URL(location).searchParams.get("code");
    assert.ok(code);
    await assert.rejects(provider.exchangeAuthorizationCode(client, code, undefined, redirectUri, new URL(alias.href + "/child")), /Invalid resource/);
    const tokens = await provider.exchangeAuthorizationCode(client, code, undefined, redirectUri, alias);
    assert.equal((await provider.verifyAccessToken(tokens.access_token)).resource?.href, alias.href);
    assert.ok(tokens.refresh_token);
    await assert.rejects(provider.exchangeRefreshToken(client, tokens.refresh_token, undefined, new URL(alias.href + "/child")), /Invalid resource/);
    const refreshed = await provider.exchangeRefreshToken(client, tokens.refresh_token, undefined, alias);
    assert.equal((await provider.verifyAccessToken(refreshed.access_token)).resource?.href, alias.href);
  } finally { provider.close(); }
}
