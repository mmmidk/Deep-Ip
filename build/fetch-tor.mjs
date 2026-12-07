// Resolves the current Tor expert bundle per platform, caches it, extracts it
// into build/work/<target>/tor. The dist index is read first so a Tor release
// bump does not 404 the build; the pinned version is the offline fallback.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CACHE, WORK, targetFor, readArg } from "./targets.mjs";

const run = promisify(execFile);
const PINNED = "16.0.3";
const INDEX = "https://dist.torproject.org/torbrowser/";
const MAX_BYTES = 120 * 1024 * 1024;

function get(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith("https:") ? https : http;
    const req = client.get(url, { headers: { "User-Agent": "deep-ip-build" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects > 5) return reject(new Error("too many redirects"));
        return resolve(get(new URL(res.headers.location, url).toString(), redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          req.destroy(new Error("response exceeds size cap"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(60000, () => req.destroy(new Error("timeout")));
  });
}

async function latestVersion() {
  try {
    const body = (await get(INDEX)).toString("utf8");
    const versions = [...body.matchAll(/href="(\d+\.\d+(?:\.\d+)?)\/"/g)]
      .map((m) => m[1])
      .filter((v) => /^\d+\.\d+\.\d+$/.test(v));
    if (!versions.length) return PINNED;
    versions.sort((a, b) => {
      const pa = a.split(".").map(Number);
      const pb = b.split(".").map(Number);
      for (let i = 0; i < 3; i += 1) {
        if (pa[i] !== pb[i]) return pa[i] - pb[i];
      }
      return 0;
    });
    return versions[versions.length - 1];
  } catch {
    return PINNED;
  }
}

function untarGz(buffer, dest) {
  return new Promise((resolve, reject) => {
    const tmp = path.join(CACHE, `.tor-${process.pid}.tar`);
    fs.writeFileSync(tmp, buffer);
    const args = process.platform === "win32" ? ["-xzf", tmp, "-C", dest] : ["-xzf", tmp, "-C", dest];
    execFile("tar", args, { windowsHide: true, timeout: 300000 }, (error, _out, stderr) => {
      fs.rmSync(tmp, { force: true });
      if (error) reject(new Error(stderr?.trim() || error.message));
      else resolve();
    });
  });
}

function findBinary(dir) {
  const names = process.platform === "win32" ? ["tor.exe"] : ["tor"];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findBinary(full);
      if (found) return found;
    } else if (names.includes(entry.name)) {
      return full;
    }
  }
  return null;
}

async function main() {
  const targetName = readArg("--target", "win32-x64");
  const target = targetFor(targetName);
  const workDir = path.join(WORK, targetName);
  const torDir = path.join(workDir, "tor");
  const marker = path.join(torDir, ".bundle-version");

  await fsp.mkdir(CACHE, { recursive: true });
  await fsp.mkdir(workDir, { recursive: true });

  const version = await latestVersion();
  const file = `tor-expert-bundle-${target.torBundle}-${version}.tar.gz`;
  const cachePath = path.join(CACHE, file);

  if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === version) {
    const binary = findBinary(torDir);
    if (binary) {
      console.log(`[tor] cached ${version} -> ${binary}`);
      return;
    }
  }

  if (!fs.existsSync(cachePath)) {
    const url = `${INDEX}${version}/${file}`;
    console.log(`[tor] download ${url}`);
    const body = await get(url);
    if (body.length < 4 * 1024 * 1024) throw new Error("tor bundle under 4MB gate");
    if (body[0] !== 0x1f || body[1] !== 0x8b) throw new Error("tor bundle is not gzip");
    await fsp.writeFile(cachePath, body);
    console.log(`[tor] cached ${(body.length / 1048576).toFixed(1)} MB`);
  }

  await fsp.rm(torDir, { recursive: true, force: true });
  await fsp.mkdir(torDir, { recursive: true });
  await untarGz(await fsp.readFile(cachePath), torDir);
  const binary = findBinary(torDir);
  if (!binary) throw new Error("bundle extracted without a tor binary");
  await fsp.chmod(binary, 0o755).catch(() => {});
  await fsp.writeFile(marker, `${version}\n`);
  console.log(`[tor] ready ${version} -> ${binary}`);
}

main().catch((error) => {
  console.error(`[tor] failed: ${error.message}`);
  process.exit(1);
});
