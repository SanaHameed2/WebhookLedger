import { pino, type Logger } from "pino";

/** Discards everything unless TEST_LOG is set (e.g. warn, debug). */
export const silentLogger = (): Logger => pino({ level: process.env["TEST_LOG"] ?? "silent" });