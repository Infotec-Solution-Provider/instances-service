import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

export function readProposalActionsKey(): string | null {
  let descriptor: number | undefined;
  try {
    descriptor = openSync("/home/inpulse/.local/state/inpulse-crm-odim/proposal-actions.key",
      constants.O_RDONLY | constants.O_NOFOLLOW);
    const file = fstatSync(descriptor);
    if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600 ||
        file.size < 64 || file.size > 65) return null;
    const key = readFileSync(descriptor, "ascii").trim();
    return /^[a-f0-9]{64}$/.test(key) ? key : null;
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
