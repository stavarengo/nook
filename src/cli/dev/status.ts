// The single-line "Live updated ... ago" status the dev server keeps at the
// bottom of a TTY.
import { clearLine, cursorTo } from "node:readline";
function formatDevUpdateAge(updatedAt: Date, now: Date = new Date()): string {
    const elapsedSeconds = Math.max(0, Math.floor((now.getTime() - updatedAt.getTime()) / 1000));
    if (elapsedSeconds < 30) {
        return `${elapsedSeconds} ${elapsedSeconds === 1 ? "second" : "seconds"} ago`;
    }
    if (elapsedSeconds < 60) {
        return "under 1 minute ago";
    }
    const elapsedMinutes = Math.floor(elapsedSeconds / 60);
    return `${elapsedMinutes} ${elapsedMinutes === 1 ? "minute" : "minutes"} ago`;
}
function devUpdateRefreshDelay(updatedAt: Date, now: Date = new Date()): number {
    const elapsedSeconds = Math.max(0, Math.floor((now.getTime() - updatedAt.getTime()) / 1000));
    return elapsedSeconds < 30 ? 1_000 : 30_000;
}
export function createDevStatusWriter({ quiet = false }: {
    quiet?: boolean;
} = {}): {
    close(): void;
    finish(): void;
    update(date?: Date): void;
} {
    let wroteStatusLine = false;
    let lastUpdatedAt: Date | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    function clearRefreshTimer() {
        if (refreshTimer) {
            clearTimeout(refreshTimer);
            refreshTimer = null;
        }
    }
    function render() {
        if (quiet || !process.stdout.isTTY || !lastUpdatedAt) {
            return;
        }
        const message = `Live updated with your changes ${formatDevUpdateAge(lastUpdatedAt)}`;
        clearLine(process.stdout, 0);
        cursorTo(process.stdout, 0);
        process.stdout.write(message);
        wroteStatusLine = true;
    }
    function scheduleRefresh() {
        clearRefreshTimer();
        if (quiet || !process.stdout.isTTY || !lastUpdatedAt) {
            return;
        }
        refreshTimer = setTimeout(() => {
            refreshTimer = null;
            render();
            scheduleRefresh();
        }, devUpdateRefreshDelay(lastUpdatedAt));
    }
    return {
        close() {
            clearRefreshTimer();
            this.finish();
        },
        finish() {
            if (wroteStatusLine && process.stdout.isTTY) {
                process.stdout.write("\n");
            }
            wroteStatusLine = false;
        },
        update(date = new Date()) {
            if (quiet || !process.stdout.isTTY) {
                return;
            }
            lastUpdatedAt = date;
            render();
            scheduleRefresh();
        }
    };
}
