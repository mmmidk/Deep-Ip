import { app, BrowserWindow, Menu, Tray, clipboard, ipcMain, nativeImage, shell } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TorController } from "./tor.js";
import { WarpLane, WARP_PROXY_PORT } from "./warp.js";
import {
  applyAndQuit,
  bindUpdater,
  checkForUpdates,
  installUpdate,
  openReleasePage,
  startUpdateLoop,
  updateState,
} from "./updater.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESOURCES = app.isPackaged ? process.resourcesPath : path.join(HERE, "..", "build", "work", "win32-x64");

app.setName("Deep-Ip");
const USER_DATA = path.join(app.getPath("appData"), "Deep-Ip");
app.setPath("userData", USER_DATA);

const CONTROL_PORT = 8090;
const CONTROL_HOST = "127.0.0.1";

let window = null;
let tray = null;
let tor = null;
let warp = null;
let controlServer = null;
let quitting = false;
let config = { launchAtLogin: false, keepInTray: true };
let endpoint = { token: crypto.randomBytes(24).toString("hex"), port: CONTROL_PORT };
let pushTimer = null;

const configPath = () => path.join(USER_DATA, "config.json");
const endpointPath = () => path.join(USER_DATA, "endpoint.json");
const sharedEndpointPath = () => path.join(os.homedir(), ".deep-ip", "endpoint.json");

async function loadConfig() {
  try {
    const raw = JSON.parse(await fsp.readFile(configPath(), "utf8"));
    config = { ...config, ...raw };
  } catch {}
}

async function saveConfig() {
  await fsp.mkdir(USER_DATA, { recursive: true }).catch(() => {});
  await fsp.writeFile(configPath(), `${JSON.stringify(config, null, 2)}\n`, "utf8").catch(() => {});
}

function applyLaunchAtLogin() {
  if (process.platform === "linux") {
    const dir = path.join(os.homedir(), ".config", "autostart");
    const file = path.join(dir, "deep-ip.desktop");
    if (!config.launchAtLogin) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      file,
      `[Desktop Entry]\nType=Application\nName=Deep-Ip\nExec="${process.execPath}" --hidden\nX-GNOME-Autostart-enabled=true\n`,
      "utf8",
    );
    return;
  }
  try {
    app.setLoginItemSettings({ openAtLogin: Boolean(config.launchAtLogin), args: ["--hidden"] });
  } catch {}
}

function snapshot() {
  return {
    version: app.getVersion(),
    platform: process.platform,
    tor: tor ? { ...tor.state } : { phase: "idle" },
    warp: warp ? { ...warp.state } : { present: false, enabled: false },
    endpoint: {
      httpProxy: tor?.state.httpPort ? `http://127.0.0.1:${tor.state.httpPort}` : null,
      socksProxy: tor?.state.socksPort ? `socks5://127.0.0.1:${tor.state.socksPort}` : null,
      warpProxy: warp?.state.connected ? `http://127.0.0.1:${WARP_PROXY_PORT}` : null,
      control: `http://${CONTROL_HOST}:${endpoint.port}`,
    },
    config,
    update: { ...updateState },
  };
}

function push(force = false) {
  if (!window || window.isDestroyed()) return;
  if (!force && pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    if (!window || window.isDestroyed()) return;
    window.webContents.send("dip:state", snapshot());
  }, 120);
}

function logLine(line) {
  if (!window || window.isDestroyed()) return;
  window.webContents.send("dip:log", { at: Date.now(), line });
}

function writeEndpoint() {
  const payload = {
    app: "deep-ip",
    version: app.getVersion(),
    httpProxy: tor?.state.httpPort ? `http://127.0.0.1:${tor.state.httpPort}` : null,
    socksProxy: tor?.state.socksPort ? `socks5://127.0.0.1:${tor.state.socksPort}` : null,
    control: `http://${CONTROL_HOST}:${endpoint.port}`,
    token: endpoint.token,
    updatedAt: new Date().toISOString(),
  };
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  fs.mkdirSync(USER_DATA, { recursive: true });
  fs.writeFileSync(endpointPath(), body, "utf8");
  try {
    fs.mkdirSync(path.dirname(sharedEndpointPath()), { recursive: true });
    fs.writeFileSync(sharedEndpointPath(), body, "utf8");
  } catch {}
}

function startControlServer() {
  controlServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${CONTROL_HOST}`);
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(body);
    };
    const authorized = () => req.headers["x-deep-ip-token"] === endpoint.token;

    if (url.pathname === "/status" && req.method === "GET") {
      return send(200, JSON.stringify(snapshot()));
    }
    if (url.pathname === "/proxy" && req.method === "GET") {
      const proxy = tor?.state.httpPort ? `http://127.0.0.1:${tor.state.httpPort}` : "";
      return send(proxy ? 200 : 503, proxy, "text/plain");
    }
    if (url.pathname === "/rotate" && req.method === "POST") {
      if (!authorized()) return send(401, JSON.stringify({ ok: false, error: "bad token" }));
      try {
        const result = await tor.rotate();
        logLine(`rotated to ${result.ip}`);
        writeEndpoint();
        push(true);
        return send(200, JSON.stringify(result));
      } catch (error) {
        return send(500, JSON.stringify({ ok: false, error: error.message }));
      }
    }
    return send(404, JSON.stringify({ ok: false, error: "not found" }));
  });
  controlServer.on("error", (error) => {
    logLine(`control api: ${error.message}`);
  });
  controlServer.listen(endpoint.port, CONTROL_HOST);
}

function buildTray() {
  try {
    const iconPath = path.join(RESOURCES, "icons", "icon-64.png");
    const image = nativeImage.createFromPath(iconPath);
    tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
    tray.setToolTip("Deep-Ip");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open Deep-Ip", click: () => showWindow() },
        { type: "separator" },
        { label: "New identity", click: () => rotateNow().catch(() => {}) },
        { type: "separator" },
        { label: "Quit", click: () => quitApp() },
      ]),
    );
    tray.on("click", () => showWindow());
  } catch (error) {
    logLine(`tray: ${error.message}`);
  }
}

function showWindow() {
  if (!window || window.isDestroyed()) return createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function createWindow() {
  const iconPath = path.join(RESOURCES, "icons", "icon.png");
  window = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 860,
    minHeight: 600,
    show: false,
    backgroundColor: "#0b0c10",
    title: "Deep-Ip",
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(HERE, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  window.loadFile(path.join(HERE, "renderer", "index.html"));
  window.once("ready-to-show", () => {
    if (!process.argv.includes("--hidden")) window.show();
    push(true);
  });
  window.on("close", (event) => {
    if (quitting || !config.keepInTray) return;
    event.preventDefault();
    window.hide();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
}

async function rotateNow() {
  if (!tor) throw new Error("tunnel is not running");
  const result = await tor.rotate();
  writeEndpoint();
  push(true);
  return result;
}

async function bootTor() {
  tor = new TorController({
    resourcesDir: RESOURCES,
    dataDir: path.join(USER_DATA, "tor-data"),
    logDir: path.join(USER_DATA, "logs"),
  });
  tor.on("state", (state) => {
    push();
    if (state.phase === "ready") {
      logLine(`exit ${state.ip} via ${state.socksPort}`);
      writeEndpoint();
    }
    if (state.phase === "error" && state.error) logLine(`tor: ${state.error}`);
  });
  try {
    await tor.start();
  } catch (error) {
    logLine(`tor start failed: ${error.message}`);
  }
}

async function quitApp() {
  quitting = true;
  try {
    if (controlServer) controlServer.close();
  } catch {}
  try {
    await tor?.stop();
  } catch {}
  try {
    tray?.destroy();
  } catch {}
  app.exit(0);
}

function registerIpc() {
  ipcMain.handle("dip:state", () => snapshot());
  ipcMain.handle("dip:rotate", async () => {
    try {
      return { ok: true, ...(await rotateNow()) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle("dip:restart", async () => {
    try {
      await tor.stop();
      await bootTor();
      writeEndpoint();
      push(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle("dip:copy", (_event, text) => {
    clipboard.writeText(String(text || ""));
    return true;
  });
  ipcMain.handle("dip:config-set", async (_event, patch) => {
    config = { ...config, ...patch };
    await saveConfig();
    applyLaunchAtLogin();
    push(true);
    return { ok: true, config };
  });
  ipcMain.handle("dip:warp", async (_event, enable) => {
    try {
      if (enable) {
        const result = await warp.enable();
        logLine(`warp ${result.proxyUrl}`);
        push(true);
        return { ok: true, ...result };
      }
      await warp.disable();
      push(true);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle("dip:update-check", () => checkForUpdates({ manual: true }));
  ipcMain.handle("dip:update-install", () => installUpdate());
  ipcMain.handle("dip:update-apply", () => ({ ok: applyAndQuit() }));
  ipcMain.handle("dip:update-page", () => {
    shell.openExternal(openReleasePage());
    return true;
  });
  ipcMain.handle("dip:quit", () => {
    quitApp();
    return true;
  });
}

async function main() {
  await loadConfig();
  applyLaunchAtLogin();

  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return;
  }
  app.on("second-instance", () => showWindow());

  await app.whenReady();
  warp = new WarpLane();
  bindUpdater((state) => {
    push(true);
    if (state.status === "ready") logLine(`update ${state.version} staged`);
    if (state.status === "error" && state.error) logLine(`update: ${state.error}`);
  });

  registerIpc();
  createWindow();
  buildTray();
  startControlServer();
  await bootTor();
  writeEndpoint();
  startUpdateLoop();
  warp.status().catch(() => {});
  push(true);

  app.on("activate", () => showWindow());
  app.on("before-quit", () => {
    quitting = true;
  });
}

app.on("window-all-closed", () => {
  if (!config.keepInTray) quitApp();
});

main().catch((error) => {
  logLine(`fatal: ${error.message}`);
});
