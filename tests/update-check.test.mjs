import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { dockerHubSearchInput, isDigestOnlyReference, isLocalImageReference, shouldPullImage, updateCheckResult } from "../lib/image-policy.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("recognizes local image references without requesting a registry pull", () => {
  assert.equal(isLocalImageReference("local/resilio-sync:3.1.2.1076"), true);
  assert.equal(isLocalImageReference(" LOCAL/example:1 "), true);
  assert.equal(shouldPullImage("local/resilio-sync:3.1.2.1076"), false);
});

test("keeps registry pulls enabled for public images", () => {
  assert.equal(isLocalImageReference("docker.io/library/nginx:latest"), false);
  assert.equal(shouldPullImage("docker.io/library/nginx:latest"), true);
  assert.equal(shouldPullImage("ghcr.io/example/app:latest"), true);
});

test("normalizes full Docker Hub references for search", () => {
  assert.deepEqual(dockerHubSearchInput("docker.io/nousresearch/hermes-agent:latest"), {
    query: "nousresearch/hermes-agent",
    directReference: {
      source: "dockerhub",
      name: "nousresearch/hermes-agent",
      reference: "docker.io/nousresearch/hermes-agent:latest",
      description: "Direkte Image-Referenz",
      official: false,
      direct: true,
      version: "latest",
      releasedAt: null,
      pulls: 0,
      stars: 0,
    },
  });
  assert.equal(dockerHubSearchInput("https://docker.io/library/nginx:1.27")?.directReference?.reference, "docker.io/library/nginx:1.27");
  assert.equal(dockerHubSearchInput("invalid image"), null);
});

test("reports an unchanged local image with a visible local-image message", () => {
  assert.deepEqual(updateCheckResult("local/resilio-sync:3.1.2.1076", "sha256:same", "sha256:same"), {
    available: false,
    message: "Lokales Image ist aktuell. Für lokale Images ist kein Registry-Update verfügbar.",
  });
});

test("reports an unchanged public image without offering replacement", () => {
  assert.deepEqual(updateCheckResult("docker.io/library/nginx:latest", "sha256:same", "sha256:same"), {
    available: false,
    message: "Kein Image-Update verfügbar.",
  });
});

test("reports changed digests as available for local and public images", () => {
  for (const reference of ["local/resilio-sync:3.1.2.1076", "docker.io/library/nginx:latest"]) {
    assert.deepEqual(updateCheckResult(reference, "sha256:old", "sha256:new"), {
      available: true,
      message: "Image-Update ist verfügbar.",
    });
  }
});

test("the frontend displays the update-check response message", async () => {
  const source = await readFile(join(root, "src/main.jsx"), "utf8");
  assert.match(source, /setNotice\(data\.message \|\| "OK"\)/);
});

test("distinguishes digest-only references from tagged ones", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  assert.equal(isDigestOnlyReference(`docker.io/evcc/evcc@${digest}`), true);
  assert.equal(isDigestOnlyReference(`localhost:5000/app@${digest}`), true);
  assert.equal(isDigestOnlyReference(`docker.io/evcc/evcc:0.321.1@${digest}`), false);
  assert.equal(isDigestOnlyReference("docker.io/evcc/evcc:0.321.1"), false);
});

test("the update check says so when a digest's version is unknown", async () => {
  const source = await readFile(join(root, "server.mjs"), "utf8");
  assert.match(source, /!versionUpdate\.currentTag && shouldPullImage\(selected\.image\) && isDigestOnlyReference\(selected\.image\)\) check = \{ \.\.\.check, message: UNKNOWN_DIGEST_VERSION_MESSAGE \}/);
  assert.match(source, /\[UNKNOWN_DIGEST_VERSION_MESSAGE, "/);
});
