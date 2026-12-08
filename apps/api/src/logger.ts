/** Paths whose values must never reach logs. Extend whenever a new secret-bearing field is introduced. */
export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-ledger-signature"]',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  "*.password",
  "*.password_hash",
  "*.secret",
  "*.signing_secret",
  "*.api_key",
  "*.token",
  "*.ciphertext",
];

export function loggerOptions(level: string) {
  return {
    level,
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    base: { service: "api" },
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
  };
}
