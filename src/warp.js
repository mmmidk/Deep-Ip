// Optional Cloudflare WARP lane. WARP is never required: it is used only when
// the CLI is already present, and the Tor lane stays the default. Proxy mode
// gives 127.0.0.1:40000 without touching the system network stack.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const WARP_PROXY_PORT = 40000;
const CLI_CANDIDATES = [
  "C:/Program Files/Cloudflare/Cloudflare WARP/warp-cli.exe",
  "C:/Program Files (x86)/Cloudflare/Cloudflare WARP/warp-cli.exe",
  "/Applications/Cloudflare WARP.app/Contents/Resources/warp-cli",
  "/usr/bin/warp-cli",
  "/usr/local/bin/warp-cli",
];

export class WarpLane {
  constructor() {
    this.binary = this.resolve();
    this.state = {
      present: Boolean(this.binary),
      enabled: false,
      connected: false,
      error: null,
    };
  }

  resolve() {
    for (const candidate of CLI_CANDIDATES) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  async run(args, timeout = 15_000) {
    return new Promise((resolve, reject) => {
      execFile(this.binary, args, { windowsHide: true, timeout }, (error, stdout, stderr) => {
        if (error) reject(new Error((stderr || error.message).trim()));
        else resolve(String(stdout || "").trim());
      });
    });
  }

  async status() {
    if (!this.binary) return { ...this.state };
    try {
      const text = await this.run(["status"]);
      this.state.connected = /Connected/i.test(text) && !/Disconnected/i.test(text);
      this.state.error = null;
    } catch (error) {
      this.state.error = error.message;
    }
    return { ...this.state };
  }

  async enable() {
    if (!this.binary) throw new Error("WARP CLI is not installed");
    // Proxy mode keeps WARP out of the system tunnel and exposes it on a port
    // this app can hand to a client as a second lane.
    await this.run(["mode", "proxy"]).catch(() => {});
    await this.run(["connect"]);
    const started = Date.now();
    while (Date.now() - started < 20_000) {
      const status = await this.status();
      if (status.connected) {
        this.state.enabled = true;
        return { ok: true, proxyUrl: `http://127.0.0.1:${WARP_PROXY_PORT}` };
      }
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    throw new Error("WARP did not reach connected state");
  }

  async disable() {
    if (!this.binary) return;
    await this.run(["disconnect"]).catch(() => {});
    await this.run(["mode", "warp"]).catch(() => {});
    this.state.enabled = false;
  }
}

export { WARP_PROXY_PORT };
