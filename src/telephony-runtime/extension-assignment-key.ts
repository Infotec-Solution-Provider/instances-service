import { lstatSync, readFileSync } from "node:fs";

/** A dedicated key may be provisioned per deployment without replacing service configuration. */
export function extensionAssignmentKey() {
  const path = "extension-assignment.key";
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || !process.getuid || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size !== 64) return undefined;
    const value = readFileSync(path, "ascii");
    return /^[a-f0-9]{64}$/.test(value) ? value : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? process.env["TENANT_TRANSACTION_SECRET"] : undefined;
  }
}
