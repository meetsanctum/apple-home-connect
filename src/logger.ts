/**
 * An optional logger the caller passes in. The library writes nothing to stdout or stderr
 * itself; without a logger, what it would log goes nowhere.
 */
export interface Logger {
  /** Steps of a connection and what the box sends, for following one session. */
  debug?(message: string, details?: Record<string, unknown>): void;
  /** Something the box did that the library worked around or ignored. */
  warn?(message: string, details?: Record<string, unknown>): void;
}

/** A logger with every method there, writing to the caller's where it has one. */
export function loggerOf(logger: Logger | undefined): Required<Logger> {
  return {
    debug: (message, details) => logger?.debug?.(message, details),
    warn: (message, details) => logger?.warn?.(message, details),
  };
}
