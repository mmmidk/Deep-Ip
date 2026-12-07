# Deep-Ip

Standalone Tor egress for [deepcode](https://github.com/mmmidk/deepcode). Ships its own Tor, exposes one local HTTP proxy plus SOCKS, and rotates the exit with a real `SIGNAL NEWNYM` over Tor's control port. Nothing else to install.

## Why

deepcode's rotation chain used to fall back to public HTTP proxy lists. Those die constantly, and a dead proxy looks exactly like a dead tunnel: the request fails, the client retries, the quota screen comes back. Deep-Ip removes that failure class. Tor is bundled and supervised locally, the circuit is rotated at the control port, and the exit is verified by fetching the public IP through the tunnel before it is handed to anyone.

WARP is optional. If Cloudflare's CLI is present, Deep-Ip can bring up a second lane in proxy mode on `127.0.0.1:40000`. If it is not present, Tor carries everything.

## What it does

- Bundles the Tor expert bundle per platform. No Tor Browser, no system Tor.
- Publishes `http://127.0.0.1:18118` (HTTP proxy) and `socks5://127.0.0.1:19050` (SOCKS5), with the control port on `19051`. Every port moves to the next free slot if taken, so Deep-Ip and deepcode can run side by side.
- Rotates the exit: `SIGNAL NEWNYM` on the control port with cookie auth, then polls the egress until the IP actually changes. A rotation that did not change the IP reports a failure instead of pretending.
- Writes `endpoint.json` to `%APPDATA%\Deep-Ip` and `~/.deep-ip` so a client can discover the proxy and the control token.
- Control API on `127.0.0.1:8090`: `GET /status`, `GET /proxy`, `POST /rotate` with `X-Deep-Ip-Token`.
- Portable-zip auto-updater. `latest.json` is platform-keyed, sha256 is checked before extraction, the install folder is swapped on relaunch.
- Tray resident, start-with-system toggle, log pane.

## Download

| System | File | Download |
| --- | --- | --- |
| Windows 10/11 x64 | `Deep-Ip-0.1.0-win-x64.zip` | [Download](https://github.com/mmmidk/deep-ip/releases/latest/download/Deep-Ip-0.1.0-win-x64.zip) |
| macOS Apple Silicon | `Deep-Ip-0.1.0-mac-arm64.zip` | [Download](https://github.com/mmmidk/deep-ip/releases/latest/download/Deep-Ip-0.1.0-mac-arm64.zip) |
| macOS Intel | `Deep-Ip-0.1.0-mac-x64.zip` | [Download](https://github.com/mmmidk/deep-ip/releases/latest/download/Deep-Ip-0.1.0-mac-x64.zip) |
| Linux x64 | `Deep-Ip-0.1.0-linux-x64.zip` | [Download](https://github.com/mmmidk/deep-ip/releases/latest/download/Deep-Ip-0.1.0-linux-x64.zip) |

Unzip anywhere and run `Deep-Ip` (`deep-ip.exe` on Windows). It is portable: the install folder is the app, user data lives in the OS profile.

## Build

```bash
npm install
node build/make-icon.mjs
node build/fetch-tor.mjs --target win32-x64
node build/package-platform.mjs --target win32-x64
node build/archive.mjs --target win32-x64
```

Targets: `win32-x64`, `darwin-arm64`, `darwin-x64`, `linux-x64`. The Tor bundle version is resolved from `dist.torproject.org` at build time and pinned to the last known good release as a fallback.

Releases are built by `.github/workflows/release.yml` on a `v*` tag: four lanes, one merged `latest.json`, published with `gh`.

## Layout

```
src/main.js        window, tray, IPC, control API, endpoint file
src/tor.js         bundled Tor lifecycle, control port, NEWNYM rotation, egress check
src/warp.js        optional WARP lane via warp-cli proxy mode
src/updater.js     portable-zip updater, manifest feed, sha256, folder swap
src/preload.cjs    contextBridge surface
src/renderer/      UI
build/             icon generator, Tor fetch, staging, archive
```

## License

MIT
