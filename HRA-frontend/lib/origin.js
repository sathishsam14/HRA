// lib/origin.js
// Resolves public request origin from proxy/host headers (Edge-compatible).

function firstHeaderValue(headers, name) {
  const raw = headers?.get?.(name);
  if (!raw) return "";
  return String(raw).split(",")[0].trim();
}

export function getRequestOrigin(request) {
  const baseUrl = new URL(request.url);
  const host =
    firstHeaderValue(request?.headers, "x-forwarded-host") ||
    firstHeaderValue(request?.headers, "host");

  if (!host) {
    return baseUrl.origin;
  }

  const forwardedProto = firstHeaderValue(request?.headers, "x-forwarded-proto");
  const proto = forwardedProto
    ? forwardedProto.replace(/:$/, "").toLowerCase()
    : baseUrl.protocol.replace(/:$/, "") || "http";

  return `${proto}://${host}`;
}

export function buildRedirectUrl(path, request) {
  try {
    return new URL(path, getRequestOrigin(request));
  } catch {
    return new URL(path, request.url);
  }
}
