import { execFile as execFileCallback } from "node:child_process";
import { createServer } from "node:http";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  applyCardSettings,
  fingerprintData,
  parseDataSource,
  serializeDataSource,
  updateDataCacheVersion,
  validateCatalog,
} from "./hub-settings-core.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");
const MAX_BODY_BYTES = 256 * 1024;
const execFile = promisify(execFileCallback);
const CONTENT_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);

function json(response, status, body) {
  const content = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(content),
    "cache-control": "no-store",
  });
  response.end(content);
}

function localOrigin(request) {
  const port = request.socket.localPort;
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
}

function isLocalRequest(request) {
  const host = String(request.headers.host || "").toLowerCase();
  const port = request.socket.localPort;
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!allowedHosts.has(host)) return false;
  const origin = request.headers.origin;
  return !origin || localOrigin(request).has(origin);
}

async function readJson(request) {
  if (!String(request.headers["content-type"] || "").startsWith("application/json")) {
    throw new Error("Content-Type must be application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function flattenSettings(data) {
  return data.sections.flatMap((section) =>
    section.cards.map((card) => ({
      url: card.url,
      visible: card.share !== false,
      status: card.status,
      pinned: card.pinned,
    }))
  );
}

function settingsChanged(data, payload) {
  const current = new Map(flattenSettings(data).map((item) => [item.url, item]));
  return payload.cards.some((item) => {
    const before = current.get(item.url);
    return (
      !before ||
      before.visible !== item.visible ||
      before.status !== item.status ||
      before.pinned !== item.pinned
    );
  });
}

async function writeCatalog(root, data, updatedAt) {
  const dataPath = path.join(root, "data.js");
  const indexPath = path.join(root, "index.html");
  const [oldDataSource, oldIndex] = await Promise.all([
    readFile(dataPath, "utf8"),
    readFile(indexPath, "utf8"),
  ]);
  const nextDataSource = serializeDataSource(data);
  const nextIndex = updateDataCacheVersion(oldIndex, updatedAt);
  const suffix = `${process.pid}-${Date.now()}`;
  const dataTemp = `${dataPath}.${suffix}.tmp`;
  const indexTemp = `${indexPath}.${suffix}.tmp`;
  await Promise.all([
    writeFile(dataTemp, nextDataSource, "utf8"),
    writeFile(indexTemp, nextIndex, "utf8"),
  ]);
  try {
    await rename(dataTemp, dataPath);
    await rename(indexTemp, indexPath);
  } catch (error) {
    await Promise.all([
      writeFile(dataPath, oldDataSource, "utf8"),
      writeFile(indexPath, oldIndex, "utf8"),
    ]);
    throw error;
  }
}

function formatNow() {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map((item) => [item.type, item.value]));
  return `${value.year}-${value.month}-${value.day} ${value.hour}:${value.minute}`;
}

async function loadState(root) {
  const source = await readFile(path.join(root, "data.js"), "utf8");
  const data = validateCatalog(parseDataSource(source));
  return { data, fingerprint: fingerprintData(data) };
}

async function serveStatic(root, pathname, response) {
  const relative = decodeURIComponent(pathname === "/" ? "/settings.html" : pathname).replace(
    /^\/+/, 
    ""
  );
  const target = path.resolve(root, relative);
  const rootPrefix = `${path.resolve(root)}${path.sep}`;
  if (!target.startsWith(rootPrefix)) {
    json(response, 403, { error: "Path is outside the repository" });
    return true;
  }
  try {
    const content = await readFile(target);
    response.writeHead(200, {
      "content-type": CONTENT_TYPES.get(path.extname(target).toLowerCase()) || "application/octet-stream",
      "content-length": content.length,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(content);
  } catch (error) {
    if (error && ["ENOENT", "EISDIR"].includes(error.code)) {
      json(response, 404, { error: "Not found" });
    } else {
      throw error;
    }
  }
  return true;
}

async function runGit(root, args) {
  const result = await execFile("git", args, { cwd: root, maxBuffer: 4 * 1024 * 1024 });
  return result.stdout.trim();
}

async function validateSite(root) {
  const powershell = process.platform === "win32" ? "powershell.exe" : "pwsh";
  await execFile(
    powershell,
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(root, "scripts", "validate-site.ps1"),
    ],
    { cwd: root, maxBuffer: 8 * 1024 * 1024 }
  );
}

export async function commitSettingsChanges({ root = DEFAULT_ROOT, validate = validateSite } = {}) {
  const resolvedRoot = path.resolve(root);
  const staged = await runGit(resolvedRoot, ["diff", "--cached", "--name-only"]);
  if (staged) throw new Error("staged changes already exist; commit or unstage them first");

  const changed = await runGit(resolvedRoot, [
    "diff",
    "--name-only",
    "--",
    "data.js",
    "index.html",
  ]);
  if (!changed) return { committed: false, message: "No saved settings changes" };

  await validate(resolvedRoot);
  await runGit(resolvedRoot, ["add", "--", "data.js", "index.html"]);
  try {
    await runGit(resolvedRoot, [
      "commit",
      "-m",
      "Update hub document settings / 허브 문서 설정 갱신",
    ]);
  } catch (error) {
    await runGit(resolvedRoot, ["restore", "--staged", "--", "data.js", "index.html"]).catch(
      () => {}
    );
    throw error;
  }
  const commit = await runGit(resolvedRoot, ["rev-parse", "--short", "HEAD"]);
  return { committed: true, commit };
}

export function createHubSettingsServer({ root = DEFAULT_ROOT, now = formatNow } = {}) {
  const resolvedRoot = path.resolve(root);
  return createServer(async (request, response) => {
    try {
      if (!isLocalRequest(request)) {
        json(response, 403, { error: "Local requests only" });
        return;
      }

      const url = new URL(request.url || "/", `http://${request.headers.host}`);
      if (request.method === "GET" && url.pathname === "/api/state") {
        json(response, 200, await loadState(resolvedRoot));
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/save") {
        const payload = await readJson(request);
        const state = await loadState(resolvedRoot);
        if (payload.fingerprint !== state.fingerprint) {
          json(response, 409, { error: "data.js changed after the settings page was loaded" });
          return;
        }
        if (!settingsChanged(state.data, payload)) {
          json(response, 200, { changed: false, ...state });
          return;
        }
        const updatedAt = now();
        const next = applyCardSettings(state.data, payload, updatedAt);
        await writeCatalog(resolvedRoot, next, updatedAt);
        json(response, 200, {
          changed: true,
          data: next,
          fingerprint: fingerprintData(next),
        });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/commit") {
        const result = await commitSettingsChanges({ root: resolvedRoot });
        json(response, 200, result);
        return;
      }

      if (request.method === "GET") {
        await serveStatic(resolvedRoot, url.pathname, response);
        return;
      }

      json(response, 404, { error: "Not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      json(response, /changed after/.test(message) ? 409 : 400, { error: message });
    }
  });
}

export async function checkHubSettingsRoot(root = DEFAULT_ROOT) {
  const state = await loadState(path.resolve(root));
  const indexHtml = await readFile(path.join(root, "index.html"), "utf8");
  updateDataCacheVersion(indexHtml, state.data.site.updated);
  return state;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--check")) {
    const state = await checkHubSettingsRoot();
    process.stdout.write(`Hub settings check passed: ${flattenSettings(state.data).length} cards.\n`);
    return;
  }
  const server = createHubSettingsServer();
  const port = Number(process.env.DEV_HUB_SETTINGS_PORT || 4173);
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`Hub settings: http://127.0.0.1:${port}/settings.html\n`);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
  });
}

