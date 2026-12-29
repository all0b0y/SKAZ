// Finds the programs and libraries inside SKAZ.app that were built for a newer macOS than SKAZ promises
// (`mac.minimumSystemVersion` in electron-builder.yml). Used by scripts/sign-mac.cjs, before signing.
//
// A build machine runs the newest macOS, and tools take that as the target unless told otherwise:
// uv picks the wheel made for this Mac, a compiler stamps its system into the binary.
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { join, relative } from 'node:path';

const MACHO = 0xfe_ed_fa_cf, FAT = 0xca_fe_ba_be, FAT_64 = 0xca_fe_ba_bf;
const ARM64 = 0x01_00_00_0c, MACOS = 1;
const LC_VERSION_MIN_MACOSX = 0x24, LC_BUILD_VERSION = 0x32;
/** A Java class file starts like a universal binary; no universal binary has this many parts. */
const MOST_PARTS = 20;

/** The macOS an Apple silicon binary was built for, packed as in its header (14.2 is 0x000e0200). */
function target(path: string): number | undefined {
  const file = openSync(path, 'r');
  const take = (at: number, length: number) => {
    const bytes = Buffer.alloc(length);
    return readSync(file, bytes, 0, length, at) === length ? bytes : undefined;
  };
  try {
    const start = take(0, 8);
    if (!start) { return; }
    let base = 0;
    const kind = start.readUInt32BE(0);
    if (kind === FAT || kind === FAT_64) {
      const parts = start.readUInt32BE(4), size = kind === FAT ? 20 : 32;
      const table = parts <= MOST_PARTS ? take(8, parts * size) : undefined;
      const part = table && Array.from({ length: parts }, (_, index) => index * size).find(at => table.readUInt32BE(at) === ARM64);
      if (!table || part === undefined) { return; }
      base = kind === FAT ? table.readUInt32BE(part + 8) : Number(table.readBigUInt64BE(part + 8));
    }
    const header = take(base, 32);
    if (header?.readUInt32LE(0) !== MACHO || header.readUInt32LE(4) !== ARM64) { return; }
    const commands = take(base + 32, header.readUInt32LE(20));
    if (!commands) { return; }
    for (let at = 0; at + 16 <= commands.length;) {
      const command = commands.readUInt32LE(at), size = commands.readUInt32LE(at + 4);
      if (command === LC_VERSION_MIN_MACOSX) { return commands.readUInt32LE(at + 8); }
      if (command === LC_BUILD_VERSION && commands.readUInt32LE(at + 8) === MACOS) { return commands.readUInt32LE(at + 12); }
      if (size < 8) { return; }
      at += size;
    }
    return;
  } finally {
    closeSync(file);
  }
}

/** One line for each file under `app` that needs a newer macOS than `minimum` ("14.0"), sorted by path. */
export function newerThan(app: string, minimum: string): Array<string> {
  const [major = 0, minor = 0] = minimum.split('.').map(Number);
  const limit = major * 0x1_00_00 + minor * 0x1_00;
  const found: Array<string> = [];
  for (const entry of readdirSync(app, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) { continue; }
    const path = join(entry.parentPath, entry.name), needs = target(path);
    if (needs !== undefined && needs > limit) {
      found.push(`${relative(app, path)} needs macOS ${needs >> 16}.${(needs >> 8) & 0xff}`);
    }
  }
  return found.sort();
}
