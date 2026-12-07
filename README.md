# Deep-Ip

Deep-Ip gives deepcode a Tor exit it controls. It ships its own Tor, keeps it running in the background, and hands out one local HTTP proxy plus a SOCKS5 port. When you need a new exit, it asks Tor for a new circuit and checks that the address actually changed before telling you it worked.

Nothing else has to be installed. No Tor Browser, no system Tor, no daemon to babysit.

## What it does

Tor runs from the app folder, on ports it picks itself, so it can sit next to another Tor instance without a fight. It writes `endpoint.json` to `%APPDATA%\Deep-Ip` and to `~/.deep-ip` so a client can find the proxy without being told.

Rotation goes through Tor's control port with cookie auth and a real `SIGNAL NEWNYM`. After the signal it polls the exit until the IP is different. If the IP never changes, it reports a failure instead of pretending the rotation worked.

There is a small control API on `127.0.0.1:8090`:

- `GET /status` returns the current state.
- `GET /proxy` returns the HTTP proxy URL, or 503 if Tor is not up.
- `POST /rotate` rotates. Needs the `X-Deep-Ip-Token` header from `endpoint.json`.

Cloudflare WARP is optional. If `warp-cli` is already on the machine, the Second lane section can put it in proxy mode on `127.0.0.1:40000`. If it is not there, Tor carries everything alone.

## Download

| System | File |
| --- | --- |
| Windows 10/11 x64 | `Deep-Ip-0.1.0-win-x64.zip` |
| macOS arm64 | `Deep-Ip-0.1.0-mac-arm64.zip` |
| macOS x64 | `Deep-Ip-0.1.0-mac-x64.zip` |
| Linux x64 | `Deep-Ip-0.1.0-linux-x64.zip` |

All four are on the [releases page](https://github.com/mmmidk/deep-ip/releases/latest). Unzip anywhere and run `Deep-Ip`. The folder is the install; settings and Tor data live in the user profile. To update, download the newer zip and replace the folder.

The macOS builds are not signed, so the first launch needs right-click, Open. The Linux build needs a desktop session with a tray.

## Build

```bash
npm install
node build/make-icon.mjs
node build/fetch-tor.mjs --target win32-x64
node build/package-platform.mjs --target win32-x64
node build/archive.mjs --target win32-x64
```

Targets are `win32-x64`, `darwin-arm64`, `darwin-x64` and `linux-x64`. `fetch-tor.mjs` reads the Tor dist index for the current expert bundle and falls back to a pinned version if the index cannot be reached. `archive.mjs` writes the zip and merges the entry into `release/latest.json`, so building one platform does not drop the others.

The release workflow builds all four on their own runners and publishes the zips with a manifest that carries a sha256 and size per platform.

## Layout

```
src/main.js        window, tray, IPC, control API, endpoint file
src/tor.js         Tor lifecycle, control port, rotation, exit check
src/warp.js        optional WARP lane through warp-cli
src/updater.js     background version check against the release feed
src/preload.cjs    contextBridge surface
src/renderer/      UI
build/             icon generator, Tor fetch, staging, archive
```

## License

MIT
