# Packaging: SKAZ.app and the DMG installer

How the repository turns into a double-clickable macOS installer, and what is
verified vs. still open. Written for a developer on this machine; the end user
installs with `install.sh` (the one-line Terminal installer) or the `.dmg`.

## One command

```bash
SKAZ_SIGN_IDENTITY=9aaf0dac082309848f22aebfdbc43efcba45b13e npm run dist:mac
```

Without `SKAZ_SIGN_IDENTITY` the app is signed ad hoc (see [Signing](#signing)).

Result:

- `release/SKAZ-<version>-arm64.dmg` — the familiar installer window where the app
  is dragged onto `Applications`.
- `release/SKAZ-<version>-arm64.pkg` — a classic macOS Installer package that
  installs `SKAZ.app` into `/Applications`. It is unsigned (no Developer ID
  Installer certificate here), so Gatekeeper warns on other Macs.

`dist:mac` runs the following seven steps.

| Step | Command | Produces |
|---|---|---|
| 1. Icon | `npm run icon` | `build/icon.icon`, `build/icon.icns`, `icon/icon.png` |
| 2. Python packages | `npm run build:python` | `backend/.venv` with packages built for the oldest supported macOS |
| 3. Media tools | `npm run build:media` | `backend/.runtime/media-tools/` |
| 4. Backend | `npm run build:backend` | `backend/dist/skaz-backend/` |
| 5. Agent runtime | `npm run build:bb` | `.runtime/bb/` (locked bb packages and local authorization database template) |
| 6. Renderer/main/preload | `npm run build` | `dist/` |
| 7. Bundle + DMG + PKG | `electron-builder --mac --config electron-builder.yml` | `release/*.dmg`, `release/*.pkg` |

Prerequisites: `npm install`, a populated `backend/.venv` with the Local Whisper
runtime (`uv sync --project backend --extra local-asr`) and `pyinstaller` installed
into it (`uv pip install --python backend/.venv/bin/python pyinstaller`), and
Xcode 26 or newer for the icon step (Icon Composer's `ictool`, and `actool`, which
electron-builder runs to compile the icon).

On a fresh macOS checkout, run `npm run build:bb` before starting
`npm run dev` or running the desktop smoke tests. Repeat this step when the
runtime lockfile or the policy seed changes. Packaged SKAZ includes these
files in `Contents/Resources/bb-runtime/` and creates its private runtime
database on first use.

### The oldest supported macOS

SKAZ needs macOS 14: ONNX Runtime and PyAV have no builds for an older one.
`mac.minimumSystemVersion` in `electron-builder.yml` holds the number, and
`electron/minMacos.test.ts` checks that `install.sh`, `build:python` and the READMEs
agree with it.

Build tools target the Mac they run on unless told otherwise, so two steps name the
system themselves: `build:python` makes `uv` choose packages for macOS 14 (a plain
`uv sync` on a newer Mac installs a `google-re2` that needs macOS 15), and
`build:media` compiles FFmpeg for it. Before signing, `scripts/sign-mac.cjs` reads
every program and library in `SKAZ.app` and stops the build, naming the file, if one
needs a newer macOS.

## Why the backend is frozen

An installed `.app` has no repository and no `uv`. `BackendManager.resolveSpawn`
(electron/backend.ts) therefore has two paths:

- **Packaged** — runs `Contents/Resources/backend/skaz-backend`, a PyInstaller
  bundle built from `backend/skaz-backend.spec`.
- **Unpackaged** — unchanged: `backend/.venv/bin/python -m skaz`, or
  `uv run --project backend` as a fallback.

`backend/scripts/frozen_entry.py` exists because PyInstaller executes the analysed
script as `__main__`, which breaks the relative imports inside
`skaz/__main__.py`. The entry point imports the package properly instead.

`build:backend` ends with `skaz-backend --help`. It imports the whole application, so a
module PyInstaller missed fails the build instead of the installed app. Modules loaded
by compiled code are invisible to PyInstaller and belong in `hiddenimports`.

The spec **includes** the Local Whisper runtime (`faster-whisper`, `ctranslate2`,
`onnxruntime`, `av`, `tokenizers`, `huggingface-hub`) when the backend venv has the
`local-asr` extra; see [Local ASR runtime](#local-asr-runtime) below.

## The icon

The mark is drawn in code: `frontend/src/brand/pondGeometry.ts` holds the character looking
out of the pond, its eyes, the butterfly on its head and the cells of water;
`frontend/src/brand/appIcon.ts` adds the colours. `scripts/make-icon.mts` writes them as an
Icon Composer document, `build/icon.icon`, with a day (Default) and a night (Dark)
appearance; macOS 26 also derives Clear and Tinted from its layers and picks the variant
from System Settings → Appearance → Icon & widget style. electron-builder compiles the
document into `Assets.car`.

The script also renders the Default appearance with Icon Composer's `ictool` on
Apple's grid (an 824pt plate in a 1024pt canvas): every size goes into
`build/icon.icns` for the DMG volume icon, and the 1024px image into `icon/icon.png`
for the README and the Dock during development. Pass `--previews <dir>` to render
all appearances for review.

Re-run `npm run icon` after changing the geometry or colours; `build/icon.icon` and
`build/icon.icns` are generated, not hand-maintained. The tray icon is the same character
without the butterfly, redrawn on whole points so it stays sharp at 18 pt: `npm run icon:tray`
writes it into `electron/trayIcons.ts`.

## One app, one icon

The backend and media tools are plain executables inside `SKAZ.app`, not app
bundles, so macOS never lists them as separate applications. The Electron helper
bundles under `Contents/Frameworks` are marked `LSUIElement` and stay hidden.

A second SKAZ icon in Launchpad comes from a second **copy** of `SKAZ.app`, most
often one launched straight from the mounted DMG. `electron/installLocation.ts`
handles that: a packaged app started outside `/Applications` offers once to move
itself there (`app.moveToApplicationsFolder`), and `requestSingleInstanceLock`
makes a second launch focus the existing window instead of starting another app
and backend. The offer is skipped when launched with `--user-data-dir`, so release
checks and smoke tests never see it.

## Product identity and persistent storage

The product is **SKAZ**, the Python package is `skaz`, and application environment
variables use `SKAZ_`. Historical names exist only in migration compatibility code.

| Launch | Private state | Default document library |
|---|---|---|
| Installed DMG/PKG | `~/.skaz/default/` | `~/Documents/SKAZ/` |
| `npm run dev` | `~/.skaz/dev/` | `~/Documents/SKAZ-dev/SKAZ/` |
| `npm run dev -- --profile=test` | `~/.skaz/test/` | `~/Documents/SKAZ-test/SKAZ/` |

`SKAZ_PROFILE=test npm run dev` is equivalent. Both development profiles persist
between launches and start without seed/demo content. Development libraries must
stay within their respective Documents parent; they cannot connect the installed
library. Packaged builds ignore development profile flags/environment settings.

Each private profile holds `data/skaz.sqlite3`, SKAZ-owned authentication/settings,
Electron caches and logs. Transcripts, Notes and group/session folders remain in
the document library (or the user's explicitly selected production location).
Standalone Codex/Hermes homes and externally imported source media are not moved.

Reinstalling the app does **not** clear data. On first use of the new installed
profile, the current product's old Application Support directory is adopted as a
whole, including SQLite sidecars and Electron preferences. An existing target is
never overwritten or merged. Older backend-only layouts are staged and copied,
retaining their source for safety. A running old installation or a pending migration
lock blocks migration rather than risking concurrent writes. Development/test
profiles never adopt old production data.

The DMG/PKG contains code/resources only, never a personal database, credentials,
or sample sessions. A genuinely empty local acceptance run requires a separate,
explicit cleanup of **both** private state and the selected SKAZ library. This is
not an installer feature. Do not remove the entire Documents directory.

For isolated release QA, an explicit absolute `--user-data-dir` keeps all private
state and the offered Documents location under that directory and skips migration.
It does not enable test/demo content. Eject the installer volume after installation;
old app copies in Trash or mounted volumes can leave extra macOS registrations.

## Working directory of the frozen backend

In a packaged app `REPO_ROOT` resolves inside `app.asar`, which is a virtual
archive, not a real directory — spawning a child with it as `cwd` fails before the
process ever runs, and the backend never reaches `ready`. `BackendManager.start`
therefore uses the user's home as cwd when `app.isPackaged`; the frozen backend
takes its token, data dir and documents dir from the environment and needs nothing
from the working directory.

## Signing

The app is built with `hardenedRuntime: true` and
`build/entitlements.mac.plist` (JIT + unsigned executable memory for Electron,
audio-input for capture, network-client for providers).

Releases are signed with SKAZ's own self-signed code-signing certificate, «SKAZ»
(SHA-1 `9aaf0dac082309848f22aebfdbc43efcba45b13e`, pinned in `install.sh`). It carries
no personal data, and because the app's designated requirement names that certificate,
macOS keeps granted permissions (microphone, system audio) across updates.

electron-builder finds identities with `security find-identity -v`, which lists only
trusted certificates, so it cannot see a self-signed one. `mac.identity` is therefore
`null`, and the `afterPack` hook `scripts/sign-mac.cjs` signs the app with
electron-builder's own options (hardened runtime, entitlements for the app and its
helpers) before the DMG and PKG are made. The first signing asks for access to the key
in the login keychain; allow it once with **Always Allow**. Check a build with
`codesign -dvv release/mac-arm64/SKAZ.app`: `Authority=SKAZ`, `TeamIdentifier=not set`.

Without `SKAZ_SIGN_IDENTITY` the app is signed ad hoc. It runs on the build machine,
but macOS asks for its permissions again after every update, and `install.sh`
refuses it.

The certificate is not from Apple, so the app is not notarized. On another Mac a DMG
or PKG downloaded by a browser is blocked on first launch until the user clicks
**Open Anyway** in **System Settings → Privacy & Security**. `install.sh` downloads with
curl, which sets no quarantine flag, so its copy opens directly. The PKG is unsigned:
that would need a Developer ID Installer certificate.

If the certificate is lost, a new one changes the designated requirement: users grant
permissions once more after the next update, and `install.sh` needs the new SHA-1.

## Releasing

1. Bump the version (`npm version <x.y.z> --no-git-tag-version`), build with
   `SKAZ_SIGN_IDENTITY`, and check the DMG on a temporary copy with its own profile.
2. In `release/`, run
   `shasum -a 256 SKAZ-<x.y.z>-arm64.dmg SKAZ-<x.y.z>-arm64.pkg > SHA256SUMS.txt`.
   `install.sh` expects exactly these file names.
3. Publish the DMG, the PKG and `SHA256SUMS.txt` as a regular GitHub release, not a
   pre-release: `install.sh` resolves `releases/latest`, which skips pre-releases.
4. Run the published one-liner into a scratch folder:
   `curl -fsSL https://raw.githubusercontent.com/all0b0y/SKAZ/main/install.sh | SKAZ_INSTALL_DIR=<folder> SKAZ_NO_OPEN=1 bash`.

## Provider API keys

Keys are **not** in the macOS Keychain. A keychain item's ACL binds to the binary
that created it, and an app signed with a development certificate cannot own a
stable item — the packaged backend logged `KeyringLocked` and keys silently failed
to persist across restarts.

`FileSecretStore` (backend/src/skaz/secrets.py) stores them as a
Fernet-encrypted `secrets.json.enc` inside the app's data
directory, with the key beside it in `secrets.key` (file `0600`, directory `0700`).
The whole provider map is one encrypted blob, so provider names are not readable
either, and writes go through a temp file + `os.replace` so a crash cannot leave a
half-written vault.

This works identically in the repo and inside the signed bundle, and keys survive
restarts with no certificate involved. The trade-off, stated plainly: the key sits
next to the ciphertext, so the real boundary is file permissions. It does **not**
protect against another process running as your user, or a backup or synced copy
containing both files. Protect the data directory and its backups accordingly.

## Local ASR runtime

Settings → Transcription offers Local Whisper, so the frozen backend carries its
runtime: `faster_whisper` (with the bundled Silero VAD ONNX file), `ctranslate2`,
`onnxruntime` (VAD and the optional speaker-separation model), `av`, `tokenizers`
and `huggingface_hub`. The spec collects their submodules, data files and dynamic
libraries only when they are importable in `backend/.venv`; build from a venv made
with `uv sync --project backend --extra local-asr`. A venv without the extra still
produces a working backend where Local Whisper reports "dependency missing".

Model **weights are never bundled**: Whisper checkpoints (75 MB–3.1 GB) and the
speaker model (~27 MB) are downloaded on demand after the user confirms the size in
Settings, into the Hugging Face cache, and are then loaded with the network closed.
The runtime is large: in a Linux x86_64 test build of this spec it added about
350 MB to the backend (PyAV ~100 MB, CTranslate2 ~130 MB, ONNX Runtime ~57 MB,
NumPy ~42 MB, tokenizers ~11 MB; 414 MB total). The macOS arm64 wheels differ and
have not been measured yet — measure `Contents/Resources/backend` after building
and record it in the release notes. GigaChat Audio MLX remains excluded.

## Architecture

`--mac dmg --arch arm64` only. An Intel or universal build has never been run here,
so it is not claimed to work.
