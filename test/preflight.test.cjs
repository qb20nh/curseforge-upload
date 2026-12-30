const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { archive, fixture } = require("./helpers.cjs");
const { upload } = require("../upload");

const token = "secret-upload-key";
const key = "secret-core-key";
const project = { id: 123, gameId: 432, slug: "my-mod", authors: [{ id: 782 }] };
const parent = { id: 42, gameId: 432, modId: 123, isAvailable: true, fileStatus: 4 };
const page = (data, index = 0, totalCount = data.length) => ({
  data, pagination: { index, resultCount: data.length, totalCount },
});

async function setup(t, overrides = {}) {
  const f = await fixture(t, "main.jar", archive());
  const calls = [];
  const routes = {
    "/api/game/versions": [{ id: 3, slug: "server", gameVersionTypeID: 7 }],
    "/api/game/version-types": [{ id: 7, slug: "environment" }],
    "/v1/mods/123": { data: project },
    "/v1/games/432": { data: { id: 432, slug: "minecraft" } },
    "/v1/mods/123/files/42": { data: parent },
    "/v1/mods/search?gameId=432&slug=library&index=0&pageSize=50": page([{ id: 456, gameId: 432, slug: "library" }]),
    "/v1/mods/123/files?index=0&pageSize=50": page([]),
    ...overrides,
  };
  const run = async (values = {}) => {
    let report;
    await upload({
      token, game_endpoint: "minecraft", file_path: f.file, project_id: "123", dry_run: "true",
      project_checks: "true", curseforge_api_key: key, game_versions: "3", ...values,
    }, {
      fetch(url, init) {
        const route = url.pathname + url.search;
        calls.push(route);
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "manual");
        assert.equal(init.body, undefined);
        const core = route.startsWith("/v1/");
        assert.equal(url.origin, core ? "https://api.curseforge.com" : "https://minecraft.curseforge.com");
        assert.deepEqual(init.headers, core ? { "x-api-key": key } : { "X-Api-Token": token });
        assert.ok(Object.hasOwn(routes, route), route);
        return routes[route] instanceof Response ? routes[route] : Response.json(routes[route]);
      },
      onReport(value) { report = value; },
    });
    return report;
  };
  return { f, run, calls };
}

test("public checks isolate credentials, match slugs and check parent", async (t) => {
  const { run, calls } = await setup(t);
  const result = await run({ relations: "library:tool,library:optionalDependency",
    parent_file_id: "42", game_versions: "", expected_project_slug: "my-mod", expected_member_id: "782" });
  assert.deepEqual(result.project, { slug: "my-mod", member: 782, parent: 42, relations: 1, checked: 0 });
  assert.equal(result.archives, 1);
  assert.equal(calls.length, 6);
});

test("public checks require explicit configuration and never run during uploads", async (t) => {
  const { run, calls } = await setup(t);
  for (const values of [{ curseforge_api_key: "" }, { curseforge_api_key: token },
    { dry_run: "false" }, { project_checks: "false" }, { project_checks: "on" }])
    await assert.rejects(run(values), /key|project_checks|dry_run/);
  assert.deepEqual(calls, []);
});

test("public checks fail on wrong target, unavailable parents and missing relations", async (t) => {
  const { run } = await setup(t, {
    "/v1/mods/search?gameId=432&slug=library&index=0&pageSize=50": page([]),
  });
  await assert.rejects(run({ expected_member_id: "8" }), /authors list/);
  await assert.rejects(run({ expected_project_slug: "wrong" }), /identity/);
  await assert.rejects(run({ relations: "library:tool" }), /Relation library/);
  for (const change of [{ modId: 456 }, { fileStatus: 21 }, { isAvailable: false }, { parentProjectFileId: 7 }]) {
    const other = await setup(t, { "/v1/mods/123/files/42": { data: { ...parent, ...change } } });
    await assert.rejects(other.run({ parent_file_id: "42", game_versions: "" }), /Parent must/);
  }
});

test("failed REST reads redact credentials and never follow redirects", async (t) => {
  for (const status of [302, 401, 404, 429, 503]) {
    const { run, calls } = await setup(t, { "/v1/mods/123": new Response(key, {
      status, headers: { location: "https://example.org/" },
    }) });
    await assert.rejects(run(), (error) => !error.message.includes(key) && error.message.includes(String(status)));
    assert.equal(calls.at(-1), "/v1/mods/123");
  }
});

test("public history checks every page and fails closed on incomplete data", async (t) => {
  const route = "/v1/mods/123/files?index=0&pageSize=50";
  const old = { ...parent, hashes: [{ algo: 1, value: "0".repeat(40) }] };
  const same = { ...parent, id: 52, hashes: [{ algo: 1, value: createHash("sha1").update(archive()).digest("hex") }] };
  const { run } = await setup(t, {
    [route]: page([old], 0, 2), "/v1/mods/123/files?index=1&pageSize=50": page([same], 1, 2),
  });
  await assert.rejects(run(), /Duplicate content.*52/);
  await assert.rejects((await setup(t, { [route]: page([], 0, 5) })).run(), /pagination/);
  await assert.rejects((await setup(t, { [route]: page([parent]) })).run(), /missing SHA-1/);
});

test("local duplicate, path, extension and checksum checks precede network access", async (t) => {
  const { run, calls, f } = await setup(t);
  const child = path.join(f.dir, "copy.zip");
  await fs.copyFile(f.file, child);
  await assert.rejects(run({ additional_files: child }), /Duplicate upload content/);
  await assert.rejects(run({ minecraft_project_type: "modpack" }), /require a .zip/);
  const corrupt = archive();
  corrupt[corrupt.indexOf("test")] ^= 1;
  for (const bytes of [Buffer.from("bad"), archive("../escape"), corrupt]) {
    await fs.writeFile(f.file, bytes);
    await assert.rejects(run(), /Archive check failed/);
  }
  assert.deepEqual(calls, []);
});

test("modpack profile validates root manifest, project and loader", async (t) => {
  const { run, f, calls } = await setup(t);
  const pack = path.join(f.dir, "pack.zip");
  const values = { file_path: pack, minecraft_project_type: "modpack" };
  const manifest = { manifestType: "minecraftModpack", files: [], projectID: 123,
    minecraft: { version: "1.20", modLoaders: [{ id: "fabric-0.16.1" }] } };
  for (const bytes of [archive(), archive("manifest.json", "{"),
    archive("manifest.json", JSON.stringify({ ...manifest, projectID: 456 })),
    archive("manifest.json", JSON.stringify({ ...manifest, minecraft: {} }))]) {
    await fs.writeFile(pack, bytes);
    await assert.rejects(run(values), /manifest/i);
  }
  assert.deepEqual(calls, []);
  await fs.writeFile(pack, archive("manifest.json", JSON.stringify(manifest)));
  assert.equal((await run(values)).archives, 1);
});
