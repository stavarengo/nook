export type LogFields = Record<string, unknown>;

export type Logger = {
    info(message: string, fields?: LogFields): void;
    warn(message: string, fields?: LogFields): void;
    error(message: string, fields?: LogFields): void;
};

function serialize(value: unknown): unknown {
    return value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value;
}

/** One JSON object per line on standard output. Never log a token, a password or a query string. */
export function createLogger(write: (line: string) => void = (line) => process.stdout.write(line)): Logger {
    const emit = (level: string, message: string, fields: LogFields = {}) => {
        const entry: LogFields = { time: new Date().toISOString(), level, msg: message };
        for (const [key, value] of Object.entries(fields)) {
            entry[key] = serialize(value);
        }
        write(`${JSON.stringify(entry)}\n`);
    };
    return {
        info: (message, fields) => emit("info", message, fields),
        warn: (message, fields) => emit("warn", message, fields),
        error: (message, fields) => emit("error", message, fields)
    };
}
