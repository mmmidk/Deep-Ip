import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as ResEdit from "resedit";
import { CACHE, ROOT, WORK, readArg, targetFor } from "./targets.mjs";

const run = promisify(execFile);
const MAX_RUNTIME_BYTES = 400 * 1024 * 1024;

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
        if (size > MAX_RUNTIME_BYTES) {
          req.destroy(new Error("runtime exceeds size cap"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(120000, () => req.destroy(new Error("timeout")));
  });
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(from), to);
    } else if (entry.isDirectory()) {
      copyTree(from, to);
    } else {
      fs.copyFileSync(from, to);
      if (process.platform !== "win32") fs.chmodSync(to, fs.statSync(from).mode);
    }
  }
}

async function extract(zip, dest) {
  await fsp.mkdir(dest, { recursive: true });
  const tarFirst = process.platform === "win32" || process.platform === "darwin";
  const first = tarFirst
    ? ["tar", ["-xf", zip, "-C", dest]]
    : ["unzip", ["-q", "-o", zip, "-d", dest]];
  const second = tarFirst
    ? ["unzip", ["-q", "-o", zip, "-d", dest]]
    : ["tar", ["-xf", zip, "-C", dest]];
  try {
    await run(first[0], first[1], { windowsHide: true, timeout: 300000 });
  } catch {
    await run(second[0], second[1], { windowsHide: true, timeout: 300000 });
  }
}

async function runtimeFor(target, workDir) {
  const local = process.env.DEEP_IP_ELECTRON_RUNTIME;
  if (local && fs.existsSync(local)) {
    console.log(`[stage] runtime from ${local}`);
    return local;
  }
  const zip = path.join(CACHE, target.electronZip);
  if (!fs.existsSync(zip)) {
    console.log(`[stage] download ${target.electronUrl}`);
    const body = await get(target.electronUrl);
    if (body.length < 50 * 1024 * 1024) throw new Error("electron runtime under 50MB gate");
    await fsp.writeFile(zip, body);
  }
  const raw = path.join(workDir, "runtime-raw");
  await fsp.rm(raw, { recursive: true, force: true });
  await extract(zip, raw);
  return raw;
}

function appManifest(version) {
  return {
    name: "deep-ip",
    productName: "Deep-Ip",
    version,
    private: true,
    type: "module",
    description: "Standalone Tor egress for deepcode.",
    license: "MIT",
    author: { name: "mmmidk", url: "https://github.com/mmmidk" },
    main: "src/main.js",
  };
}

function stageApp(resources, version) {
  const appDir = path.join(resources, "app");
  fs.rmSync(appDir, { recursive: true, force: true });
  copyTree(path.join(ROOT, "src"), path.join(appDir, "src"));
  fs.writeFileSync(path.join(appDir, "package.json"), `${JSON.stringify(appManifest(version), null, 2)}\n`, "utf8");
  return appDir;
}

function stageAssets(resources) {
  const iconDir = path.join(resources, "icons");
  fs.mkdirSync(iconDir, { recursive: true });
  for (const name of ["icon.png", "icon-256.png", "icon-64.png", "icon.ico", "icon.icns"]) {
    const from = path.join(ROOT, "build", "icon", name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(iconDir, name));
  }
}

async function stageTor(resources, targetName) {
  const torWork = path.join(WORK, targetName, "tor");
  const marker = path.join(torWork, ".bundle-version");
  if (!fs.existsSync(marker)) {
    await run(process.execPath, [path.join(ROOT, "build", "fetch-tor.mjs"), "--target", targetName], {
      stdio: "inherit",
      timeout: 600000,
    });
  }
  const torDir = path.join(resources, "tor");
  fs.rmSync(torDir, { recursive: true, force: true });
  copyTree(torWork, torDir);
  fs.rmSync(path.join(torDir, ".bundle-version"), { force: true });
  const name = process.platform === "win32" ? "tor.exe" : "tor";
  for (const exe of [path.join(torDir, "tor", name), path.join(torDir, "tor", "tor", name)]) {
    if (fs.existsSync(exe)) fs.chmodSync(exe, 0o755);
  }
  return torDir;
}

function stampWindows(exe, version) {
  const ico = path.join(ROOT, "build", "icon", "icon.ico");
  if (!fs.existsSync(exe) || !fs.existsSync(ico)) throw new Error("exe or icon missing for stamp");
  const [maj, min, pat] = version.split(".").map((n) => parseInt(n, 10));
  if (![maj, min, pat].every(Number.isFinite)) throw new Error(`bad version ${version}`);

  const data = fs.readFileSync(exe);
  const nt = ResEdit.NtExecutable.from(data, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(nt);
  const info = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  info.setFileVersion(maj, min, pat, 0);
  info.setProductVersion(maj, min, pat, 0);
  info.removeStringValue({ lang: 1033, codepage: 1200 }, "FileDescription");
  info.setStringValues(
    { lang: 1033, codepage: 1200 },
    {
      FileDescription: "Deep-Ip",
      ProductName: "Deep-Ip",
      CompanyName: "Deep-Ip",
      LegalCopyright: "MIT",
    },
  );
  info.outputToResourceEntries(res.entries);

  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(ico));
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    1,
    1033,
    iconFile.icons.map((icon) => icon.data),
  );

  res.outputResource(nt);
  const tmp = `${exe}.new`;
  fs.writeFileSync(tmp, Buffer.from(nt.generate()));
  fs.renameSync(tmp, exe);
  console.log(`[stage] stamped ${path.basename(exe)} ${version}`);
}

function plistEdit(file, replacements) {
  let text = fs.readFileSync(file, "utf8");
  for (const [key, value] of Object.entries(replacements)) {
    const pattern = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    if (pattern.test(text)) text = text.replace(pattern, `$1${value}$2`);
  }
  fs.writeFileSync(file, text, "utf8");
}

async function main() {
  const targetName = readArg("--target", "win32-x64");
  const target = targetFor(targetName);
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8").replace(/^\uFEFF/, "")).version;
  const workDir = path.join(WORK, targetName);
  const stage = path.join(workDir, "stage");

  await fsp.mkdir(CACHE, { recursive: true });
  await fsp.mkdir(workDir, { recursive: true });
  await fsp.rm(stage, { recursive: true, force: true });
  await fsp.mkdir(stage, { recursive: true });

  const runtime = await runtimeFor(target, workDir);

  let resources;
  if (target.platform === "darwin") {
    const appRoot = path.join(stage, "Deep-Ip.app");
    const source = path.join(runtime, "Electron.app");
    if (!fs.existsSync(source)) throw new Error("runtime has no Electron.app");
    copyTree(source, appRoot);
    const macos = path.join(appRoot, "Contents", "MacOS");
    const exe = path.join(macos, target.exe);
    fs.renameSync(path.join(macos, "Electron"), exe);
    resources = path.join(appRoot, "Contents", "Resources");
    plistEdit(path.join(appRoot, "Contents", "Info.plist"), {
      CFBundleExecutable: target.exe,
      CFBundleIdentifier: "dev.deepip.desktop",
      CFBundleName: "Deep-Ip",
      CFBundleDisplayName: "Deep-Ip",
      CFBundleShortVersionString: version,
      CFBundleVersion: version,
      CFBundleIconFile: "icon.icns",
    });
    stageAssets(resources);
    fs.copyFileSync(path.join(ROOT, "build", "icon", "icon.icns"), path.join(resources, "icon.icns"));
    fs.chmodSync(exe, 0o755);
  } else {
    const appRoot = path.join(stage, "Deep-Ip");
    copyTree(runtime, appRoot);
    const exe = path.join(appRoot, target.exe);
    fs.renameSync(path.join(appRoot, target.platform === "win32" ? "electron.exe" : "electron"), exe);
    fs.rmSync(path.join(appRoot, "resources", "default_app.asar"), { force: true });
    fs.rmSync(path.join(appRoot, "resources", "app.asar"), { force: true });
    resources = path.join(appRoot, "resources");
    stageAssets(resources);
    if (target.platform === "win32") stampWindows(exe, version);
    else fs.chmodSync(exe, 0o755);
  }

  stageApp(resources, version);
  await stageTor(resources, targetName);

  fs.writeFileSync(path.join(stage, ".deep-ip-target"), `${targetName} ${version}\n`, "utf8");
  console.log(`[stage] ${targetName} ready at ${stage}`);
  if (runtime && !process.env.DEEP_IP_ELECTRON_RUNTIME) {
    await fsp.rm(runtime, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[stage] failed: ${error.message}`);
  process.exit(1);
});
