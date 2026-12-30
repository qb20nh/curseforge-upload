const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const { archive, fixture, multipart, server } = require("./helpers.cjs");

function outputs(text) {
  const values = {};
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const match = /^([^<]+)<<(.+)$/.exec(lines[index]);
    if (!match) continue;
    const value = [];
    while (++index < lines.length && lines[index] !== match[2])
      value.push(lines[index]);
    assert.ok(index < lines.length, "GitHub output delimiter must be complete");
    values[match[1]] = value.join("\n");
  }
  return values;
}

function assertSummary(summary, rows, publication) {
  assert.match(summary, /CurseForge upload/);
  assert.match(summary, new RegExp(`Publication status: ${publication}\\.`));
  assert.match(summary, /Approval and public visibility are unverified/);
  assert.doesNotMatch(summary, /Publication status: (?:public|pending_approval)\.|<td>(?:public|pending_approval)<\/td>/);
  const actual = [...summary.matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
    .map((match) => [...match[1].matchAll(/<td>([\s\S]*?)<\/td>/g)].map((cell) => cell[1]))
    .filter((cells) => cells.length);
  assert.deepEqual(actual, rows);
}

function assertReceiptSchema(receipt) {
  assert.equal(receipt.version, 1);
  assert.deepEqual(Object.keys(receipt).sort(), [
    "endpoint", "files", "parentID", "projectID", "selectedParentID", "version", "versionSelection",
  ]);
  for (const file of receipt.files)
    assert.deepEqual(Object.keys(file).sort(), [
      "attempts", "id", "metadata", "path", "sha256", "state",
    ]);
}

async function run(t, values, base, outputEOL = "") {
  const f = await fixture(t, "github-output");
  await fs.writeFile(f.file, "");
  const summaryPath = path.join(f.dir, "github-step-summary");
  await fs.writeFile(summaryPath, "");
  const bundle = path.join(f.dir, "dist");
  await fs.cp(path.join(__dirname, "../dist"), bundle, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (
      key.startsWith("INPUT_") ||
      /^(https?_proxy|no_proxy|all_proxy)$/i.test(key)
    )
      delete env[key];
  Object.assign(env, {
    GITHUB_OUTPUT: f.file,
    GITHUB_WORKSPACE: path.dirname(values.file_path || f.file),
    GITHUB_STEP_SUMMARY: summaryPath,
    GITHUB_ACTIONS: "true",
    TEST_HTTP_BASE: base,
    TEST_OUTPUT_EOL: outputEOL,
  });
  for (const [key, value] of Object.entries(values))
    env["INPUT_" + key.toUpperCase()] = value;
  const child = spawn(
    process.execPath,
    [
      "--throw-deprecation",
      "--require",
      path.join(__dirname, "redirect-fetch.cjs"),
      path.join(bundle, "index.js"),
    ],
    { env, cwd: f.dir },
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (data) => (stdout += data));
  child.stderr.on("data", (data) => (stderr += data));
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  const output = await fs.readFile(f.file, "utf8");
  const parsed = outputs(output);
  if (parsed.receipt && !values.receipt)
    t.after(() => fs.rm(path.dirname(parsed.receipt), { recursive: true, force: true }));
  return {
    code, stdout, stderr, output, outputs: parsed,
    summary: await fs.readFile(summaryPath, "utf8"),
  };
}

for (const outputEOL of ["", "\r\n"])
  test(`bundled action child process: native upload and GitHub output file (${outputEOL ? "CRLF" : "native"})`, async (t) => {
    const f = await fixture(t);
    const s = await server(t);
    const result = await run(
      t,
      {
        token: "bundled-secret",
        project_id: "123",
        game_endpoint: "minecraft",
        file_path: f.file,
        game_versions: "42",
      },
      s.base,
      outputEOL,
    );
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /::add-mask::bundled-secret/);
    const outputLines = result.output.split(/\r?\n/);
    assert.match(outputLines[0], /^id<<\S+$/);
    assert.deepEqual(outputLines.slice(1, 3), [
      "987",
      outputLines[0].slice("id<<".length),
    ]);
    assert.match(outputLines[3], /^publication_status<<\S+$/);
    assert.deepEqual(outputLines.slice(4), [
      "unknown",
      outputLines[3].slice("publication_status<<".length),
      "",
    ]);
    assert.deepEqual(result.outputs, { id: "987", publication_status: "unknown" });
    assert.equal(s.uploads.length, 1);
    const data = multipart(
      { headers: s.uploads[0].headers },
      s.uploads[0].body,
    );
    assert.deepEqual(data.file, f.bytes);
    assert.equal(data.filename, "primary mod.jar");
    assert.equal(s.uploads[0].headers["x-api-token"], "bundled-secret");
    assertSummary(result.summary, [[
      "primary mod.jar", "987", "accepted", "unknown", "unknown",
    ]], "unknown");
  });

for (const manualRelease of [undefined, "auto", "true", "false"])
  test(`bundled single-file manual_release ${manualRelease ?? "omitted"}`, async (t) => {
    const f = await fixture(t);
    const s = await server(t);
    const result = await run(t, {
      token: "bundled-secret",
      project_id: "123",
      game_endpoint: "minecraft",
      file_path: f.file,
      ...(manualRelease === undefined ? {} : { manual_release: manualRelease }),
    }, s.base);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.deepEqual(result.outputs, {
      id: "987", publication_status: manualRelease === "true" ? "held" : "unknown",
    });
    assert.deepEqual(Object.keys(result.outputs), ["id", "publication_status"]);
    const data = multipart({ headers: s.uploads[0].headers }, s.uploads[0].body);
    if (manualRelease === "true" || manualRelease === "false") {
      assert.equal(data.metadata.isMarkedForManualRelease, manualRelease === "true");
      assert.equal(typeof data.metadata.isMarkedForManualRelease, "boolean");
    } else {
      assert.equal(Object.hasOwn(data.metadata, "isMarkedForManualRelease"), false);
    }
    assertSummary(result.summary, [[
      "primary mod.jar", "987", "accepted", "unknown",
      manualRelease === "true" ? "held (requested)" : "unknown",
    ]], result.outputs.publication_status);
  });

for (const unsafe of ["manual false", "duplicate", "missing attachment", "invalid manual value"])
  test(`bundled validation stops before requests: ${unsafe}`, async (t) => {
    const main = await fixture(t);
    const attachment = await fixture(t, "sources.jar");
    const s = await server(t);
    const result = await run(t, {
      token: "bundled-secret",
      project_id: "123",
      game_endpoint: "minecraft",
      file_path: main.file,
      additional_files: unsafe === "duplicate"
        ? main.file
        : unsafe === "missing attachment"
          ? path.join(attachment.dir, "absent.jar")
          : attachment.file,
      ...(unsafe === "manual false" ? { manual_release: "false" } : {}),
      ...(unsafe === "invalid manual value" ? { manual_release: "yes" } : {}),
    }, s.base);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(s.requests.length, 0);
    assert.deepEqual(result.outputs, { publication_status: "unknown" });
    assert.equal((result.stdout.match(/::error::/g) || []).length, 1);
    assertSummary(result.summary, [
      ["primary mod.jar", "unknown", "not attempted", "unknown", "unknown"],
      [unsafe === "duplicate" ? "primary mod.jar" : unsafe === "missing attachment" ? "absent.jar" : "sources.jar",
        "unknown", "not attempted", "unknown", "unknown"],
    ], "unknown");
  });

for (const manualRelease of ["auto", "true"])
  test(`bundled multi-file ${manualRelease} holds the main and reports complete upload`, async (t) => {
    const files = [
      await fixture(t, "main with spaces.jar", Buffer.from("main bytes")),
      await fixture(t, "sources with spaces.jar", Buffer.from("sources bytes")),
      await fixture(t, "evidence.zip", Buffer.from("evidence bytes")),
    ];
    const s = await server(t, {
      respond: (_req, res, _record, count) => {
        res.writeHead(201);
        res.end(JSON.stringify({ id: 100 + count }));
      },
    });
    const result = await run(t, {
      token: "bundled-secret",
      project_id: "123",
      game_endpoint: "minecraft",
      file_path: files[0].file,
      additional_files: files.slice(1).map((file) => file.file).join("\n"),
      game_versions: "42",
      display_name: "Main display name",
      changelog: "shared changelog",
      manual_release: manualRelease,
    }, s.base);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    assert.equal(result.outputs.id, "101");
    assert.ok(path.isAbsolute(result.outputs.receipt));
    assert.deepEqual(result.outputs, {
      receipt: result.outputs.receipt, id: "101", publication_status: "held",
    });
    assert.deepEqual(Object.keys(result.outputs), ["receipt", "id", "publication_status"]);
    assert.equal(s.uploads.length, 3);
    for (const [index, request] of s.uploads.entries()) {
      const data = multipart({ headers: request.headers }, request.body);
      assert.deepEqual(data.file, files[index].bytes);
      assert.equal(data.filename, path.basename(files[index].file));
      assert.equal(data.metadata.changelog, "shared changelog");
      if (index === 0) {
        assert.equal(data.metadata.displayName, "Main display name");
        assert.equal(data.metadata.isMarkedForManualRelease, true);
        assert.deepEqual(data.metadata.gameVersions, [42]);
        assert.equal(Object.hasOwn(data.metadata, "parentFileID"), false);
      } else {
        assert.equal(data.metadata.displayName, path.basename(files[index].file));
        assert.equal(data.metadata.parentFileID, 101);
        assert.equal(Object.hasOwn(data.metadata, "gameVersions"), false);
      }
    }
    const receiptText = await fs.readFile(result.outputs.receipt, "utf8");
    const receipt = JSON.parse(receiptText);
    assertReceiptSchema(receipt);
    assert.equal(receipt.parentID, 101);
    assert.deepEqual(receipt.files.map((file) => file.id), [101, 102, 103]);
    assert.deepEqual(receipt.files.map((file) => file.state), ["accepted", "accepted", "accepted"]);
    assert.equal(receiptText.includes("bundled-secret"), false);
    assert.match(result.stdout, /Complete upload.*parent ID: 101/);
    assert.match(result.stdout, /held for manual release/);
    assertSummary(result.summary, files.map((file, index) => [
      path.basename(file.file), String(101 + index), "accepted", "unknown",
      index === 0 || manualRelease === "true" ? "held (requested)" : "unknown",
    ]), "held");
    assert.match(result.summary, /Next action: Check every selected file&#39;s approval/);
  });

for (const manualRelease of ["auto", "true"])
  test(`bundled existing-parent attachments report ${manualRelease === "true" ? "held" : "unknown"} publication`, async (t) => {
    const files = [await fixture(t, "sources.jar"), await fixture(t, "evidence.zip")];
    const s = await server(t, {
      respond: (_req, res, _record, count) => {
        res.writeHead(201);
        res.end(JSON.stringify({ id: 100 + count }));
      },
    });
    const result = await run(t, {
      token: "bundled-secret",
      project_id: "123",
      game_endpoint: "minecraft",
      file_path: files[0].file,
      additional_files: files[1].file,
      parent_file_id: "500",
      manual_release: manualRelease,
    }, s.base);
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const publication = manualRelease === "true" ? "held" : "unknown";
    assert.deepEqual(result.outputs, {
      receipt: result.outputs.receipt, id: "101", publication_status: publication,
    });
    assert.deepEqual(Object.keys(result.outputs), ["receipt", "id", "publication_status"]);
    assert.equal(s.uploads.length, 2);
    assertSummary(result.summary, files.map((file, index) => [
      path.basename(file.file), String(101 + index), "accepted", "unknown",
      manualRelease === "true" ? "held (requested)" : "unknown",
    ]), publication);
    assert.match(result.summary, /Existing parent ID: 500\. Its visibility is unverified/);
    assert.match(result.summary, /adding attachments cannot guarantee that the parent stays private/);
  });

test("bundled partial failure exposes receipt without id and resume uploads only the missing attachment", async (t) => {
  const files = [
    await fixture(t, "main.jar", Buffer.from("main bytes")),
    await fixture(t, "sources.jar", Buffer.from("sources bytes")),
    await fixture(t, "evidence with spaces.zip", Buffer.from("evidence bytes")),
  ];
  const s = await server(t, {
    respond: (_req, res, _record, count) => {
      res.writeHead(count === 3 ? 403 : 201);
      res.end(count === 3 ? "Rejected bundled-secret" : JSON.stringify({ id: 100 + count }));
    },
  });
  const values = {
    token: "bundled-secret",
    project_id: "123",
    game_endpoint: "minecraft",
    file_path: files[0].file,
    additional_files: files.slice(1).map((file) => file.file).join("\n"),
    game_versions: "42",
  };
  const partial = await run(t, values, s.base);
  assert.equal(partial.code, 1, partial.stderr);
  assert.deepEqual(partial.outputs, {
    receipt: partial.outputs.receipt, publication_status: "unknown",
  });
  assert.deepEqual(Object.keys(partial.outputs), ["receipt", "publication_status"]);
  assert.equal(s.uploads.length, 3);
  const saved = JSON.parse(await fs.readFile(partial.outputs.receipt, "utf8"));
  assert.equal(saved.parentID, 101);
  assert.deepEqual(saved.files.map((file) => file.state), ["accepted", "accepted", "pending"]);
  assert.deepEqual(saved.files.map((file) => file.id), [101, 102, null]);
  assert.equal(saved.files[0].metadata.isMarkedForManualRelease, true);
  assert.match(partial.stdout, /Partial upload.*parent ID: 101/);
  assert.doesNotMatch(partial.stdout, /Complete upload/);
  assertSummary(partial.summary, [
    ["main.jar", "101", "accepted", "unknown", "held (requested)"],
    ["sources.jar", "102", "accepted", "unknown", "unknown"],
    ["evidence with spaces.zip", "unknown", "pending", "unknown", "unknown"],
  ], "unknown");
  const errors = partial.stdout.split("\n").filter((line) => line.startsWith("::error::"));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].includes("bundled-secret"), false);
  const resumed = await run(t, { ...values, receipt: partial.outputs.receipt }, s.base);
  assert.equal(resumed.code, 0, resumed.stderr + resumed.stdout);
  assert.deepEqual(resumed.outputs, {
    receipt: partial.outputs.receipt, id: "101", publication_status: "held",
  });
  assert.equal(s.uploads.length, 4);
  const missing = multipart({ headers: s.uploads[3].headers }, s.uploads[3].body);
  assert.equal(missing.filename, "evidence with spaces.zip");
  assert.deepEqual(missing.file, files[2].bytes);
  assert.equal(missing.metadata.parentFileID, 101);
  const completed = JSON.parse(await fs.readFile(resumed.outputs.receipt, "utf8"));
  assert.deepEqual(completed.files.map((file) => file.id), [101, 102, 104]);
  assert.deepEqual(completed.files.map((file) => file.state), ["accepted", "accepted", "accepted"]);
  assert.match(resumed.stdout, /Complete upload/);
  assertSummary(resumed.summary, [
    ["main.jar", "101", "accepted", "unknown", "held (requested)"],
    ["sources.jar", "102", "accepted", "unknown", "unknown"],
    ["evidence with spaces.zip", "104", "accepted", "unknown", "unknown"],
  ], "held");
});

test("bundled stored attachment with HTTP 500 remains uncertain and resume sends no upload", async (t) => {
  const main = await fixture(t, "main.jar", Buffer.from("main bytes"));
  const child = await fixture(t, "sources with spaces.jar", Buffer.from("source bytes"));
  const storage = await fixture(t, "server-storage");
  const storedPaths = [];
  const s = await server(t, {
    respond: async (_req, res, record, count) => {
      const data = multipart({ headers: record.headers }, record.body);
      const storedPath = path.join(storage.dir, `accepted-${count}.bin`);
      // Model a server that creates the file before a later operation fails.
      await fs.writeFile(storedPath, data.file);
      storedPaths.push(storedPath);
      res.writeHead(count === 2 ? 500 : 201);
      res.end(count === 2
        ? JSON.stringify({ errorCode: 1012, errorMessage: "Post-save failure bundled-secret" })
        : JSON.stringify({ id: 100 + count }));
    },
  });
  const values = {
    token: "bundled-secret",
    project_id: "123",
    game_endpoint: "minecraft",
    file_path: main.file,
    additional_files: child.file,
    game_versions: "42",
  };
  const failed = await run(t, values, s.base);
  assert.equal(failed.code, 1, failed.stderr);
  assert.deepEqual(failed.outputs, {
    receipt: failed.outputs.receipt, publication_status: "unknown",
  });
  assert.equal(s.uploads.length, 2);
  assert.deepEqual(await fs.readFile(storedPaths[1]), child.bytes);
  const receipt = JSON.parse(await fs.readFile(failed.outputs.receipt, "utf8"));

  const resumed = await run(t, { ...values, receipt: failed.outputs.receipt }, s.base);
  assert.equal(s.uploads.length, 2, "resume must not duplicate an attachment stored before HTTP 500");
  assert.equal(storedPaths.length, 2);
  assert.equal(resumed.code, 1, resumed.stderr + resumed.stdout);
  assert.deepEqual(resumed.outputs, {
    receipt: failed.outputs.receipt, publication_status: "unknown",
  });
  assert.equal(receipt.parentID, 101);
  assert.deepEqual(receipt.files.map((file) => file.state), ["accepted", "uncertain"]);
  assert.deepEqual(receipt.files.map((file) => file.id), [101, null]);
  assert.deepEqual(receipt.files.map((file) => file.attempts), [1, 1]);
  assert.equal(receipt.files[0].metadata.isMarkedForManualRelease, true);
  assertReceiptSchema(receipt);
  assert.deepEqual(JSON.parse(await fs.readFile(resumed.outputs.receipt, "utf8")), receipt);
  for (const result of [failed, resumed])
    assertSummary(result.summary, [
      ["main.jar", "101", "accepted", "unknown", "held (requested)"],
      ["sources with spaces.jar", "unknown", "uncertain", "unknown", "unknown"],
    ], "unknown");
  assert.match(resumed.summary, /Reconcile sources with spaces.jar in the CurseForge dashboard before resuming/);
  assert.match(failed.stdout, /uncertain.*check.*before retry/i);
  assert.match(resumed.stdout, /uncertain upload.*manually reconcile/i);
  assert.doesNotMatch(resumed.stdout, /Complete upload/);
  const errors = failed.stdout.split("\n").filter((line) => line.startsWith("::error::"));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].includes("bundled-secret"), false);
});

for (const failure of [
  "invalid input",
  "invalid response",
  "authorization",
  "redirect",
  "connection",
])
  test(`bundled action fails once without successful id: ${failure}`, async (t) => {
    const f = await fixture(t);
    const s = await server(t, {
      respond: (req, res) => {
        if (failure === "connection") return req.socket.destroy();
        res.writeHead(
          failure === "authorization"
            ? 401
            : failure === "redirect"
              ? 302
              : 200,
          failure === "redirect" ? { location: "/other" } : {},
        );
        res.end(failure === "authorization" ? "bundled-secret" : "{}");
      },
    });
    const result = await run(
      t,
      {
        token: "bundled-secret",
        project_id: failure === "invalid input" ? "0" : "123",
        game_endpoint: "minecraft",
        file_path: f.file,
      },
      s.base,
    );
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(result.outputs, { publication_status: "unknown" });
    assert.equal(s.uploads.length, failure === "invalid input" ? 0 : 1);
    assert.equal((result.stdout.match(/::error::/g) || []).length, 1);
    const errors = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("::error::"))
      .join("\n");
    assert.equal(errors.includes("bundled-secret"), false);
    assert.equal(result.stderr, "");
    const state = failure === "invalid input" ? "not attempted"
      : failure === "authorization" ? "pending" : "uncertain";
    assertSummary(result.summary, [[
      "primary mod.jar", "unknown", state, "unknown", "unknown",
    ]], "unknown");
  });

for (const [side, id] of [["client", 4], ["server", 5]]) {
  test("bundled Minecraft " + side + " example with workspace changelog", async (t) => {
    const f = await fixture(t);
    await fs.writeFile(path.join(f.dir, "CHANGELOG.md"), "# Changes\n");
    const s = await server(t, {
      types: [
        { id: 10, name: "Minecraft 1.20" },
        { id: 20, name: "Environment", slug: "environment" },
      ],
      versions: [
        { id: 1, name: "1.20.1", gameVersionTypeID: 10 },
        { id: 2, name: "Java 17" },
        { id: 3, name: "Fabric" },
        { id: 4, name: "Client", slug: "client", gameVersionTypeID: 20 },
        { id: 5, name: "Server", slug: "server", gameVersionTypeID: 20 },
        { id: 6, slug: side, gameVersionTypeID: 30 },
      ],
    });
    const result = await run(t, {
      token: "bundled-secret", project_id: "123", game_endpoint: "minecraft",
      file_path: f.file, changelog_file: "CHANGELOG.md",
      game_versions: "Minecraft 1.20:1.20.1,Java 17,Fabric,environment:" + side,
    }, s.base);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const { metadata } = multipart(s.uploads[0], s.uploads[0].body);
    assert.deepEqual(metadata.gameVersions, [1, 2, 3, id]);
    assert.equal(metadata.changelog, "# Changes\n");
    assert.equal(metadata.changelogType, "markdown");
  });
}

for (const mode of ["true", "invalid", "blank", "unauthorized"]) {
  test("bundled dry run reports " + mode + " without upload outputs", async (t) => {
    const f = await fixture(t, "primary mod.jar", archive());
    const token = "bundled-secret";
    const s = await server(t, mode === "unauthorized" ? {
      respond(_req, res) {
        res.writeHead(401);
        res.end("denied <b>" + token + "</b>");
      },
    } : {
      versions: [{ id: 23, name: "Server", gameVersionTypeID: 7 }],
      types: [{ id: 7, name: "Environment" }],
    });
    const result = await run(t, {
      token, project_id: "123", game_endpoint: "minecraft", file_path: f.file,
      changelog: "private release notes", game_versions: "23",
      dry_run: ({ invalid: "tru", blank: "" })[mode] ?? "true", manual_release: "true",
    }, s.base);
    const passed = mode === "true";
    assert.equal(result.code, passed ? 0 : 1, result.stderr + result.stdout);
    assert.deepEqual(result.outputs, {
      validation_status: passed ? "passed" : "failed", publication_status: "unknown",
    });
    assert.equal(s.uploads.length, 0);
    assert.equal(s.requests.length, passed ? 2 : Number(mode === "unauthorized"));
    assert.ok(s.requests.every((r) => r.method === "GET" && !r.body.length));
    assert.match(result.summary, /No files uploaded/);
    assert.doesNotMatch(result.summary, /bundled-secret|private release notes|<b>/);
    if (passed) {
      assert.match(result.summary, /Live version IDs: 23/);
      assert.match(result.summary, /primary mod.jar/);
      assert.match(result.summary, /[a-f0-9]{64}/);
      assert.match(result.summary, /Would upload/);
      assert.match(result.summary, /project permissions/);
    } else assert.match(result.summary, mode === "unauthorized" ? /401/ : /dry_run/);
  });
}

test("bundled dry run previews attachments and never emits a supplied receipt on failure", async (t) => {
  const f = await fixture(t, "primary mod.jar", archive());
  const child = path.join(f.dir, "support.zip");
  const receipt = path.join(f.dir, "receipt.json");
  await fs.writeFile(child, archive("attachment.txt"));
  await fs.writeFile(receipt, "{}");
  const s = await server(t, {
    versions: [{ id: 22, slug: "client", gameVersionTypeID: 7 }],
    types: [{ id: 7, slug: "environment" }],
  });
  const inputs = {
    token: "test-dry-secret", game_endpoint: "minecraft", project_id: "123",
    file_path: f.file, additional_files: child, dry_run: "true", game_versions: "22",
  };
  const plan = await run(t, inputs, s.base);
  assert.equal(plan.code, 0, plan.stdout + plan.stderr);
  assert.deepEqual(plan.outputs, { validation_status: "passed", publication_status: "unknown" });
  assert.ok(plan.summary.includes("support.zip</td><td>" + archive("attachment.txt").length + "</td>"));
  assert.match(plan.summary, /Attachment to new main/);
  assert.match(plan.summary, /<td>release<\/td><td>true<\/td>/);
  const failed = await run(t, { ...inputs, receipt }, s.base);
  assert.equal(failed.code, 1);
  assert.deepEqual(failed.outputs, { validation_status: "failed", publication_status: "unknown" });
  assert.match(failed.summary, /unsupported schema/);
  assert.equal(await fs.readFile(receipt, "utf8"), "{}");
  assert.equal(s.uploads.length, 0);
  assert.ok(s.requests.every((req) => req.method === "GET" && !req.body.length));
});

test("bundled project checks isolate API keys and redact public read failures", async (t) => {
  const f = await fixture(t, "source.jar", archive());
  const token = "upload-test-secret";
  const key = "rest-api-test-secret";
  const s = await server(t, { respond(req, res) {
    if (req.url.startsWith("/v1/")) {
      res.writeHead(403);
      res.end("denied " + key + " " + token);
    } else res.end("[]");
  } });
  const result = await run(t, {
    token, project_id: "123", game_endpoint: "minecraft", parent_file_id: "42",
    file_path: f.file, dry_run: "true", project_checks: "true", curseforge_api_key: key,
  }, s.base);
  assert.equal(result.code, 1);
  assert.deepEqual(result.outputs, { validation_status: "failed", publication_status: "unknown" });
  assert.match(result.summary, /HTTP 403/);
  assert.doesNotMatch(result.summary + result.output + result.stderr, /test-secret/);
  assert.doesNotMatch(result.stdout.split(/\r?\n/).filter((line) => !line.startsWith("::add-mask::")).join(""), /test-secret/);
  assert.deepEqual(s.requests.map((req) => req.url), ["/api/game/versions", "/v1/mods/123"]);
  assert.ok(s.requests.every((req) => req.method === "GET" && !req.body.length));
  assert.equal(s.requests[0].headers["x-api-token"], token);
  assert.equal(s.requests[0].headers["x-api-key"], undefined);
  assert.equal(s.requests[1].headers["x-api-token"], undefined);
  assert.equal(s.requests[1].headers["x-api-key"], key);
});
