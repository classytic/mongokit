/**
 * Internal Logger
 *
 * Centralizes all console output behind configurable functions.
 * Users can silence, redirect, or replace the logger entirely.
 *
 * @example
 * ```typescript
 * import { configureLogger } from '@classytic/mongokit';
 *
 * // Silence all warnings
 * configureLogger({ warn: () => {} });
 *
 * // Send to your logging system
 * configureLogger({ warn: (msg) => myLogger.warn(msg) });
 *
 * // Silence everything
 * configureLogger(false);
 * ```
 */

type LogFn = (message: string, ...args: unknown[]) => void;

export interface LoggerConfig {
  warn: LogFn;
  debug: LogFn;
}

const noop: LogFn = () => {};

let current: LoggerConfig = {
  warn: console.warn.bind(console),
  debug: noop,
};

/**
 * Configure the internal logger.
 * Pass `false` to silence all output.
 */
export function configureLogger(config: Partial<LoggerConfig> | false): void {
  if (config === false) {
    current = { warn: noop, debug: noop };
  } else {
    current = { ...current, ...config };
  }
}

/** Emit a warning — security blocks, config issues, performance hints */
export function warn(message: string, ...args: unknown[]): void {
  current.warn(message, ...args);
}

/** Most distinct keys {@link warnOnce} remembers; past it the oldest key is forgotten. */
export const WARN_ONCE_CAP = 1000;

const warnedKeys = new Set<string>();

/**
 * Emit a warning once per `key` per process. For a hint a hot path would otherwise
 * repeat on every call (a missing index, a downgraded strategy): the key names the
 * call shape, never a value. Bounded: a Set keeps insertion order, so the oldest key
 * is evicted first and may warn again.
 */
export function warnOnce(key: string, message: string, ...args: unknown[]): void {
  if (warnedKeys.has(key)) return;
  if (warnedKeys.size >= WARN_ONCE_CAP) {
    const oldest = warnedKeys.values().next().value;
    if (oldest !== undefined) warnedKeys.delete(oldest);
  }
  warnedKeys.add(key);
  current.warn(message, ...args);
}

/** Forget every {@link warnOnce} key. For tests. */
export function resetWarnOnce(): void {
  warnedKeys.clear();
}

/** Emit debug info — only visible when debug is enabled */
export function debug(message: string, ...args: unknown[]): void {
  current.debug(message, ...args);
}
