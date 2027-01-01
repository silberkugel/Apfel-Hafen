// Registry-Tag-Erkennung für Container mit gepinnter Versions-Referenz.
//
// Der Digest-Vergleich desselben Image-Tags kann eine neue Veröffentlichung
// nie erkennen (z. B. ghcr.io/open-webui/open-webui:v0.13.2 bleibt unverändert,
// obwohl v0.13.3 existiert). Diese Module fragt die Tag-Liste der Registry ab
// und ermittelt die neueste höhere Version bzw. den Manifest-Digest.

const GHCR_TOKEN_URL = "https://ghcr.io/token";
const GHCR_API = "https://ghcr.io/v2";
const DOCKER_HUB_API = "https://registry.hub.docker.com/v2/repositories";
const DOCKER_REGISTRY_API = "https://registry-1.docker.io/v2";
const DOCKER_AUTH_URL = "https://auth.docker.io/token";
const MAX_PAGES = 60;
const GHCR_DIGEST_LOOKUPS = 40;
const GHCR_DIGEST_BATCH = 8;
const FETCH_TIMEOUT_MS = 15_000;
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

async function fetchJson(url, headers = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Registry-Antwort ${response.status} für ${new URL(url).host}`);
  return response;
}

/**
 * Zerlegt eine Image-Referenz in Registry, Repository, Tag und Digest.
 * Unbekannte Formate liefern null.
 */
export function parseImageReference(reference) {
  const raw = String(reference || "").trim();
  if (!raw || /\s/.test(raw)) return null;

  const atIndex = raw.lastIndexOf("@");
  const digest = atIndex >= 0 ? raw.slice(atIndex + 1) : null;
  if (digest && !/^[a-z0-9]+:[a-f0-9]{8,}$/i.test(digest)) return null;
  const withoutDigest = digest ? raw.slice(0, atIndex) : raw;

  const slashIndex = withoutDigest.lastIndexOf("/");
  const colonIndex = withoutDigest.lastIndexOf(":");
  let repository = withoutDigest;
  let tag = null;
  if (colonIndex > slashIndex) {
    repository = withoutDigest.slice(0, colonIndex);
    tag = withoutDigest.slice(colonIndex + 1);
  }
  if (!repository) return null;
  const segments = repository.split("/");
  const segmentsValid = segments.every((segment, index) =>
    index === 0 ? /^[a-z0-9._-]+(:[0-9]+)?$/i.test(segment) : /^[a-z0-9._-]+$/i.test(segment));
  if (!segmentsValid) return null;
  if (tag !== null && !/^[a-z0-9._-]{1,128}$/i.test(tag)) return null;

  let registry = "docker.io";
  let path = repository;
  const firstSegment = repository.split("/")[0];
  const looksLikeHost = firstSegment.includes(".") || firstSegment.includes(":") || firstSegment === "localhost";
  if (repository.includes("/") && looksLikeHost) {
    registry = firstSegment.toLowerCase();
    path = repository.slice(firstSegment.length + 1);
  } else if (!repository.includes("/")) {
    path = `library/${repository}`;
  }
  return { registry, repository: path, tag, digest };
}

/** Ersetzt Tag bzw. Digest einer Referenz durch ein neues Tag, Form bleibt erhalten. */
export function withTag(reference, tag) {
  const raw = String(reference || "").trim();
  const base = raw.replace(/@.*/, "").replace(/:[^/:]+$/, "");
  if (!base) return null;
  return `${base}:${tag}`;
}

const VERSION_TAG_RE = /^v?(\d+(?:\.\d+){0,2})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Liefert { major, minor, patch, suffix } für Versions-Tags wie v0.13.2 oder 1.27-cuda, sonst null. */
export function parseVersionTag(tag) {
  const match = String(tag || "").match(VERSION_TAG_RE);
  if (!match) return null;
  const [major, minor, patch] = match[1].split(".").map(Number);
  return { major, minor: minor ?? 0, patch: patch ?? 0, suffix: match[2] || null };
}

export function isVersionTag(tag) {
  return parseVersionTag(tag) !== null;
}

export function compareVersions(a, b) {
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  return 0;
}

/** Anzahl der Versionsbestandteile: "16" → 1, "1.27" → 2, "v0.13.2" → 3. */
function versionPrecision(tag) {
  const match = String(tag || "").match(VERSION_TAG_RE);
  return match ? match[1].split(".").length : 0;
}

/**
 * Findet das höchste Versions-Tag über currentTag in der Tag-Liste.
 * Angeboten werden nur Tags derselben Hauptversion und derselben Genauigkeit:
 * postgres:16 wird nie zu 18 (Datenformat), nginx:1.27 höchstens zu 1.28,
 * aber nie zu einem festen Patch-Stand wie 1.29.1. Sprünge über eine
 * Hauptversion muss der Benutzer bewusst selbst auslösen.
 * Varianten-Suffixe (z. B. -cuda) bleiben erhalten: wird aktuell v0.13.2-cuda
 * gefahren, wird nur v0.13.3-cuda angeboten, nicht das Basis-Image.
 * Bei gleicher Version bleibt der Präfix-Stil des aktuellen Tags erhalten
 * (v0.13.2 → v0.13.3, nicht 0.13.3).
 */
export function findNewerVersion(currentTag, tags) {
  const current = parseVersionTag(currentTag);
  if (!current) return null;
  const currentHasV = String(currentTag).trim().toLowerCase().startsWith("v");
  const currentPrecision = versionPrecision(currentTag);
  let best = null;
  for (const rawTag of tags) {
    const candidate = parseVersionTag(rawTag);
    if (!candidate || candidate.suffix !== current.suffix) continue;
    if (candidate.major !== current.major) continue;
    if (versionPrecision(rawTag) !== currentPrecision) continue;
    if (compareVersions(candidate, current) <= 0) continue;
    if (!best) {
      best = { tag: String(rawTag), version: candidate };
      continue;
    }
    const comparison = compareVersions(candidate, best.version);
    if (comparison > 0) {
      best = { tag: String(rawTag), version: candidate };
    } else if (comparison === 0) {
      const candidateMatchesStyle = String(rawTag).trim().toLowerCase().startsWith("v") === currentHasV;
      const bestMatchesStyle = best.tag.toLowerCase().startsWith("v") === currentHasV;
      if (candidateMatchesStyle && !bestMatchesStyle) best = { tag: String(rawTag), version: candidate };
    }
  }
  return best ? best.tag : null;
}

/**
 * Wählt aus mehreren Tags desselben Images das aussagekräftigste Versions-Tag:
 * höchste Genauigkeit zuerst (0.321.1 vor 0.321), dann ohne Varianten-Suffix,
 * dann das kürzere. Ohne Versions-Tag: null.
 */
export function mostSpecificVersionTag(tags) {
  const rank = (tag) => [-versionPrecision(tag), parseVersionTag(tag).suffix ? 1 : 0, tag.length];
  const ranked = tags.filter(isVersionTag).sort((left, right) => {
    const a = rank(left);
    const b = rank(right);
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  });
  return ranked[0] || null;
}

async function ghcrToken(repository) {
  const response = await fetchJson(`${GHCR_TOKEN_URL}?scope=repository:${repository}:pull`);
  const body = await response.json();
  if (!body.token) throw new Error("Kein Registry-Token für ghcr.io erhalten.");
  return body.token;
}

// Pagination links come from the network — follow them only while they stay on
// the expected registry host, so a rogue "next" cannot redirect us elsewhere.
export function pinnedNextUrl(candidate, expectedHost) {
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate, `https://${expectedHost}`);
    if (parsed.protocol !== "https:" || parsed.hostname !== expectedHost) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function listGhcrTags(repository) {
  const token = await ghcrToken(repository);
  const tags = [];
  let url = `${GHCR_API}/${repository}/tags/list?n=1000`;
  let pages = 0;
  while (url && pages < MAX_PAGES) {
    const response = await fetchJson(url, { Authorization: `Bearer ${token}` });
    const body = await response.json();
    tags.push(...(body.tags || []));
    pages += 1;
    const link = response.headers.get("link") || "";
    const next = link.match(/<([^>]+)>;\s*rel="next"/);
    url = pinnedNextUrl(next ? next[1] : null, "ghcr.io");
  }
  return tags;
}

/** Liefert je Tag { name, digests }: Index-Digest und Digests der Plattformen. */
async function listDockerHubTagEntries(repository) {
  const entries = [];
  let url = `${DOCKER_HUB_API}/${repository}/tags?page_size=100`;
  let pages = 0;
  while (url && pages < MAX_PAGES) {
    const response = await fetchJson(url);
    const body = await response.json();
    entries.push(...(body.results || []).map((entry) => ({
      name: entry.name,
      digests: [entry.digest, ...(entry.images || []).map((image) => image.digest)].filter(Boolean),
    })));
    pages += 1;
    url = pinnedNextUrl(body.next || null, "registry.hub.docker.com");
  }
  return entries;
}

async function listDockerHubTags(repository) {
  return (await listDockerHubTagEntries(repository)).map((entry) => entry.name);
}

/**
 * Liefert die vollständige Tag-Liste der Registry oder null, wenn die
 * Registry nicht unterstützt wird (z. B. private oder lokale Registry).
 */
export async function listRegistryTags(reference) {
  const parsed = parseImageReference(reference);
  if (!parsed) return null;
  if (parsed.registry === "ghcr.io") return listGhcrTags(parsed.repository);
  if (parsed.registry === "docker.io") return listDockerHubTags(parsed.repository);
  return null;
}

/**
 * ghcr.io nennt in der Tag-Liste keine Digests. Deshalb werden nur die
 * höchsten Versions-Tags einzeln abgefragt; ältere Stände bleiben unbekannt.
 */
async function ghcrTagForDigest(repository, digest, tags) {
  const candidates = tags
    .filter((tag) => versionPrecision(tag) === 3)
    .sort((left, right) => compareVersions(parseVersionTag(right), parseVersionTag(left)))
    .slice(0, GHCR_DIGEST_LOOKUPS);
  if (!candidates.length) return null;
  const token = await ghcrToken(repository);
  for (let start = 0; start < candidates.length; start += GHCR_DIGEST_BATCH) {
    const batch = candidates.slice(start, start + GHCR_DIGEST_BATCH);
    const digests = await Promise.all(batch.map((tag) => ghcrManifestDigest(repository, tag, token).catch(() => null)));
    const match = mostSpecificVersionTag(batch.filter((_, index) => digests[index] === digest));
    if (match) return match;
  }
  return null;
}

/**
 * Sucht eine neuere Veröffentlichung derselben Hauptversion. Bei reinen
 * Digest-Referenzen (name@sha256:…) wird zuerst das Versions-Tag ermittelt,
 * das in der Registry auf genau diesen Digest zeigt; geraten wird nie.
 * Ergebnis: { image, currentTag } – image ist null ohne neuere Version,
 * currentTag ist null, wenn die laufende Version unbekannt ist.
 * Registry-Fehler werden an den Aufrufer weitergegeben.
 */
export async function findVersionUpdate(reference) {
  const unknown = { image: null, currentTag: null };
  const parsed = parseImageReference(reference);
  if (!parsed) return unknown;
  let currentTag = isVersionTag(parsed.tag) ? parsed.tag : null;
  let tags;
  if (currentTag) {
    tags = await listRegistryTags(reference);
  } else if (!parsed.tag && parsed.digest && parsed.registry === "docker.io") {
    const entries = await listDockerHubTagEntries(parsed.repository);
    tags = entries.map((entry) => entry.name);
    currentTag = mostSpecificVersionTag(entries.filter((entry) => entry.digests.includes(parsed.digest)).map((entry) => entry.name));
  } else if (!parsed.tag && parsed.digest && parsed.registry === "ghcr.io") {
    tags = await listGhcrTags(parsed.repository);
    currentTag = await ghcrTagForDigest(parsed.repository, parsed.digest, tags);
  }
  if (!currentTag) return unknown;
  const newerTag = findNewerVersion(currentTag, tags || []);
  return { image: newerTag ? withTag(reference, newerTag) : null, currentTag };
}

async function ghcrManifestDigest(repository, tag, token) {
  const response = await fetch(`${GHCR_API}/${repository}/manifests/${tag}`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  return response.ok ? response.headers.get("docker-content-digest") : null;
}

/**
 * Liefert den Manifest-Digest eines Tags direkt aus der Registry,
 * ohne das Image herunterzuladen. Unbekannte Registry oder Tag: null.
 */
export async function registryManifestDigest(reference) {
  const parsed = parseImageReference(reference);
  if (!parsed || !parsed.tag) return null;
  try {
    if (parsed.registry === "ghcr.io") {
      const token = await ghcrToken(parsed.repository);
      return await ghcrManifestDigest(parsed.repository, parsed.tag, token);
    }
    if (parsed.registry === "docker.io") {
      const tokenResponse = await fetchJson(`${DOCKER_AUTH_URL}?service=registry.docker.io&scope=repository:${parsed.repository}:pull`);
      const token = (await tokenResponse.json()).token;
      if (!token) return null;
      const response = await fetch(`${DOCKER_REGISTRY_API}/${parsed.repository}/manifests/${parsed.tag}`, {
        method: "HEAD",
        headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      return response.headers.get("docker-content-digest");
    }
  } catch {
    return null;
  }
  return null;
}
