// Codzee addresses and client name for Codex.
const DEFAULT_API = "https://api.codzee.io";
const DEFAULT_WEB = "https://www.codzee.io";

// Only https origins (or http on localhost) with no credentials, query or path.
function safeOrigin(value, fallback) {
  const raw = (value ?? "").trim();
  if (!raw) return fallback;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return fallback;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const okProtocol = url.protocol === "https:" || (url.protocol === "http:" && local);
  if (!okProtocol || url.username || url.password || url.search || url.hash) return fallback;
  if (url.pathname !== "/" && url.pathname !== "") return fallback;
  return url.origin;
}

export const API_URL = safeOrigin(process.env.CODZEE_API_URL, DEFAULT_API);
export const WEB_URL = safeOrigin(process.env.CODZEE_WEB_URL, DEFAULT_WEB);

export const CLIENT = "codex";
export const CLIENT_NAME = "Codex";
export const VERSION = "1.1.0";
