import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  applyCardSettings,
  cacheVersionFor,
  fingerprintData,
  parseDataSource,
  serializeDataSource,
  updateDataCacheVersion,
  validateCatalog,
} from "./hub-settings-core.mjs";
import {
  commitSettingsChanges,
  createHubSettingsServer,
} from "./hub-settings-server.mjs";

const require = createRequire(import.meta.url);
const hub = require("../app.js");
const settingsUi = require("../settings.js");
const execFile = promisify(execFileCallback);

function fixture() {
  return {
    site: {
      title: "Test Hub",
      description: "Fixture",
      updated: "2026-10-12",
    },
    projects: [{ id: "mobile", label: "Mobile", color: "#3182f6" }],
    sections: [
      {
        id: "docs",
        label: "문서",
        cards: [
          {
            title: "Visible",
            description: "Public card",
            url: "docs/visible.html",
            project: "mobile",
            status: "완료",
            version: "v1",
            updated: "2026-10-11",
            pinned: false,
            tags: ["Test"],
          },
          {
            title: "Hidden",
            description: "Private card",
            url: "docs/hidden.html",
            project: "mobile",
            status: "초안",
            version: "v1",
            updated: "2026-10-11",
            pinned: true,
            share: false,
            tags: [],
          },
        ],
      },
    ],
  };
}

test("parseDataSource loads the catalog without executing host globals", () => {
  const source = `window.DEV_HUB_DATA = ${JSON.stringify(fixture())};`;
  assert.deepEqual(parseDataSource(source), fixture());
});

test("validateCatalog rejects duplicate card URLs", () => {
  const data = fixture();
  data.sections[0].cards[1].url = data.sections[0].cards[0].url;
  assert.throws(() => validateCatalog(data), /Duplicate card URL/);
});

test("applyCardSettings changes only the allowed settings fields", () => {
  const before = fixture();
  const expectedFingerprint = fingerprintData(before);
  const result = applyCardSettings(
    before,
    {
      fingerprint: expectedFingerprint,
      cards: [
        { url: "docs/visible.html", visible: false, status: "진행중", pinned: true },
        { url: "docs/hidden.html", visible: true, status: "상시", pinned: false },
      ],
    },
    "2026-10-13 09:08"
  );

  assert.equal(result.site.updated, "2026-10-13 09:08");
  assert.deepEqual(result.sections[0].cards[0], {
    ...before.sections[0].cards[0],
    status: "진행중",
    pinned: true,
    share: false,
  });
  assert.deepEqual(result.sections[0].cards[1], {
    title: "Hidden",
    description: "Private card",
    url: "docs/hidden.html",
    project: "mobile",
    status: "상시",
    version: "v1",
    updated: "2026-10-11",
    pinned: false,
    tags: [],
  });
});

test("applyCardSettings rejects an invalid status and stale fingerprint", () => {
  const before = fixture();
  assert.throws(
    () =>
      applyCardSettings(
        before,
        {
          fingerprint: fingerprintData(before),
          cards: [{ url: "docs/visible.html", visible: true, status: "검토", pinned: false }],
        },
        "2026-10-13 09:08"
      ),
    /Unsupported status/
  );
  assert.throws(
    () =>
      applyCardSettings(
        before,
        { fingerprint: "stale", cards: [] },
        "2026-10-13 09:08"
      ),
    /changed after the settings page was loaded/
  );
});

test("serializeDataSource round-trips the updated catalog", () => {
  const source = serializeDataSource(fixture());
  assert.match(source, /^window\.DEV_HUB_DATA = \{/);
  assert.ok(source.endsWith(";\n"));
  assert.deepEqual(parseDataSource(source), fixture());
});

test("updateDataCacheVersion synchronizes index.html with the save time", () => {
  const html = '<script src="data.js?v=202610120830"></script>';
  assert.equal(cacheVersionFor("2026-10-13 09:08"), "202610130908");
  assert.equal(
    updateDataCacheVersion(html, "2026-10-13 09:08"),
    '<script src="data.js?v=202610130908"></script>'
  );
});

test("public hub helpers omit cards marked share false", () => {
  const data = fixture();
  const visible = hub.visibleSections(data, "", "all");
  assert.equal(visible.length, 1);
  assert.deepEqual(visible[0].cards.map((card) => card.url), ["docs/visible.html"]);
  assert.deepEqual(hub.allCards(data).map((card) => card.url), ["docs/visible.html"]);
});

test("settings UI helpers include hidden cards and build a complete save payload", () => {
  const rows = settingsUi.createRows(fixture());
  assert.equal(rows.length, 2);
  assert.deepEqual(settingsUi.summarize(rows), {
    total: 2,
    visible: 1,
    hidden: 1,
    changed: 0,
  });
  rows[0].visible = false;
  rows[0].status = "진행중";
  assert.equal(settingsUi.isChanged(rows[0]), true);
  assert.equal(settingsUi.summarize(rows).changed, 1);
  assert.deepEqual(settingsUi.buildSavePayload(rows, "fingerprint"), {
    fingerprint: "fingerprint",
    cards: [
      { url: "docs/visible.html", visible: false, status: "진행중", pinned: false },
      { url: "docs/hidden.html", visible: false, status: "초안", pinned: true },
    ],
  });
});

test("settings UI helpers filter by query, project, section, status and visibility", () => {
  const rows = settingsUi.createRows(fixture());
  assert.deepEqual(
    settingsUi
      .filterRows(rows, {
        query: "private",
        project: "mobile",
        section: "docs",
        status: "초안",
        visibility: "hidden",
      })
      .map((row) => row.url),
    ["docs/hidden.html"]
  );
  assert.equal(
    settingsUi.filterRows(rows, {
      query: "missing",
      project: "all",
      section: "all",
      status: "all",
      visibility: "all",
    }).length,
    0
  );
});

test("local settings API saves allowed card settings and cache version", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-hub-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "data.js"), serializeDataSource(fixture()), "utf8");
  await writeFile(
    path.join(root, "index.html"),
    '<!doctype html><script src="data.js?v=202610120830"></script>',
    "utf8"
  );

  const server = createHubSettingsServer({ root, now: () => "2026-10-13 09:08" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const stateResponse = await fetch(`${baseUrl}/api/state`);
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json();
  assert.equal(state.data.sections[0].cards.length, 2);

  const saveResponse = await fetch(`${baseUrl}/api/save`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({
      fingerprint: state.fingerprint,
      cards: [
        { url: "docs/visible.html", visible: false, status: "진행중", pinned: true },
        { url: "docs/hidden.html", visible: true, status: "상시", pinned: false },
      ],
    }),
  });
  assert.equal(saveResponse.status, 200);
  const saved = await saveResponse.json();
  assert.equal(saved.changed, true);

  const diskData = parseDataSource(await readFile(path.join(root, "data.js"), "utf8"));
  assert.equal(diskData.sections[0].cards[0].share, false);
  assert.equal("share" in diskData.sections[0].cards[1], false);
  assert.equal(diskData.site.updated, "2026-10-13 09:08");
  assert.match(await readFile(path.join(root, "index.html"), "utf8"), /data\.js\?v=202610130908/);
});

test("local settings API rejects foreign origins and stale saves", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-hub-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "data.js"), serializeDataSource(fixture()), "utf8");
  await writeFile(
    path.join(root, "index.html"),
    '<!doctype html><script src="data.js?v=202610120830"></script>',
    "utf8"
  );

  const server = createHubSettingsServer({ root, now: () => "2026-10-13 09:08" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const foreign = await fetch(`${baseUrl}/api/save`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://example.com" },
    body: JSON.stringify({ fingerprint: "stale", cards: [] }),
  });
  assert.equal(foreign.status, 403);

  const stale = await fetch(`${baseUrl}/api/save`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({ fingerprint: "stale", cards: [] }),
  });
  assert.equal(stale.status, 409);
});

test("local settings server serves only existing files from its repository root", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-hub-static-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "data.js"), serializeDataSource(fixture()), "utf8");
  await writeFile(
    path.join(root, "index.html"),
    '<!doctype html><script src="data.js?v=202610120830"></script>',
    "utf8"
  );
  await writeFile(path.join(root, "settings.html"), "<!doctype html><title>Settings</title>", "utf8");

  const server = createHubSettingsServer({ root });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const page = await fetch(`${baseUrl}/settings.html`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(await page.text(), /<title>Settings<\/title>/);
  const missing = await fetch(`${baseUrl}/missing.html`);
  assert.equal(missing.status, 404);
});

test("Git reflection commits only settings files with a bilingual message", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-hub-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "data.js"), "before\n", "utf8");
  await writeFile(path.join(root, "index.html"), "before\n", "utf8");
  await writeFile(path.join(root, "notes.md"), "keep\n", "utf8");
  await execFile("git", ["init", "-q"], { cwd: root });
  await execFile("git", ["config", "user.name", "Dev Hub Test"], { cwd: root });
  await execFile("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
  await execFile("git", ["add", "."], { cwd: root });
  await execFile("git", ["commit", "-qm", "baseline"], { cwd: root });
  await writeFile(path.join(root, "data.js"), "after\n", "utf8");
  await writeFile(path.join(root, "index.html"), "after\n", "utf8");
  await writeFile(path.join(root, "notes.md"), "unrelated\n", "utf8");

  const result = await commitSettingsChanges({ root, validate: async () => {} });
  assert.equal(result.committed, true);
  const { stdout: subject } = await execFile("git", ["log", "-1", "--pretty=%s"], { cwd: root });
  assert.equal(subject.trim(), "Update hub document settings / 허브 문서 설정 갱신");
  const { stdout: committedFiles } = await execFile(
    "git",
    ["show", "--pretty=", "--name-only", "HEAD"],
    { cwd: root }
  );
  assert.deepEqual(committedFiles.trim().split(/\r?\n/).sort(), ["data.js", "index.html"]);
  const { stdout: status } = await execFile("git", ["status", "--short"], { cwd: root });
  assert.match(status, /notes\.md/);
  assert.doesNotMatch(status, /data\.js|index\.html/);
});

test("Git reflection refuses to include existing staged changes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-hub-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "data.js"), "before\n", "utf8");
  await writeFile(path.join(root, "index.html"), "before\n", "utf8");
  await writeFile(path.join(root, "notes.md"), "before\n", "utf8");
  await execFile("git", ["init", "-q"], { cwd: root });
  await execFile("git", ["config", "user.name", "Dev Hub Test"], { cwd: root });
  await execFile("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
  await execFile("git", ["add", "."], { cwd: root });
  await execFile("git", ["commit", "-qm", "baseline"], { cwd: root });
  await writeFile(path.join(root, "notes.md"), "staged\n", "utf8");
  await execFile("git", ["add", "notes.md"], { cwd: root });

  await assert.rejects(
    () => commitSettingsChanges({ root, validate: async () => {} }),
    /staged changes already exist/
  );
});

