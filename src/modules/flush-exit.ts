/** Longest wait for stdout/stderr to drain before exiting anyway, e.g. when a pipe is already gone. */
const FLUSH_DEADLINE_MS = 1000;

/**
 * Exits once stdout and stderr have flushed. On Windows a write to a pipe is asynchronous, so
 * process.exit() right after it drops the bytes: a `--check` read through a pipe lost its result,
 * while the same command printed fine in a console. Returns immediately; the caller must return too.
 */
export function exitAfterFlush(code: number): void {
    process.exitCode = code;
    setTimeout(() => process.exit(code), FLUSH_DEADLINE_MS).unref();
    process.stdout.write("", () => {
        process.stderr.write("", () => process.exit(code));
    });
}
