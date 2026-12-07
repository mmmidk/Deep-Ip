import { app } from "electron";
import fsp from "node:fs/promises";
import path from "node:path";

const REPO = "mmmidk/deep-ip";
const FEED = `https://github.com/${REPO}/releases/latest/download/latest.json`;
const API = `https://api.github.com/repos/${REPO}/releases/latest`;

export const updateState = {
  status: "idle",
  version: null,
  current: app.getVersion(),
  error: null,
};

let onEvent = () => {};
let checkTimer = null;

export function bindUpdater(handler) {
  onEvent = handler;
}

function emit(patch) {
  Object.assign(updateState, patch);
  onEvent({ ...updateState });
}

function logLine(line) {
  const file = path.join(app.getPath("userData"), "update.log");
  fsp.appendFile(file, `${new Date().toISOString()} ${line}\n`).catch(() => {});
}

function parseVersion(value) {
  return String(value).replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
}

function isNewer(candidate, current) {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return false;
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { Accept: "application/json", "User-Agent": `deep-ip/${app.getVersion()}` },
    });
    if (!res.ok) throw new Error(`feed HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const PLATFORM_KEY =
  process.platform === "win32"
    ? "win32-x64"
    : process.platform === "darwin"
      ? `darwin-${process.arch === "arm64" ? "arm64" : "x64"}`
      : "linux-x64";

function assetName(version) {
  if (PLATFORM_KEY === "win32-x64") return `Deep-Ip-${version}-win-x64.zip`;
  if (PLATFORM_KEY === "darwin-arm64") return `Deep-Ip-${version}-mac-arm64.zip`;
  if (PLATFORM_KEY === "darwin-x64") return `Deep-Ip-${version}-mac-x64.zip`;
  return `Deep-Ip-${version}-linux-x64.zip`;
}

function releaseUrl(version, name) {
  return `https://github.com/${REPO}/releases/download/v${version}/${name}`;
}

function fromManifest(raw) {
  const version = String(raw.version || "").replace(/^v/i, "");
  if (!version) throw new Error("feed has no version");
  const entry = raw.assets && raw.assets[PLATFORM_KEY];
  if (!entry) throw new Error(`feed has no ${PLATFORM_KEY} asset`);
  const name = String(entry.name || assetName(version));
  return {
    version,
    asset: name,
    url: String(entry.url || releaseUrl(version, name)),
  };
}

async function fromRelease(raw) {
  const version = String(raw.tag_name || "").replace(/^v/i, "");
  if (!version) throw new Error("release has no version");
  const name = assetName(version);
  const assets = Array.isArray(raw.assets) ? raw.assets : [];
  const zip = assets.find((item) => item.name === name);
  if (!zip) throw new Error(`release has no ${name}`);
  return { version, asset: name, url: zip.browser_download_url };
}

async function resolveFeed() {
  try {
    return fromManifest(await fetchJson(FEED));
  } catch (error) {
    logLine(`primary feed failed: ${error.message}`);
    return fromRelease(await fetchJson(API));
  }
}

export async function checkForUpdates() {
  try {
    const feed = await resolveFeed();
    emit({ current: app.getVersion(), checkedAt: Date.now() });
    if (!isNewer(feed.version, app.getVersion())) {
      emit({ status: "current", version: null, error: null });
      return { ok: true, update: false, current: app.getVersion() };
    }
    logLine(`update available ${feed.version} -> ${feed.url}`);
    emit({ status: "available", version: feed.version, url: feed.url, error: null });
    return { ok: true, update: true, version: feed.version, url: feed.url };
  } catch (error) {
    logLine(`check failed: ${error.message}`);
    emit({ status: "error", error: error.message });
    return { ok: false, error: error.message };
  }
}

export function startUpdateLoop() {
  clearInterval(checkTimer);
  setTimeout(() => checkForUpdates().catch(() => {}), 45_000);
  checkTimer = setInterval(() => checkForUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
}
