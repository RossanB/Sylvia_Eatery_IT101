import { Buffer } from "node:buffer";

const DATABASE_URL = /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/i;
const CANARY = /SYLVIA_SECRET_CANARY_[A-Za-z0-9_]+/;
const JWT = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const SECRET_KEY = /sb_secret_[A-Za-z0-9_-]+/;

function payloadHasServiceRole(token) {
  const segment = token.split(".")[1];
  if (!segment) return false;
  try {
    const json = Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return /"role"\s*:\s*"service_role"/.test(json);
  } catch {
    return false;
  }
}

export function secretFindings(text) {
  const findings = [];
  if (DATABASE_URL.test(text)) findings.push("database-url-with-password");
  if (CANARY.test(text)) findings.push("secret-canary");
  if (SECRET_KEY.test(text)) findings.push("sb-secret-key");
  for (const match of text.matchAll(JWT)) {
    if (payloadHasServiceRole(match[0])) {
      findings.push("service-role-jwt");
      break;
    }
  }
  return findings;
}
