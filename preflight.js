const path = require("node:path");
const { crc32 } = require("node:zlib");
const { openPromise } = require("yauzl");
const { requestJSON } = require("./transport");

function checkOptions(inputs, dryRun) {
  const enabled = inputs.project_checks || "false";
  if (!["true", "false"].includes(enabled))
    throw new Error("project_checks must be true or false.");
  const identity = inputs.expected_project_slug || inputs.expected_member_id;
  if (inputs.expected_member_id && (!/^[1-9]\d*$/.test(inputs.expected_member_id) ||
      !Number.isSafeInteger(Number(inputs.expected_member_id))))
    throw new Error("expected_member_id must be a positive integer.");
  if (!dryRun && (enabled === "true" || inputs.curseforge_api_key ||
    identity || inputs.minecraft_project_type))
    throw new Error("Preflight options require dry_run: true. Remove them from the upload step.");
  if (enabled === "true") {
    if (!inputs.curseforge_api_key || inputs.curseforge_api_key === inputs.token)
      throw new Error("project_checks requires a separate curseforge_api_key.");
  } else if (inputs.curseforge_api_key || identity) {
    throw new Error("Set project_checks: true to check project identity or use a REST API key.");
  }
  if (inputs.minecraft_project_type && (!["mod", "modpack"].includes(inputs.minecraft_project_type)
      || inputs.game_endpoint?.toLowerCase() !== "minecraft"))
    throw new Error("minecraft_project_type requires minecraft and must be mod or modpack.");
}

function checkManifest(bytes, projectID) {
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Invalid manifest.json.");
  }
  if (manifest?.manifestType !== "minecraftModpack" || !manifest.minecraft?.version ||
      !Array.isArray(manifest.files) || !Array.isArray(manifest.minecraft.modLoaders) ||
      !manifest.minecraft.modLoaders.length ||
      manifest.minecraft.modLoaders.some((loader) => typeof loader?.id !== "string" || !loader.id.trim()))
    throw new Error("Invalid Minecraft modpack manifest or missing loader.");
  if (manifest.projectID != null && manifest.projectID !== projectID)
    throw new Error("Modpack manifest projectID does not match project_id.");
}

async function inspectArchive(file, projectID, pack) {
  const zip = await openPromise(file.path, { strictFileNames: true, autoClose: false });
  try {
    let total = 0, count = 0, foundManifest = false;
    if (zip.entryCount > 100000) throw new Error("Archive exceeds 100,000 entries.");
    for await (const entry of zip.eachEntry()) {
      const header = await zip.readLocalFileHeaderPromise(entry);
      if (!header.fileName.equals(entry.fileNameRaw) || header.compressionMethod !== entry.compressionMethod || entry.fileName.includes("\0"))
        throw new Error("Invalid archive entry name.");
      if (entry.isEncrypted()) throw new Error("Encrypted archive entry.");
      if (entry.fileName.endsWith("/")) continue;
      count++;
      total += entry.uncompressedSize;
      if (total > 2 ** 31) throw new Error("Expanded archive exceeds the 2 GiB preflight limit.");
      const manifest = pack && entry.fileName === "manifest.json";
      if (manifest && (foundManifest || entry.uncompressedSize > 2 ** 20))
        throw new Error("Duplicate or oversized manifest.json.");
      const chunks = [];
      let crc = 0;
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        crc = crc32(chunk, crc);
        if (manifest) chunks.push(chunk);
      }
      if (crc !== entry.crc32) throw new Error("Archive entry CRC mismatch.");
      if (manifest) {
        checkManifest(Buffer.concat(chunks), projectID);
        foundManifest = true;
      }
    }
    if (!count) throw new Error("Archive contains no files.");
    if (pack && !foundManifest) throw new Error("Missing root manifest.json.");
  } finally {
    zip.close();
  }
}

async function inspectFiles(config, kind) {
  const seen = new Set();
  let archives = 0;
  for (const file of config.files) {
    const name = path.basename(file.path);
    if (seen.has(file.sha256)) throw new Error(`Duplicate upload content: ${name}.`);
    seen.add(file.sha256);
    const ext = path.extname(name).toLowerCase();
    const main = !Object.hasOwn(file.metadata, "parentFileID");
    const pack = main && kind === "modpack";
    if (pack && ext !== ".zip") throw new Error("Minecraft modpacks require a .zip main file.");
    if (kind === "mod" && !([".jar", ".litemod"].includes(ext) || (!main && ext === ".zip")))
      throw new Error(`Invalid Minecraft mod extension for ${name}.`);
    if (![".zip", ".jar", ".litemod"].includes(ext)) continue;
    try {
      await inspectArchive(file, config.projectID, pack);
    } catch (error) {
      throw new Error(`Archive check failed for ${name}: ${error.message}`);
    }
    archives++;
  }
  return archives;
}

// This client only constructs public Core API reads. Never reuse the upload headers.
function publicReader(fetch, key, timeoutMs) {
  return async (route, params = {}) => {
    const url = new URL("https://api.curseforge.com/v1/" + route);
    url.search = new URLSearchParams(params);
    const result = await requestJSON(fetch, url,
      { method: "GET", headers: { "x-api-key": key } }, "Project check " + route, key, timeoutMs);
    if (!result.data?.data) throw new Error(`Missing public data for ${route}.`);
    return result.data;
  };
}

async function* pages(read, route, params) {
  let index = 0;
  do {
    const { data, pagination: p } = await read(route, { ...params, index, pageSize: 50 });
    if (!Array.isArray(data) || p?.index !== index || p.resultCount !== data.length ||
        !Number.isSafeInteger(p.totalCount) || p.totalCount < index + data.length ||
        (!data.length && index < p.totalCount))
      throw new Error(`Incomplete pagination for ${route}.`);
    yield* data;
    index += data.length;
    if (index === p.totalCount) return;
  } while (index < 10000);
  throw new Error(`Public results for ${route} exceed the 10,000 result limit.`);
}

async function checkProject(config, inputs, receipt, fetch, timeoutMs) {
  const read = publicReader(fetch, inputs.curseforge_api_key, timeoutMs);
  const id = config.projectID;
  const { data: project } = await read(`mods/${id}`);
  if (project.id !== id || !Number.isSafeInteger(project.gameId) || project.gameId <= 0 ||
      !project.slug || (inputs.expected_project_slug && project.slug !== inputs.expected_project_slug))
    throw new Error("Public project identity does not match the requested project.");
  const member = inputs.expected_member_id ? Number(inputs.expected_member_id) : null;
  if (member && (!Array.isArray(project.authors) || !project.authors.some((author) => author?.id === member)))
    throw new Error("Expected member is absent from the public project authors list.");
  const { data: game } = await read(`games/${project.gameId}`);
  if (game.id !== project.gameId || game.slug !== config.base.hostname.split(".")[0])
    throw new Error("Public project game does not match game_endpoint.");
  const parent = config.parentID || receipt?.parentID;
  const parentChecked = parent && (!receipt || receipt.files.some((file) => file.state !== "accepted"));
  if (parentChecked) {
    const { data: file } = await read(`mods/${id}/files/${parent}`);
    if (file.id !== parent || file.modId !== id || file.gameId !== game.id ||
        file.parentProjectFileId || file.isAvailable !== true || ![4, 10].includes(file.fileStatus))
      throw new Error("Parent must be a public, available, approved or released main file on this project.");
  }
  const slugs = new Set(config.files[0].metadata.relations?.projects.map((r) => r.slug));
  for (const slug of slugs) {
    if (slug.includes(inputs.token) || slug.includes(inputs.curseforge_api_key))
      throw new Error("Relation slug contains a credential.");
    const matches = new Set();
    for await (const mod of pages(read, "mods/search", { gameId: game.id, slug })) {
      if (mod?.slug === slug && mod.gameId === game.id && Number.isSafeInteger(mod.id) && mod.id > 0)
        matches.add(mod.id);
    }
    if (matches.size !== 1 || matches.has(id))
      throw new Error(`Relation ${slug} must resolve to one other public project in this game.`);
  }
  const pending = new Set(config.files.filter((_, index) =>
    receipt?.files[index].state !== "accepted").map((file) => file.sha1));
  let checked = 0;
  if (pending.size) {
    for await (const file of pages(read, `mods/${id}/files`, {})) {
      const sha1 = file?.hashes?.find?.((hash) => hash?.algo === 1)?.value;
      if (file?.modId !== id || file.gameId !== game.id || typeof sha1 !== "string" || !/^[a-f0-9]{40}$/i.test(sha1))
        throw new Error("Incomplete public file history or missing SHA-1.");
      if (pending.has(sha1.toLowerCase()))
        throw new Error(`Duplicate content matches public project file ${file.id}.`);
      checked++;
    }
  }
  return { slug: project.slug, member, parent: parentChecked ? parent : null, relations: slugs.size, checked };
}

module.exports = { checkOptions, inspectFiles, checkProject };
