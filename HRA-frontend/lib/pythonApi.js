// lib/pythonApi.js
// Server-only helper for resolving the Python backend base URL and auth header.
// Never import this module into client components and never log BACKEND_API_KEY.

export function getPythonApiUrl() {
  const raw = process.env.PYTHON_API_URL || "http://127.0.0.1:8000";
  return raw.replace(/\/+$/, "");
}

export function getPythonHeaders(extraHeaders = {}) {
  const apiKey = (process.env.BACKEND_API_KEY || "").trim();
  const headers = { ...extraHeaders };
  if (apiKey) {
    headers["X-Backend-API-Key"] = apiKey;
  }
  return headers;
}
