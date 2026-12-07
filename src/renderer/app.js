// Renderer state layer. One snapshot from main, diffed into the DOM. No
// framework, no virtual tree: the surface is small enough that direct writes
// stay cheaper than a reconciler, and every transition stays visible.
const $ = (id) => document.getElementById(id);

const ui = {
  status: $("status"),
  statusLabel: $("status-label"),
  ip: $("ip"),
  meta: $("meta"),
  rotate: $("rotate"),
  rotateSpin: $("rotate-spin"),
  rotateLabel: $("rotate-label"),
  restart: $("restart"),
  endpointState: $("endpoint-state"),
  httpProxy: $("http-proxy"),
  socksProxy: $("socks-proxy"),
  warpState: $("warp-state"),
  warpHint: $("warp-hint"),
  warpToggle: $("warp-toggle"),
  version: $("version"),
  updateTag: $("update-tag"),
  updateCheck: $("update-check"),
  updateInstall: $("update-install"),
  updateApply: $("update-apply"),
  updateBar: $("update-bar"),
  updateFill: $("update-fill"),
  updateHint: $("update-hint"),
  launch: $("launch"),
  tray: $("tray"),
  log: $("log"),
  clearLog: $("clear-log"),
  toast: $("toast"),
};

let last = null;
let busy = "idle";
let toastTimer = null;
let logCount = 0;

function setText(node, value) {
  const next = value == null ? "" : String(value);
  if (node.textContent !== next) node.textContent = next;
}

function setClass(node, name, on) {
  if (node.classList.contains(name) !== on) node.classList.toggle(name, on);
}

function setHidden(node, hidden) {
  if (node.hidden !== hidden) node.hidden = hidden;
}

function toast(message) {
  ui.toast.textContent = message;
  ui.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove("show"), 2200);
}

function phaseCopy(tor) {
  if (!tor || tor.phase === "idle") return { label: "idle", cls: "" };
  if (tor.phase === "starting") {
    const pct = Number(tor.bootstrap || 0);
    return { label: pct > 0 ? `bootstrap ${pct}%` : "starting", cls: "working" };
  }
  if (tor.phase === "rotating") return { label: "new circuit", cls: "working" };
  if (tor.phase === "stopping") return { label: "stopping", cls: "working" };
  if (tor.phase === "error") return { label: "error", cls: "error" };
  return { label: "ready", cls: "ready" };
}

function endpointReady(state) {
  return Boolean(state.tor && state.tor.phase === "ready" && state.tor.httpPort);
}

function render(state) {
  last = state;
  const tor = state.tor || {};
  const warp = state.warp || {};
  const update = state.update || {};
  const copy = phaseCopy(tor);

  setText(ui.statusLabel, copy.label);
  ui.status.className = `status ${copy.cls}`.trim();

  const ready = tor.phase === "ready";
  setText(ui.ip, tor.ip || "—");
  setClass(ui.ip, "stale", !ready);
  setText(
    ui.meta,
    ready
      ? `Tor circuit · ${tor.rotateCount || 0} rotation${tor.rotateCount === 1 ? "" : "s"}`
      : tor.phase === "error"
        ? tor.error || "tunnel stopped"
        : tor.bootstrap
          ? `building circuit · ${tor.bootstrap}%`
          : "waiting for bootstrap",
  );

  const rotating = busy === "rotate" || tor.phase === "rotating";
  setClass(ui.rotateSpin, "on", rotating);
  setText(ui.rotateLabel, rotating ? "Rotating" : "New identity");
  ui.rotate.disabled = !ready || rotating;
  ui.restart.disabled = busy === "restart" || tor.phase === "starting";

  const httpProxy = state.endpoint?.httpProxy || "";
  const socksProxy = state.endpoint?.socksProxy || "";
  setText(ui.httpProxy, httpProxy || "—");
  setText(ui.socksProxy, socksProxy || "—");
  setText(ui.endpointState, httpProxy ? "listening" : "offline");
  ui.endpointState.className = `tag ${httpProxy ? "on" : ""}`.trim();

  setText(ui.warpState, warp.connected ? "connected" : warp.present ? "available" : "not found");
  ui.warpState.className = `tag ${warp.connected ? "on" : warp.present ? "warn" : ""}`.trim();
  ui.warpToggle.disabled = !warp.present || busy === "warp";
  setText(ui.warpToggle, warp.connected ? "Disable WARP" : "Enable WARP");
  setText(
    ui.warpHint,
    warp.present
      ? warp.error || "WARP is optional. Tor stays the default lane."
      : "Cloudflare WARP is not installed. Tor carries everything on its own.",
  );

  setText(ui.version, state.version || "0.0.0");

  const status = update.status || "idle";
  const tagMap = {
    idle: ["idle", ""],
    checking: ["checking", "warn"],
    current: ["up to date", "on"],
    available: [`${update.version} available`, "warn"],
    downloading: [`${update.progress || 0}%`, "warn"],
    verifying: ["verifying", "warn"],
    extracting: ["extracting", "warn"],
    ready: [`${update.version} ready`, "on"],
    error: ["update failed", "bad"],
  };
  const [tagText, tagCls] = tagMap[status] || ["idle", ""];
  setText(ui.updateTag, tagText);
  ui.updateTag.className = `tag ${tagCls}`.trim();

  setHidden(ui.updateInstall, status !== "available");
  setHidden(ui.updateApply, status !== "ready");
  setHidden(ui.updateBar, !["downloading", "verifying", "extracting"].includes(status));
  if (ui.updateFill) ui.updateFill.style.width = `${update.progress || 0}%`;
  setText(
    ui.updateHint,
    status === "error"
      ? update.error || "feed unreachable"
      : status === "ready"
        ? "Restart and apply swaps the install folder."
        : status === "downloading"
          ? `${update.version} downloading`
          : "Updates check every six hours.",
  );

  if (document.activeElement !== ui.launch) ui.launch.checked = Boolean(state.config?.launchAtLogin);
  if (document.activeElement !== ui.tray) ui.tray.checked = Boolean(state.config?.keepInTray);
}

function appendLog(entry) {
  const row = document.createElement("div");
  const time = document.createElement("time");
  const stamp = new Date(entry.at || Date.now());
  time.textContent = stamp.toTimeString().slice(0, 8);
  row.append(time, document.createTextNode(entry.line));
  ui.log.append(row);
  logCount += 1;
  while (logCount > 300) {
    ui.log.firstElementChild?.remove();
    logCount -= 1;
  }
  ui.log.scrollTop = ui.log.scrollHeight;
}

async function refresh() {
  try {
    render(await window.deepIp.state());
  } catch {
    // main process restarting
  }
}

async function withBusy(kind, fn) {
  if (busy !== "idle") return;
  busy = kind;
  if (last) render(last);
  try {
    return await fn();
  } finally {
    busy = "idle";
    await refresh();
  }
}

ui.rotate.addEventListener("click", () =>
  withBusy("rotate", async () => {
    const result = await window.deepIp.rotate();
    if (result.ok) toast(`exit ${result.ip} · ${Math.round((result.ms || 0) / 100) / 10}s`);
    else toast(result.error || "rotation failed");
  }),
);

ui.restart.addEventListener("click", () =>
  withBusy("restart", async () => {
    const result = await window.deepIp.restart();
    toast(result.ok ? "tunnel restarted" : result.error || "restart failed");
  }),
);

ui.warpToggle.addEventListener("click", () =>
  withBusy("warp", async () => {
    const enable = !last?.warp?.connected;
    const result = await window.deepIp.warp(enable);
    toast(result.ok ? (enable ? "WARP lane up" : "WARP lane down") : result.error || "WARP failed");
  }),
);

for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    const which = button.dataset.copy;
    const value = which === "http" ? last?.endpoint?.httpProxy : last?.endpoint?.socksProxy;
    if (!value) return toast("endpoint not ready");
    await window.deepIp.copy(value);
    toast("copied");
  });
}

ui.updateCheck.addEventListener("click", () =>
  withBusy("update", async () => {
    const result = await window.deepIp.checkUpdate();
    if (!result.ok) toast(result.error || "check failed");
    else toast(result.update ? `${result.version} available` : "up to date");
  }),
);

ui.updateInstall.addEventListener("click", () =>
  withBusy("update", async () => {
    const result = await window.deepIp.installUpdate();
    if (!result.ok) toast(result.error || "install failed");
    else toast("staged, restart to apply");
  }),
);

ui.updateApply.addEventListener("click", async () => {
  const result = await window.deepIp.applyUpdate();
  if (!result.ok) toast("nothing staged");
});

ui.launch.addEventListener("change", () => window.deepIp.setConfig({ launchAtLogin: ui.launch.checked }));
ui.tray.addEventListener("change", () => window.deepIp.setConfig({ keepInTray: ui.tray.checked }));

ui.clearLog.addEventListener("click", () => {
  ui.log.replaceChildren();
  logCount = 0;
});

window.deepIp.onState((state) => render(state));
window.deepIp.onLog((entry) => appendLog(entry));
refresh();
