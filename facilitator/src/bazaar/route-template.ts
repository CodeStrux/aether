const ROUTE_TEMPLATE = /^\/[a-zA-Z0-9_/:.\-~%]+$/u;

/** Validate an untrusted Bazaar route template; invalid values use the concrete URL path. */
export function validatedRouteTemplate(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || !ROUTE_TEMPLATE.test(value)) return null;
  try {
    const decoded = decodeURIComponent(value);
    return decoded.includes("..") || decoded.includes("://") ? null : value;
  } catch {
    return null;
  }
}
