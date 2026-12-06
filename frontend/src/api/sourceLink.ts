/** A portable pointer, not a permission: it has no profile, secret, quote or command. */
export interface SourceLink { libraryId: string; materialId: string; seg: number }

const sourceAddress = /^skaz:\/\/source\/(lib-[A-Za-z0-9-]{1,116})\/(mat-[A-Za-z0-9-]{1,116})\/([1-9][0-9]{0,15})$/u;

export function parseSourceLink(value: string): SourceLink | null {
  const match = sourceAddress.exec(value);
  if (!match || match[0] !== value) { return null; }
  const seg = Number(match[3]);
  return Number.isSafeInteger(seg) ? { libraryId: match[1]!, materialId: match[2]!, seg } : null;
}
