import test from "node:test";
import assert from "node:assert/strict";
import {
  compareVersions,
  findNewerVersion,
  findVersionUpdate,
  isVersionTag,
  mostSpecificVersionTag,
  parseImageReference,
  parseVersionTag,
  withTag,
} from "../lib/registry-tags.mjs";

const DIGEST = "sha256:" + "a1b2c3d4".repeat(8);

test("parses registry, repository and tag from image references", () => {
  assert.deepEqual(parseImageReference("ghcr.io/open-webui/open-webui:v0.13.2"), {
    registry: "ghcr.io",
    repository: "open-webui/open-webui",
    tag: "v0.13.2",
    digest: null,
  });
  assert.deepEqual(parseImageReference("nginx:1.27"), {
    registry: "docker.io",
    repository: "library/nginx",
    tag: "1.27",
    digest: null,
  });
  assert.deepEqual(parseImageReference("docker.io/library/nginx"), {
    registry: "docker.io",
    repository: "library/nginx",
    tag: null,
    digest: null,
  });
  assert.deepEqual(parseImageReference(`ghcr.io/open-webui/open-webui@${DIGEST}`), {
    registry: "ghcr.io",
    repository: "open-webui/open-webui",
    tag: null,
    digest: DIGEST,
  });
  assert.deepEqual(parseImageReference("localhost:5000/team/app:2.1.0"), {
    registry: "localhost:5000",
    repository: "team/app",
    tag: "2.1.0",
    digest: null,
  });
  assert.equal(parseImageReference("invalid image"), null);
  assert.equal(parseImageReference("docker.io/nginx@not-a-digest"), null);
  assert.equal(parseImageReference(""), null);
});

test("replaces only the tag and keeps the original reference form", () => {
  assert.equal(withTag("ghcr.io/open-webui/open-webui:v0.13.2", "v0.13.3"), "ghcr.io/open-webui/open-webui:v0.13.3");
  assert.equal(withTag(`ghcr.io/open-webui/open-webui@${DIGEST}`, "v0.13.3"), "ghcr.io/open-webui/open-webui:v0.13.3");
  assert.equal(withTag("nginx:1.27", "1.28"), "nginx:1.28");
  assert.equal(withTag("nginx", "1.28"), "nginx:1.28");
  assert.equal(withTag("", "1.0"), null);
});

test("recognizes version tags and ignores moving tags", () => {
  assert.equal(isVersionTag("v0.13.2"), true);
  assert.equal(isVersionTag("1.27"), true);
  assert.equal(isVersionTag("v0.13.2-cuda"), true);
  assert.equal(isVersionTag("2026.11.14"), true);
  assert.equal(isVersionTag("latest"), false);
  assert.equal(isVersionTag("main"), false);
  assert.equal(isVersionTag("dev-20261114"), false);
  assert.deepEqual(parseVersionTag("v0.13.2"), { major: 0, minor: 13, patch: 2, suffix: null });
  assert.equal(parseVersionTag("v0.13.2-cuda").suffix, "cuda");
  assert.equal(parseVersionTag("latest"), null);
});

test("compares versions numerically, not lexically", () => {
  const v = (tag) => parseVersionTag(tag);
  assert.ok(compareVersions(v("v0.13.10"), v("v0.13.9")) > 0);
  assert.ok(compareVersions(v("v0.9.0"), v("v0.13.0")) < 0);
  assert.equal(compareVersions(v("v1.2.3"), v("1.2.3")), 0);
});

test("finds the newest version above the current one", () => {
  const tags = [
    "main",
    "latest",
    "v0.12.9",
    "v0.13.0",
    "v0.13.1",
    "v0.13.2",
    "v0.13.2-cuda",
    "v0.13.3",
    "v0.13.3-cuda",
    "v0.13.3-slim",
  ];
  assert.equal(findNewerVersion("v0.13.2", tags), "v0.13.3");
  assert.equal(findNewerVersion("v0.13.3", tags), null);
  assert.equal(findNewerVersion("v0.12.9", tags), "v0.13.3");
  assert.equal(findNewerVersion("latest", tags), null);
});

test("keeps the variant suffix when finding newer versions", () => {
  const tags = ["v0.13.2-cuda", "v0.13.3", "v0.13.3-cuda", "v0.13.3-cuda126"];
  assert.equal(findNewerVersion("v0.13.2-cuda", tags), "v0.13.3-cuda");
  assert.equal(findNewerVersion("v0.13.2-cuda126", ["v0.13.2-cuda126", "v0.13.3-cuda126"]), "v0.13.3-cuda126");
});

test("keeps the v-prefix style of the current tag", () => {
  const tags = ["0.13.3", "v0.13.3", "0.13.2", "v0.13.2"];
  assert.equal(findNewerVersion("v0.13.2", tags), "v0.13.3");
  assert.equal(findNewerVersion("0.13.2", tags), "0.13.3");
});

test("never jumps across major versions", () => {
  assert.equal(findNewerVersion("16", ["16", "16.4", "17", "17.2", "18", "18.1-alpine"]), null);
  assert.equal(findNewerVersion("20", ["20", "20.18.0", "22", "24", "25-alpine"]), null);
  assert.equal(findNewerVersion("v1.9.4", ["v1.9.4", "v1.10.0", "v2.0.0"]), "v1.10.0");
  assert.equal(findNewerVersion("2024.10.1", ["2024.10.1", "2024.12.0", "2025.1.0", "20250101"]), "2024.12.0");
});

test("keeps the precision of floating version tags", () => {
  const tags = ["1.27", "1.27.3", "1.28", "1.28.0", "1.29.1", "2.0", "mainline"];
  assert.equal(findNewerVersion("1.27", tags), "1.28");
  assert.equal(findNewerVersion("1.27.3", tags), "1.29.1");
  assert.equal(findNewerVersion("16", ["16", "16.4"]), null);
});

const digestOf = (character) => `sha256:${character.repeat(64)}`;

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => handler(new URL(url), options);
  try { return await run(); } finally { globalThis.fetch = original; }
}

const dockerHub = (pages) => (url) => {
  const page = Number(url.searchParams.get("page") || 1);
  const next = page < pages.length ? `https://registry.hub.docker.com${url.pathname}?page=${page + 1}&page_size=100` : null;
  return Response.json({ results: pages[page - 1], next });
};

test("picks the most specific version tag for a digest", () => {
  assert.equal(mostSpecificVersionTag(["latest", "0", "0.321", "0.321.1"]), "0.321.1");
  assert.equal(mostSpecificVersionTag(["1.2.3-bookworm", "1.2.3"]), "1.2.3");
  assert.equal(mostSpecificVersionTag(["latest", "nightly"]), null);
});

test("resolves digest-only Docker Hub references to their version before searching", async () => {
  const hub = dockerHub([
    [{ name: "latest", digest: digestOf("b") }, { name: "0.322.0", digest: digestOf("b") }, { name: "1.0.0", digest: digestOf("c") }],
    [{ name: "0.321.1", digest: digestOf("a"), images: [{ digest: digestOf("d") }] }],
  ]);
  const expected = { image: "docker.io/evcc/evcc:0.322.0", currentTag: "0.321.1" };
  await withFetch(hub, async () => {
    assert.deepEqual(await findVersionUpdate(`docker.io/evcc/evcc@${digestOf("a")}`), expected);
    assert.deepEqual(await findVersionUpdate(`docker.io/evcc/evcc@${digestOf("d")}`), expected, "Plattform-Digest");
    assert.deepEqual(await findVersionUpdate("docker.io/evcc/evcc:0.321.1"), expected);
    assert.deepEqual(await findVersionUpdate(`docker.io/evcc/evcc@${digestOf("b")}`), { image: null, currentTag: "0.322.0" });
  });
});

test("never guesses a version for unknown digests or moving tags", async () => {
  await withFetch(dockerHub([[{ name: "latest", digest: digestOf("a") }, { name: "0.322.0", digest: digestOf("b") }]]), async () => {
    const unknown = { image: null, currentTag: null };
    assert.deepEqual(await findVersionUpdate(`docker.io/evcc/evcc@${digestOf("a")}`), unknown);
    assert.deepEqual(await findVersionUpdate(`docker.io/evcc/evcc@${digestOf("f")}`), unknown);
    assert.deepEqual(await findVersionUpdate("docker.io/evcc/evcc:latest"), unknown);
    assert.deepEqual(await findVersionUpdate(`registry.example.com/app@${digestOf("a")}`), unknown);
  });
});

test("resolves digest-only ghcr.io references with a bounded number of lookups", async () => {
  const tags = ["main", "v0.13", ...Array.from({ length: 100 }, (_, patch) => `v0.13.${patch}`)];
  let lookups = 0;
  const ghcr = (url, options) => {
    if (url.pathname === "/token") return Response.json({ token: "t" });
    if (url.pathname.endsWith("/tags/list")) return Response.json({ tags });
    assert.equal(options.method, "HEAD");
    lookups += 1;
    const digest = url.pathname.endsWith("/v0.13.97") ? digestOf("a") : digestOf("b");
    return new Response(null, { headers: { "docker-content-digest": digest } });
  };
  await withFetch(ghcr, async () => {
    assert.deepEqual(await findVersionUpdate(`ghcr.io/team/app@${digestOf("a")}`), { image: "ghcr.io/team/app:v0.13.99", currentTag: "v0.13.97" });
    assert.equal(lookups, 8);
    lookups = 0;
    assert.deepEqual(await findVersionUpdate(`ghcr.io/team/app@${digestOf("f")}`), { image: null, currentTag: null });
    assert.equal(lookups, 40);
  });
});
