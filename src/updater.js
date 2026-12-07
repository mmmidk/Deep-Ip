// Portable-zip updater. Same feed contract as deepcode: latest.json at the
// release, sha256 checked before anything is extracted, directory swap on
// relaunch. Deep-Ip replaces its own install folder; user data is untouched.
import { app } from "electron";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const REPO = "mmmidk/deep-ip";
const FEED = `https://github.com/${REPO}/releases/latest/download/latest.json`;
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const MAX_ARCHIVE = 900 * 1024 * 1024;

export const updateState = {
  status: "idle",
  version: null,
  current: app.getVersion(),
  progress: 0,
  error: null,
  ready: false,
};

let pending = null;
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

// Primary feed is the published latest.json, platform-keyed. The GitHub API is
// the fallback: it names the assets but carries no hash, so the manifest asset
// is fetched separately for the digest.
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
    sha256: String(entry.sha256 || "").toLowerCase(),
    size: Number(entry.size || 0),
    notes: String(raw.notes || ""),
  };
}

async function fromRelease(raw) {
  const version = String(raw.tag_name || "").replace(/^v/i, "");
  if (!version) throw new Error("release has no version");
  const name = assetName(version);
  const assets = Array.isArray(raw.assets) ? raw.assets : [];
  const zip = assets.find((item) => item.name === name);
  if (!zip) throw new Error(`release has no ${name}`);
  const manifest = assets.find((item) => item.name === "latest.json");
  const feed = {
    version,
    asset: name,
    url: zip.browser_download_url,
    sha256: "",
    size: Number(zip.size || 0),
    notes: String(raw.body || ""),
  };
  if (manifest?.browser_download_url) {
    const published = await fetchJson(manifest.browser_download_url);
    const entry = published.assets && published.assets[PLATFORM_KEY];
    if (entry?.sha256) {
      feed.sha256 = String(entry.sha256).toLowerCase();
      feed.size = Number(entry.size || feed.size);
    }
  }
  return feed;
}

async function resolveFeed() {
  try {
    return fromManifest(await fetchJson(FEED));
  } catch (error) {
    logLine(`primary feed failed: ${error.message}`);
    return fromRelease(await fetchJson(API));
  }
}

async function hashFile(file) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolve);
    stream.on("error", reject);
  });
  return hash.digest("hex");
}

async function download(url, target) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20 * 60 * 1000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { Accept: "application/octet-stream", "User-Agent": `deep-ip/${app.getVersion()}` },
    });
    if (!res.ok || !res.body) throw new Error(`asset HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length") || 0);
    if (total > MAX_ARCHIVE) throw new Error("asset exceeds size cap");
    const handle = await fsp.open(target, "w");
    let written = 0;
    try {
      for await (const chunk of res.body) {
        written += chunk.length;
        if (total > 0) emit({ progress: Math.min(99, Math.round((written / total) * 100)) });
        await handle.write(chunk);
      }
    } finally {
      await handle.close();
    }
    return written;
  } finally {
    clearTimeout(timer);
  }
}

function untar(file, dir) {
  return new Promise((resolve, reject) => {
    const args = process.platform === "win32" ? ["-xf", file, "-C", dir] : ["-xf", file, "-C", dir];
    spawn("tar", args, { windowsHide: true, stdio: "ignore" })
      .on("error", reject)
      .on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}`))));
  });
}

function installRoot() {
  return path.dirname(process.execPath);
}

function swapScript() {
  if (process.platform === "win32") {
    return `param([int]$TargetPid,[string]$Install,[string]$Stage,[string]$Exe,[string]$LogPath)
$ErrorActionPreference = 'Stop'
function Note([string]$m) { try { Add-Content -LiteralPath $LogPath -Value ("{0} {1}" -f (Get-Date).ToString('o'), $m) } catch {} }
try {
  for ($i = 0; $i -lt 240; $i++) {
    if (-not (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 250
  }
  Start-Sleep -Milliseconds 700
  $parent = Split-Path -Parent $Install
  $old = Join-Path $parent ('.deep-ip-old-' + (Get-Date -Format 'yyyyMMddHHmmss'))
  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }
  Rename-Item -LiteralPath $Install -NewName (Split-Path -Leaf $old)
  Rename-Item -LiteralPath $Stage -NewName (Split-Path -Leaf $Install)
  Start-Process -FilePath (Join-Path $Install (Split-Path -Leaf $Exe)) -WorkingDirectory $Install
  Note "swapped"
  Start-Sleep -Milliseconds 1500
  for ($i = 0; $i -lt 12; $i++) {
    Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath $old)) { break }
    Start-Sleep -Milliseconds 500
  }
  if (Test-Path -LiteralPath $old) { cmd.exe /d /c rmdir /s /q "$old" }
  Get-ChildItem -LiteralPath $parent -Filter '.deep-ip-staging-*' -Directory -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
} catch {
  Note ("swap failed: " + $_.Exception.Message)
  try { Start-Process -FilePath $Exe -WorkingDirectory $Install } catch {}
}
`;
  }
  return `#!/bin/sh
TARGET_PID="$1"; INSTALL="$2"; STAGE="$3"; EXE="$4"; LOG="$5"
while kill -0 "$TARGET_PID" 2>/dev/null; do sleep 0.25; done
sleep 0.7
PARENT=$(dirname "$INSTALL")
OLD="$PARENT/.deep-ip-old-$(date +%Y%m%d%H%M%S)"
rm -rf "$OLD"
mv "$INSTALL" "$OLD" || exit 1
mv "$STAGE" "$INSTALL" || { mv "$OLD" "$INSTALL"; exit 1; }
chmod +x "$INSTALL/$EXE" 2>/dev/null
nohup "$INSTALL/$EXE" >/dev/null 2>&1 &
sleep 1.5
rm -rf "$OLD"
`;
}

export async function checkForUpdates({ manual = false } = {}) {
  if (manual) emit({ status: "checking", error: null });
  try {
    const feed = await resolveFeed();
    emit({ current: app.getVersion(), checkedAt: Date.now() });
    if (!isNewer(feed.version, app.getVersion())) {
      emit({ status: "current", version: null, error: null });
      return { ok: true, update: false, current: app.getVersion() };
    }
    emit({ status: "available", version: feed.version, notes: feed.notes, error: null });
    return { ok: true, update: true, version: feed.version, notes: feed.notes };
  } catch (error) {
    logLine(`check failed: ${error.message}`);
    emit({ status: "error", error: error.message });
    return { ok: false, error: error.message };
  }
}

export async function installUpdate() {
  try {
    const feed = await resolveFeed();
    if (!isNewer(feed.version, app.getVersion())) {
      emit({ status: "current" });
      return { ok: false, error: "already current" };
    }
    if (!feed.url) feed.url = `https://github.com/${REPO}/releases/download/v${feed.version}/${feed.asset}`;
    const archive = path.join(app.getPath("userData"), `Deep-Ip-${feed.version}.zip`);
    emit({ status: "downloading", progress: 0, version: feed.version, error: null });
    const written = await download(feed.url, archive);
    if (written < 1_000_000) throw new Error("archive is too small");
    if (feed.size > 0 && written !== feed.size) throw new Error(`size mismatch ${written}/${feed.size}`);

    emit({ status: "verifying" });
    if (!/^[a-f0-9]{64}$/.test(feed.sha256)) throw new Error("feed has no sha256");
    const digest = await hashFile(archive);
    if (digest !== feed.sha256) throw new Error("sha256 mismatch");
    logLine(`sha256 ok ${digest}`);

    emit({ status: "extracting" });
    const install = installRoot();
    const stage = path.join(path.dirname(install), `.deep-ip-staging-${feed.version}`);
    await fsp.rm(stage, { recursive: true, force: true });
    await fsp.mkdir(stage, { recursive: true });
    await untar(archive, stage);

    // zips may nest a single folder; promote its contents
    const entries = await fsp.readdir(stage);
    if (entries.length === 1) {
      const nested = path.join(stage, entries[0]);
      const stat = await fsp.stat(nested);
      if (stat.isDirectory()) {
        const inner = path.join(stage, ".inner");
        await fsp.rename(nested, inner);
        await fsp.rm(stage, { recursive: true, force: true });
        await fsp.rename(inner, stage);
      }
    }

    const exe = path.join(stage, path.basename(process.execPath));
    if (!fs.existsSync(exe)) throw new Error("archive has no executable");

    const script = path.join(app.getPath("userData"), process.platform === "win32" ? "apply-update.ps1" : "apply-update.sh");
    await fsp.writeFile(script, swapScript(), "utf8");
    if (process.platform !== "win32") await fsp.chmod(script, 0o755);

    pending = { install, stage, exe, script };
    emit({ status: "ready", ready: true, version: feed.version });
    return { ok: true, ready: true, version: feed.version };
  } catch (error) {
    logLine(`install failed: ${error.message}`);
    emit({ status: "error", error: error.message });
    return { ok: false, error: error.message };
  }
}

export function applyAndQuit() {
  if (!pending) return false;
  const { install, stage, exe, script } = pending;
  const args =
    process.platform === "win32"
      ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
         "-File", script, "-TargetPid", String(process.pid), "-Install", install,
         "-Stage", stage, "-Exe", exe, "-LogPath", path.join(app.getPath("userData"), "update.log")]
      : [script, String(process.pid), install, stage, exe, path.join(app.getPath("userData"), "update.log")];

  const child =
    process.platform === "win32"
      ? spawn("powershell.exe", args, { detached: true, stdio: "ignore", windowsHide: true })
      : spawn("sh", args, { detached: true, stdio: "ignore" });
  child.unref();
  setTimeout(() => app.exit(0), 250);
  return true;
}

export function startUpdateLoop() {
  clearInterval(checkTimer);
  setTimeout(() => checkForUpdates().catch(() => {}), 45_000);
  checkTimer = setInterval(() => checkForUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
}

export function openReleasePage() {
  return `https://github.com/${REPO}/releases/latest`;
}
