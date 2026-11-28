/** Construct an allowlisted DTO; never redact arbitrary nested credential objects by key. */
export function publicInstanceDto(instance: { name: string }) {
	return { name: instance.name };
}
