import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

const keyPath = "/home/inpulse/.local/state/inpulse-crm-odim/catalog-ordering.key";

export function readOdimCatalogKey(): string | null {
	let descriptor: number | undefined;
	try {
		descriptor = openSync(keyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
		const file = fstatSync(descriptor);
		if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600 ||
			file.size < 64 || file.size > 65) return null;
		const value = readFileSync(descriptor, "ascii").trim();
		return /^[a-f0-9]{64}$/.test(value) ? value : null;
	} catch {
		return null;
	} finally {
		if (descriptor !== undefined) closeSync(descriptor);
	}
}
