/** The recording this window has open. The server does not know about a paused one. */
export type Recording = { title: string; paused: boolean };
let current: Recording | undefined;
export function reportRecording(next: Recording | undefined) { current = next; }
export const recordingNow = () => current;
