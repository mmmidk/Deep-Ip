// Archives the staged tree and rewrites release/latest.json. The manifest is
// platform-keyed so one file serves every OS; a single-target build merges into
// whatever the manifest already holds instead of clobbering the other lanes.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { RELEASE, ROOT, WORK, readArg, targetFor } from "./targets.mjs";

function hashFile(file) {
  const hash = createHash("sha256");
  const data = fs.readFileSync(file);
  hash.update(data);
  return hash.digest("hex");
}

function zip(targetName, root, out) {
  fs.rmSync(out, { force: true });
  if (process.platform === "win32") {
    const sevenZip = ["C:\\Program Files\\7-Zip\\7z.exe", "C:\\Program Files (x86)\\7-Zip\\7z.exe"].find((bin) =>
      fs.existsSync(bin),
    );
    if (sevenZip) {
      const result = spawnSync(sevenZip, ["a", "-tzip", "-mx=9", "-mmt=on", out, "."], {
        cwd: root,
        stdio: "inherit",
      });
      if (result.status !== 0) throw new Error(`7z exited ${result.status}`);
      return;
    }
    const result = spawnSync("tar", ["-a", "-c", "-f", out, "."], { cwd: root, stdio: "inherit" });
    if (result.status !== 0) throw new Error(`tar exited ${result.status}`);
    return;
  }
  if (process.platform === "darwin") {
    const result = spawnSync("ditto", ["-c", "-k", "--sequesterRsrc", root, out], { stdio: "inherit" });
    if (result.status !== 0) throw new Error(`ditto exited ${result.status}`);
    return;
  }
  const zipBin = spawnSync("which", ["zip"]).status === 0 ? "zip" : null;
  if (zipBin) {
    const result = spawnSync("zip", ["-r", "-9", "-q", out, ".", "-x", "*.DS_Store"], {
      cwd: root,
      stdio: "inherit",
    });
    if (result.status !== 0) throw new Error(`zip exited ${result.status}`);
    return;
  }
  const result = spawnSync("tar", ["-a", "-c", "-f", out, "."], { cwd: root, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`tar exited ${result.status}`);
}

function main() {
  const targetName = readArg("--target", "win32-x64");
  const target = targetFor(targetName);
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8").replace(/^\uFEFF/, "")).version;
  const stage = path.join(WORK, targetName, "stage");
  if (!fs.existsSync(stage)) throw new Error(`nothing staged for ${targetName} - run package-platform first`);

  fs.mkdirSync(RELEASE, { recursive: true });
  const name = target.archive(version);
  const out = path.join(RELEASE, name);
  zip(targetName, stage, out);

  const size = fs.statSync(out).size;
  if (size < 8 * 1024 * 1024) throw new Error(`archive is ${size} bytes, under the 8MB gate`);
  const sha256 = hashFile(out);

  const manifestPath = path.join(RELEASE, "latest.json");
  let manifest = { version, notes: "", assets: {} };
  if (fs.existsSync(manifestPath)) {
    try {
      const previous = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (previous && typeof previous === "object") manifest = { ...manifest, ...previous };
    } catch {
      // corrupt manifest gets rebuilt
    }
  }
  manifest.version = version;
  manifest.notes = manifest.notes || `Deep-Ip ${version}`;
  manifest.assets = {
    ...(manifest.assets || {}),
    [targetName]: {
      name,
      size,
      sha256,
      url: `https://github.com/mmmidk/deep-ip/releases/download/v${version}/${name}`,
    },
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  console.log(`${name} ${(size / 1048576).toFixed(1)} MB`);
  console.log(`sha256 ${sha256}`);
  console.log(`manifest ${manifestPath} [${Object.keys(manifest.assets).join(", ")}]`);
}

main();
