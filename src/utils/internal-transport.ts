import { isIP } from "node:net";
import type { NextFunction, Request, Response } from "express";

export const CATALOG_BOUNDARY_MARKER = "internal-sql-public-safe-dto-v1";

export function isLoopbackPeer(address: string | undefined): boolean {
	if (!address) return false;
	const normalized = address.toLowerCase();
	if (normalized === "::1") return true;
	const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
	return isIP(ipv4) === 4 && ipv4.startsWith("127.");
}

export function isProxyMetadataHeader(name: string): boolean {
	const compact = name.toLowerCase().replace(/[-_]/g, "");
	return /^(?:forwarded|xforward|xff|xreal|xoriginal|xrewrite|xremote|xclient|xproxy|xingress|xenvoy|xamzn|xarr|cf|fastly)/.test(compact) ||
		["via", "trueclientip", "clientip", "cdnloop", "xclusterclientip", "proxyconnection", "proxyauthorization", "xodimpilotpublicproxy"].includes(compact);
}

export function inspectInternalTransport(req: Request) {
	const names = [...Object.keys(req.headers), ...req.rawHeaders.filter((_value, index) => index % 2 === 0)];
	const proxyMetadataPresent = names.some(isProxyMetadataHeader);
	const originPresent = names.some(name => name.toLowerCase() === "origin");
	const hostValues = req.rawHeaders.filter((_value, index) => index > 0 && index % 2 === 1 && req.rawHeaders[index - 1]?.toLowerCase() === "host");
	const authority = hostValues.length === 1 ? hostValues[0] : undefined;
	const matched = typeof authority === "string"
		? /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|\[::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}\])(?::([1-9]\d{0,4}))?$/i.exec(authority) : null;
	const host = matched?.[1]?.toLowerCase().replace(/^\[|\]$/g, "");
	const authorityLoopback = !!host && (host === "localhost" || isLoopbackPeer(host));
	const declaredPort = matched ? Number(matched[2] || 80) : 0;
	const authorityPortMatches = declaredPort > 0 && declaredPort <= 65535 && declaredPort === req.socket.localPort;
	const peerLoopback = isLoopbackPeer(req.socket.remoteAddress);
	return { peerLoopback, authorityLoopback, authorityPortMatches, proxyMetadataPresent, originPresent,
		trustedInternal: peerLoopback && authorityLoopback && authorityPortMatches && !proxyMetadataPresent && !originPresent };
}

export function requireInternalTransport(req: Request, res: Response, next: NextFunction): void {
	if (inspectInternalTransport(req).trustedInternal) { next(); return; }
	res.status(403).json({ message: "This endpoint is restricted to direct internal service connections.", code: "INTERNAL_TRANSPORT_REQUIRED" });
}

export function transportProbe(req: Request, res: Response): void {
	const inspection = inspectInternalTransport(req);
	res.status(inspection.trustedInternal ? 200 : 403).json(inspection);
}
