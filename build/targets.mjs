import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const ELECTRON_VERSION = "44.9.1";

export const TARGETS = {
  "win32-x64": {
    platform: "win32",
    arch: "x64",
    torBundle: "windows-x86_64",
    electronZip: `electron-v${ELECTRON_VERSION}-win32-x64.zip`,
    electronUrl: `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-win32-x64.zip`,
    exe: "deep-ip.exe",
    archive: (version) => `Deep-Ip-${version}-win-x64.zip`,
  },
  "darwin-arm64": {
    platform: "darwin",
    arch: "arm64",
    torBundle: "macos-aarch64",
    electronZip: `electron-v${ELECTRON_VERSION}-darwin-arm64.zip`,
    electronUrl: `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-darwin-arm64.zip`,
    exe: "deep-ip",
    archive: (version) => `Deep-Ip-${version}-mac-arm64.zip`,
  },
  "darwin-x64": {
    platform: "darwin",
    arch: "x64",
    torBundle: "macos-x86_64",
    electronZip: `electron-v${ELECTRON_VERSION}-darwin-x64.zip`,
    electronUrl: `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-darwin-x64.zip`,
    exe: "deep-ip",
    archive: (version) => `Deep-Ip-${version}-mac-x64.zip`,
  },
  "linux-x64": {
    platform: "linux",
    arch: "x64",
    torBundle: "linux-x86_64",
    electronZip: `electron-v${ELECTRON_VERSION}-linux-x64.zip`,
    electronUrl: `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-linux-x64.zip`,
    exe: "deep-ip",
    archive: (version) => `Deep-Ip-${version}-linux-x64.zip`,
  },
};

export function targetFor(name) {
  const target = TARGETS[name];
  if (!target) {
    throw new Error(`unknown target: ${name}. known: ${Object.keys(TARGETS).join(", ")}`);
  }
  return target;
}

export function readArg(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index === -1 || index === process.argv.length - 1) return fallback;
  return process.argv[index + 1];
}

export const CACHE = path.join(ROOT, "build", "cache");
export const WORK = path.join(ROOT, "build", "work");
export const RELEASE = path.join(ROOT, "release");
