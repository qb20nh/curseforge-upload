const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { upload } = require("../upload");
const { archive, fixture, server } = require("./helpers.cjs");

const token = "dry-run-test-secret";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const versions = [
  { id: 1, name: "Fabric", gameVersionTypeID: 8 },
  { id: 2, name: "Client", slug: "client", gameVersionTypeID: 9 },
  { id: 3, name: "Server", slug: "server", gameVersionTypeID: 9 },
  { id: 4, name: "Server", slug: "server", gameVersionTypeID: 10 },
];
const types = [{ id: 9, name: "Environment", slug: "environment" }];

async function setup(t, options = {}) {
  const f = await fixture(t, "primary mod.jar", archive());
  const s = await server(t, { versions, types, ...options });
  const inputs = {
    dry_run: "true", token, project_id: "123", game_endpoint: "minecraft",
    file_path: f.file, game_versions: "Fabric,environment:server",
  };
  const paths = [];
  let report;
  const run = async (values = {}, overrides = {}) => {
    const before = await fs.readdir(f.dir);
    const result = await upload({ ...inputs, ...values }, {
      receiptDirectory: f.dir,
      onReceipt: () => assert.fail("Unexpected receipt output"),
      wait: () => assert.fail("Unexpected retry"),
      onReport: (value) => { report = value; },
      fetch: (url, init) => {
        paths.push(url.pathname);
        assert.equal(init.method, "GET");
        assert.equal(init.body, undefined);
        assert.equal(init.headers["X-Api-Token"], token);
        return s.fetch(url, init);
      },
      ...overrides,
    }).finally(async () => {
      assert.deepEqual(await fs.readdir(f.dir), before);
      assert.equal(s.uploads.length, 0);
      for (const req of s.requests) assert.equal(req.body.length, 0);
      assert.ok(paths.every((p) => ["/api/game/versions", "/api/game/version-types"].includes(p)));
    });
    assert.equal(result, undefined);
    return report;
  };
  return { f, run, paths };
}

test("dry run resolves numeric and named selections once and hashes every file", async (t) => {
  const { f, run, paths } = await setup(t);
  const child = path.join(f.dir, "child.jar");
  await fs.writeFile(child, archive("child.txt"));
  const report = await run({ additional_files: child, game_versions: "1,2,environment:client" });
  assert.deepEqual(paths, ["/api/game/versions", "/api/game/version-types"]);
  assert.deepEqual(report.versions, [1, 2]);
  assert.deepEqual(report.files.map((file) => file.sha256), [digest(f.bytes), digest(archive("child.txt"))]);
  assert.equal(report.files[0].hold, true);
  assert.equal(report.files[1].parent, "new main");
});

test("dry run contacts catalog for inherited versions and previews manual hold", async (t) => {
  const { run, paths } = await setup(t);
  const report = await run({ game_versions: "", parent_file_id: "888", manual_release: "true" });
  assert.deepEqual(paths, ["/api/game/versions"]);
  assert.equal(report.files[0].parent, 888);
  assert.equal(report.files[0].hold, true);
});

test("local errors stop dry runs before requests", async (t) => {
  const { run, paths, f } = await setup(t);
  const empty = path.join(f.dir, "empty");
  await fs.writeFile(empty, "");
  for (const [values, pattern] of [
    [{ dry_run: "yes" }, /dry_run/], [{ token: "" }, /token/],
    [{ additional_files: f.file }, /Duplicate/], [{ file_path: empty }, /Empty/],
    [{ changelog_file: f.dir }, /changelog_file/], [{ relations: "bad" }, /relation/],
    [{ manual_release: "sometimes" }, /manual_release/],
  ]) await assert.rejects(run(values), pattern);
  assert.deepEqual(paths, []);
});

for (const [selection, pattern] of [
  ["999,2", /not found/], ["Server", /ambiguous/], ["Fabric", /environment:client/],
  ["4", /environment:client/], ["", /environment:client/], ["9:4", /not found/],
]) test("dry run rejects selection " + JSON.stringify(selection), async (t) => {
  const { run } = await setup(t);
  await assert.rejects(run({ game_versions: selection }), pattern);
});

for (const [status, body, pattern] of [
  [401, "unauthorized", /401/], [503, "unavailable", /503/],
  [302, "", /302/], [200, "broken", /invalid or incomplete/],
  [200, "{}", /array/], [200, "[null]", /Invalid game version/],
]) test("dry run fails closed on catalog response " + status + " " + body, async (t) => {
  const { run, paths } = await setup(t, { respond(_req, res) {
    res.writeHead(status, { location: "/unexpected" });
    res.end(body);
  } });
  await assert.rejects(run(), pattern);
  assert.deepEqual(paths, ["/api/game/versions"]);
});

test("dry run fails on catalog timeout without retry", async (t) => {
  const { run, paths } = await setup(t, { respond() {} });
  await assert.rejects(run({}, { catalogTimeoutMs: 50 }), /deadline/i);
  assert.equal(paths.length, 1);
});

test("dry run checks saved selections, hashes and states without modifying receipts", async (t) => {
  const { f, run } = await setup(t);
  const receipt = path.join(f.dir, "receipt.json");
  const metadata = { changelog: "", changelogType: "markdown", releaseType: "release", gameVersions: [1, 3] };
  const main = { path: f.file, sha256: digest(f.bytes), metadata, state: "pending", attempts: 0, id: null };
  for (const [changes, pattern] of [
    [{}, null], [{ state: "accepted", id: 12 }, null],
    [{ state: "uploading" }, /uncertain/], [{ state: "uncertain" }, /uncertain/],
    [{ sha256: "0".repeat(64) }, /SHA-256/],
    [{ metadata: { ...metadata, gameVersions: [1, 42] } }, /metadata/],
  ]) {
    const json = JSON.stringify({
      version: 1, endpoint: "https://minecraft.curseforge.com", projectID: 123,
      selectedParentID: null, parentID: null, versionSelection: ["Fabric", "environment:server"],
      files: [{ ...main, ...changes }],
    });
    await fs.writeFile(receipt, json);
    const before = await fs.stat(receipt);
    if (pattern) await assert.rejects(run({ receipt }), pattern);
    else assert.equal((await run({ receipt })).files[0].state, changes.state || "pending");
    assert.equal(await fs.readFile(receipt, "utf8"), json);
    assert.equal((await fs.stat(receipt)).mtimeMs, before.mtimeMs);
  }
});

test("a numeric namespace must exist in the live type catalog", async (t) => {
  const { run, paths } = await setup(t);
  await assert.rejects(run({ game_versions: "8:1,9:2" }), /Version type "8" not found/);
  assert.deepEqual(paths, ["/api/game/versions", "/api/game/version-types"]);
});

test("malformed live type data fails even with a recognizable environment", async (t) => {
  const { run } = await setup(t, { types: [...types, null] });
  await assert.rejects(run({ game_versions: "9:3" }), /Invalid game version type/);
});

test("non-Minecraft numeric namespaces fetch both catalogs once", async (t) => {
  const { run } = await setup(t);
  const calls = [];
  const report = await run({ game_endpoint: "bukkit", game_versions: "9:2,9:3" }, {
    fetch: (url, init) => {
      calls.push(url.href);
      assert.equal(init.method, "GET");
      assert.equal(init.body, undefined);
      assert.equal(init.headers["X-Api-Token"], token);
      return Response.json(url.pathname.endsWith("versions") ? versions : types);
    },
  });
  assert.deepEqual(report.versions, [2, 3]);
  assert.deepEqual(calls, [
    "https://bukkit.curseforge.com/api/game/versions",
    "https://bukkit.curseforge.com/api/game/version-types",
  ]);
});

test("dry-run transport blocks writes, bodies and any destination outside the catalog allowlist", () => {
  const { catalogOnly } = require("../transport");
  const base = new URL("https://minecraft.curseforge.com");
  const calls = [];
  const guarded = catalogOnly((url, init) => calls.push([url.href, init]), base);
  const versionsPath = "/api/game/versions";
  for (const [target, init] of [
    [versionsPath, { method: "POST" }],
    [versionsPath, { body: new FormData() }],
    ["/api/projects/123/upload-file", {}],
    ["/api/projects/123/update-file", {}],
    [versionsPath + "?token=forbidden", {}],
    ["https://bukkit.curseforge.com/api/game/versions", {}],
    ["http://minecraft.curseforge.com/api/game/versions", {}],
  ]) assert.throws(() => guarded(new URL(target, base), init), /blocked/);
  assert.deepEqual(calls, []);
  guarded(new URL(versionsPath, base), { redirect: "follow" });
  assert.deepEqual(calls, [[base.origin + versionsPath, { redirect: "manual", method: "GET" }]]);
});
