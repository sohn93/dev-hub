import { createHash } from "node:crypto";
import vm from "node:vm";

export const ALLOWED_STATUSES = new Set(["완료", "진행중", "초안", "상시"]);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function parseDataSource(source) {
  const sandbox = { window: Object.create(null) };
  vm.runInNewContext(String(source), sandbox, {
    filename: "data.js",
    timeout: 500,
    contextCodeGeneration: { strings: false, wasm: false },
  });
  const data = sandbox.window.DEV_HUB_DATA;
  if (!data || typeof data !== "object") {
    throw new Error("data.js must assign window.DEV_HUB_DATA");
  }
  return clone(data);
}

export function validateCatalog(data) {
  if (!data || typeof data !== "object") throw new Error("Catalog must be an object");
  if (!data.site || typeof data.site !== "object") throw new Error("Catalog site is required");
  if (!Array.isArray(data.projects)) throw new Error("Catalog projects must be an array");
  if (!Array.isArray(data.sections)) throw new Error("Catalog sections must be an array");

  const projectIds = new Set();
  for (const project of data.projects) {
    if (!project || typeof project.id !== "string" || !project.id.trim()) {
      throw new Error("Every project needs an id");
    }
    if (projectIds.has(project.id)) throw new Error(`Duplicate project ID: ${project.id}`);
    projectIds.add(project.id);
  }

  const sectionIds = new Set();
  const urls = new Set();
  for (const section of data.sections) {
    if (!section || typeof section.id !== "string" || !section.id.trim()) {
      throw new Error("Every section needs an id");
    }
    if (sectionIds.has(section.id)) throw new Error(`Duplicate section ID: ${section.id}`);
    sectionIds.add(section.id);
    if (!Array.isArray(section.cards)) throw new Error(`${section.id} cards must be an array`);

    for (const card of section.cards) {
      if (!card || typeof card.url !== "string" || !card.url.trim()) {
        throw new Error("Every card needs a URL");
      }
      if (urls.has(card.url)) throw new Error(`Duplicate card URL: ${card.url}`);
      urls.add(card.url);
      if (!projectIds.has(card.project)) throw new Error(`Unknown project: ${card.project}`);
      if (!ALLOWED_STATUSES.has(card.status)) throw new Error(`Unsupported status: ${card.status}`);
      if (card.share !== undefined && card.share !== false) {
        throw new Error(`share must be omitted or false: ${card.url}`);
      }
      if (typeof card.pinned !== "boolean") throw new Error(`pinned must be boolean: ${card.url}`);
    }
  }
  return data;
}

export function fingerprintData(data) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

export function applyCardSettings(currentData, payload, updatedAt) {
  validateCatalog(currentData);
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.cards)) {
    throw new Error("Settings payload must contain cards");
  }
  if (payload.fingerprint !== fingerprintData(currentData)) {
    throw new Error("data.js changed after the settings page was loaded");
  }

  const requested = new Map();
  for (const item of payload.cards) {
    if (!item || typeof item.url !== "string" || !item.url.trim()) {
      throw new Error("Every setting needs a card URL");
    }
    if (requested.has(item.url)) throw new Error(`Duplicate setting URL: ${item.url}`);
    if (typeof item.visible !== "boolean") throw new Error(`visible must be boolean: ${item.url}`);
    if (typeof item.pinned !== "boolean") throw new Error(`pinned must be boolean: ${item.url}`);
    if (!ALLOWED_STATUSES.has(item.status)) throw new Error(`Unsupported status: ${item.status}`);
    requested.set(item.url, item);
  }

  const next = clone(currentData);
  const knownUrls = new Set();
  for (const section of next.sections) {
    for (const card of section.cards) {
      knownUrls.add(card.url);
      const setting = requested.get(card.url);
      if (!setting) continue;
      card.status = setting.status;
      card.pinned = setting.pinned;
      if (setting.visible) delete card.share;
      else card.share = false;
    }
  }
  for (const url of requested.keys()) {
    if (!knownUrls.has(url)) throw new Error(`Unknown card URL: ${url}`);
  }
  next.site.updated = updatedAt;
  return validateCatalog(next);
}

export function serializeDataSource(data) {
  validateCatalog(data);
  return `window.DEV_HUB_DATA = ${JSON.stringify(data, null, 2)};\n`;
}

export function cacheVersionFor(updatedAt) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(String(updatedAt));
  if (!match) throw new Error("updatedAt must use YYYY-MM-DD HH:mm");
  return `${match[1]}${match[2]}${match[3]}${match[4]}${match[5]}`;
}

export function updateDataCacheVersion(indexHtml, updatedAt) {
  const version = cacheVersionFor(updatedAt);
  const matches = String(indexHtml).match(/data\.js\?v=[0-9]+/g) || [];
  if (matches.length !== 1) throw new Error("index.html must contain one data.js cache version");
  return String(indexHtml).replace(/data\.js\?v=[0-9]+/, `data.js?v=${version}`);
}

