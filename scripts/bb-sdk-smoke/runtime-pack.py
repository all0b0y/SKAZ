"""Package a minimal Electron fixture using SKAZ's macOS signing hook."""

import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("skaz_checkout", type=Path, help="SKAZ checkout with npm dependencies")
    parser.add_argument("electron_zip", type=Path, help="Official macOS ARM64 Electron 44.9.3 archive")
    parser.add_argument("runtime", type=Path, help="Directory containing node_modules/bb-app")
    parser.add_argument("workdir", type=Path, help="Directory for the fixture and output")
    parser.add_argument("--dmg", action="store_true")
    args = parser.parse_args()

    skaz = args.skaz_checkout.resolve()
    fixture = Path(tempfile.mkdtemp(prefix="fixture-", dir=args.workdir)).resolve()
    print(f"Fixture output: {fixture}", flush=True)
    package = {"name": "skaz-bb-spike", "version": "0.0.0", "main": "main.cjs"}
    (fixture / "package.json").write_text(json.dumps(package), encoding="utf-8")
    (fixture / "main.cjs").write_text("require('electron').app.quit();\n", encoding="utf-8")
    entitlements = str(skaz / "build" / "entitlements.mac.plist")
    config = {
        "appId": "com.all0b0y.skaz.bb-spike",
        "productName": "SKAZ BB Runtime Spike",
        "electronDist": str(args.electron_zip.resolve()),
        "electronVersion": "44.9.3",
        "npmRebuild": False,
        "directories": {"output": "out"},
        "files": ["main.cjs", "package.json"],
        "extraResources": [{
            "from": str(args.runtime.resolve() / "node_modules"),
            "to": "bb/node_modules",
            "filter": ["**/*"],
        }],
        "afterPack": str(skaz / "scripts" / "sign-mac.cjs"),
        "mac": {
            "identity": None,
            "hardenedRuntime": True,
            "gatekeeperAssess": False,
            "entitlements": entitlements,
            "entitlementsInherit": entitlements,
        },
    }
    (fixture / "electron-builder.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
    subprocess.run([
        skaz / "node_modules" / ".bin" / "electron-builder", "--mac", "dmg" if args.dmg else "dir",
        "--arm64", "--config", "electron-builder.json",
    ], cwd=fixture, env={**os.environ, "SKAZ_SIGN_IDENTITY": "-", "CSC_IDENTITY_AUTO_DISCOVERY": "false"}, check=True)


if __name__ == "__main__":
    main()
