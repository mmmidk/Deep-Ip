// Bundled Tor lifecycle plus exit-identity rotation.
//
// Tor is shipped inside resources/tor so nothing has to be installed. The
// controller owns a control port with cookie auth, which is what makes NEWNYM
// usable: without it a "rotate" is just a new TCP connection over the same
// three-guard circuit, which is why some rotations look like they changed
// nothing.
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";

const BOOTSTRAP_TIMEOUT_MS = 90_000;
const EGRESS_TIMEOUT_MS = 45_000;
const NEWNYM_COOLDOWN_MS = 10_500;

export class TorController extends EventEmitter {
  constructor({ resourcesDir, dataDir, logDir }) {
    super();
    this.resourcesDir = resourcesDir;
    this.dataDir = dataDir;
    this.logDir = logDir;
    this.process = null;
    this.binary = null;
    this.ports = null;
    this.state = {
      phase: "idle",
      bootstrap: 0,
      ip: null,
      isTor: false,
      country: null,
      socksPort: null,
      httpPort: null,
      controlPort: null,
      lastRotateAt: 0,
      rotateCount: 0,
      error: null,
    };
    this.starting = null;
    this.lastNewnym = 0;
  }

  emitState(patch = {}) {
    Object.assign(this.state, patch);
    this.emit("state", { ...this.state });
  }

  resolveBinary() {
    const name = process.platform === "win32" ? "tor.exe" : "tor";
    const candidates = [
      path.join(this.resourcesDir, "tor", name),
      path.join(this.resourcesDir, "tor", "tor", name),
    ];
    const walk = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const hit = walk(full);
          if (hit) return hit;
        } else if (entry.name === name) {
          return full;
        }
      }
      return null;
    };
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return walk(path.join(this.resourcesDir, "tor"));
  }

  async freePort(start, attempts = 40) {
    for (let port = start; port < start + attempts; port += 1) {
      const ok = await new Promise((resolve) => {
        const server = net.createServer();
        server.once("error", () => resolve(false));
        server.once("listening", () => server.close(() => resolve(true)));
        server.listen(port, "127.0.0.1");
      });
      if (ok) return port;
    }
    throw new Error(`no free port in range ${start}-${start + attempts}`);
  }

  async start() {
    if (this.process && this.state.phase === "ready") return this.state;
    if (this.starting) return this.starting;
    this.starting = this._start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async _start() {
    this.binary = this.resolveBinary();
    if (!this.binary) {
      this.emitState({ phase: "error", error: "bundled Tor binary is missing" });
      throw new Error("bundled Tor binary is missing");
    }
    await fsp.mkdir(this.dataDir, { recursive: true });
    await fsp.mkdir(this.logDir, { recursive: true });

    // Deep-Ip owns a dedicated range. The default Tor ports stay free for
    // other Tor instances on the machine, so both can run at once.
    const socks = await this.freePort(19050);
    const http = await this.freePort(18118);
    const control = await this.freePort(19051);
    this.ports = { socks, http, control };

    const logFile = path.join(this.logDir, "tor.log");
    const args = [
      "--SocksPort", `127.0.0.1:${socks}`,
      "--HTTPTunnelPort", `127.0.0.1:${http}`,
      "--ControlPort", `127.0.0.1:${control}`,
      "--CookieAuthentication", "1",
      "--DataDirectory", this.dataDir,
      "--ClientOnly", "1",
      "--AvoidDiskWrites", "1",
      "--Log", `notice file ${logFile}`,
    ];

    this.emitState({
      phase: "starting",
      bootstrap: 0,
      error: null,
      socksPort: socks,
      httpPort: http,
      controlPort: control,
    });

    const child = spawn(this.binary, args, {
      cwd: path.dirname(this.binary),
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, HOME: this.dataDir, USERPROFILE: this.dataDir },
    });
    this.process = child;
    child.on("exit", (code) => {
      this.process = null;
      if (this.state.phase !== "stopping") {
        this.emitState({ phase: "error", error: `tor exited with code ${code ?? "null"}` });
      }
    });

    try {
      await this.waitBootstrap();
      const egress = await this.checkEgress({ timeout: EGRESS_TIMEOUT_MS });
      this.emitState({
        phase: "ready",
        bootstrap: 100,
        ip: egress.ip,
        isTor: egress.isTor,
        country: egress.country,
        error: null,
      });
      return this.state;
    } catch (error) {
      this.emitState({ phase: "error", error: error.message });
      await this.stop();
      this.emitState({ phase: "error", bootstrap: 0, error: error.message });
      throw error;
    }
  }

  cookie() {
    const file = path.join(this.dataDir, "control_auth_cookie");
    const raw = fs.readFileSync(file);
    if (raw.length !== 32) throw new Error("control cookie has unexpected length");
    return raw.toString("hex");
  }

  async control(command) {
    const cookie = this.cookie();
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port: this.ports.control });
      let buffer = "";
      let authenticated = false;
      let reply = "";
      const finish = (error, value) => {
        socket.destroy();
        if (error) reject(error);
        else resolve(value);
      };
      socket.setTimeout(12_000, () => finish(new Error("control timeout")));
      socket.on("error", (error) => finish(error));
      socket.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        let index = buffer.indexOf("\r\n");
        while (index !== -1) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          index = buffer.indexOf("\r\n");
          if (!authenticated) {
            if (line.startsWith("250")) {
              authenticated = true;
              socket.write(`${command}\r\n`);
            } else {
              return finish(new Error(line));
            }
            continue;
          }
          reply += `${line}\n`;
          if (line.startsWith("250 ")) return finish(null, reply.trim());
          if (/^5\d\d/.test(line)) return finish(new Error(line));
        }
      });
      socket.on("connect", () => socket.write(`AUTHENTICATE ${cookie}\r\n`));
    });
  }

  async waitBootstrap() {
    const deadline = Date.now() + BOOTSTRAP_TIMEOUT_MS;
    let last = -1;
    while (Date.now() < deadline) {
      if (!this.process) throw new Error("tor exited during bootstrap");
      try {
        const reply = await this.control("GETINFO status/bootstrap-phase");
        const progress = Number(/PROGRESS=(\d+)/.exec(reply)?.[1] ?? 0);
        if (progress !== last) {
          last = progress;
          this.emitState({ bootstrap: progress });
        }
        if (/PROGRESS=100/.test(reply)) return true;
      } catch {
        // control port not up yet
      }
      await sleep(700);
    }
    throw new Error("tor bootstrap timed out");
  }

  // Tor's HTTPTunnelPort is CONNECT-only; it does not forward absolute-form
  // GETs. So the check opens a CONNECT tunnel, wraps it in TLS, and speaks
  // HTTP/1.1 inside. No agent stack, no global proxy state.
  proxyTlsGet(host, pathName, { timeout = 14_000 } = {}) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port: this.ports.http });
      let settled = false;
      let secure = null;
      let head = "";
      let body = Buffer.alloc(0);
      let tunneled = false;

      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        try {
          secure?.destroy();
        } catch {}
        try {
          socket.destroy();
        } catch {}
        if (error) reject(error);
        else resolve(value);
      };

      socket.setTimeout(timeout, () => finish(new Error("egress timeout")));
      socket.on("error", (error) => finish(error));
      socket.on("connect", () => {
        socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
      });

      const onTunnelData = (chunk) => {
        head += chunk.toString("latin1");
        const split = head.indexOf("\r\n\r\n");
        if (split === -1) {
          if (head.length > 8192) finish(new Error("proxy header too large"));
          return;
        }
        const statusLine = head.slice(0, head.indexOf("\r\n"));
        const status = Number(statusLine.split(" ")[1] ?? 0);
        if (status !== 200) return finish(new Error(`CONNECT ${status}`));
        socket.removeListener("data", onTunnelData);
        tunneled = true;

        secure = tls.connect({ socket, servername: host, ALPNProtocols: ["http/1.1"] });
        secure.setTimeout(timeout, () => finish(new Error("tls timeout")));
        secure.on("error", (error) => finish(error));
        secure.on("secureConnect", () => {
          secure.write(
            `GET ${pathName} HTTP/1.1\r\n` +
              `Host: ${host}\r\n` +
              "Accept: application/json, text/plain\r\n" +
              "User-Agent: deep-ip\r\n" +
              "Connection: close\r\n\r\n",
          );
        });
        secure.on("data", (data) => {
          body = Buffer.concat([body, data]);
          if (body.length > 64 * 1024) finish(new Error("egress body too large"));
        });
        secure.on("end", () => {
          const text = body.toString("utf8");
          const headerEnd = text.indexOf("\r\n\r\n");
          if (headerEnd === -1) return finish(new Error("malformed egress reply"));
          const headers = text.slice(0, headerEnd).toLowerCase();
          const status2 = Number(text.slice(0, text.indexOf("\r\n")).split(" ")[1] ?? 0);
          if (status2 !== 200) return finish(new Error(`egress HTTP ${status2}`));
          let payload = text.slice(headerEnd + 4);
          if (headers.includes("transfer-encoding: chunked")) {
            payload = dechunk(payload);
          }
          finish(null, payload.trim());
        });
      };

      socket.on("data", onTunnelData);
      socket.on("close", () => {
        if (!settled && !tunneled) finish(new Error("proxy closed the tunnel"));
      });
    });
  }

  async checkEgress({ timeout = 20_000 } = {}) {
    const deadline = Date.now() + timeout;
    const probes = [
      { host: "api.ipify.org", path: "/?format=json", parse: (text) => JSON.parse(text).ip },
      { host: "ifconfig.me", path: "/ip", parse: (text) => text.split(/\s+/)[0] },
      {
        host: "ip-api.com",
        path: "/json?fields=status,country,countryCode,query",
        parse: (text) => {
          const json = JSON.parse(text);
          if (json.status !== "success") throw new Error("ip-api status");
          return json.query;
        },
      },
    ];
    let lastError = null;
    while (Date.now() < deadline) {
      for (const probe of probes) {
        try {
          const text = await this.proxyTlsGet(probe.host, probe.path, { timeout: 12_000 });
          const ip = probe.parse(text);
          if (!ip || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error("egress returned no IPv4");
          return { ip, isTor: true, country: null };
        } catch (error) {
          lastError = error;
        }
      }
      await sleep(800);
    }
    throw lastError ?? new Error("egress check failed");
  }

  async rotate() {
    if (this.state.phase !== "ready") throw new Error("tunnel is not ready");
    const previous = this.state.ip;
    const started = Date.now();
    const wait = this.lastNewnym + NEWNYM_COOLDOWN_MS - Date.now();
    if (wait > 0) await sleep(wait);
    this.emitState({ phase: "rotating", error: null });
    this.lastNewnym = Date.now();
    await this.control("SIGNAL NEWNYM");
    this.emitState({ rotateCount: this.state.rotateCount + 1, lastRotateAt: Date.now() });

    // A fresh circuit still needs a moment before the exit is usable; poll
    // until the exit IP actually changes instead of trusting the signal.
    const deadline = Date.now() + 40_000;
    let ip = null;
    while (Date.now() < deadline) {
      try {
        const egress = await this.checkEgress({ timeout: 12_000 });
        if (!previous || egress.ip !== previous) {
          ip = egress.ip;
          break;
        }
      } catch {
        // circuit rebuilding
      }
      await sleep(1500);
    }
    if (!ip) {
      this.emitState({ phase: "ready", error: "exit did not change" });
      throw new Error("exit did not change");
    }
    this.emitState({ phase: "ready", ip, isTor: true });
    return { ok: true, ip, previous, ms: Date.now() - started };
  }

  async stop() {
    this.emitState({ phase: "stopping" });
    const child = this.process;
    this.process = null;
    if (!child) {
      this.emitState({ phase: "idle" });
      return;
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 4000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    this.emitState({ phase: "idle", bootstrap: 0 });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Minimal chunked decoder for the egress probe. Tor's tunnel can hand back a
// chunked body even with Connection: close, and JSON.parse needs it flattened.
function dechunk(text) {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const lineEnd = text.indexOf("\r\n", index);
    if (lineEnd === -1) break;
    const size = parseInt(text.slice(index, lineEnd).split(";")[0], 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = lineEnd + 2;
    out += text.slice(start, start + size);
    index = start + size + 2;
  }
  return out;
}
