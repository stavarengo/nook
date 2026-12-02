import { html, type Markup } from "../accounts/html.js";

/** Text cut to `max` characters, saying how long it really is, so one stored value cannot swamp a page. */
export function clip(value: string, max: number): string {
    return value.length > max ? `${value.slice(0, max)}… (${value.length.toLocaleString("en")} characters in all)` : value;
}

const UNITS = ["B", "KB", "MB", "GB", "TB"];

export function bytes(value: number): string {
    let amount = value;
    let unit = 0;
    while (amount >= 1024 && unit < UNITS.length - 1) {
        amount /= 1024;
        unit += 1;
    }
    return `${unit === 0 || amount >= 100 ? Math.round(amount) : amount.toFixed(1)} ${UNITS[unit]}`;
}

export function count(value: number, one: string, many = `${one}s`): string {
    return `${value.toLocaleString("en")} ${value === 1 ? one : many}`;
}

const stampFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC" });
const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function ago(time: number, now: number): string {
    const seconds = Math.round((now - time) / 1000);
    const say = (amount: number, name: string) => `${amount} ${name}${amount === 1 ? "" : "s"} ago`;
    if (seconds < 0 || seconds >= 30 * 86400) {
        return `on ${dayFormat.format(time)}`;
    }
    if (seconds < 45) {
        return "just now";
    }
    if (seconds < 3600) {
        return say(Math.max(1, Math.round(seconds / 60)), "minute");
    }
    return seconds < 86400 ? say(Math.round(seconds / 3600), "hour") : say(Math.round(seconds / 86400), "day");
}

/** A time as "3 hours ago"; the script adds the exact local time as a tooltip. */
export function since(time: number, now: number): Markup {
    return html`<time datetime="${new Date(time).toISOString()}">${ago(time, now)}</time>`;
}

/** A time to the second, in UTC until the script rewrites it in the viewer's zone. Text is shown when it is not a time. */
export function stamp(time: number | string): Markup {
    const date = new Date(time);
    return Number.isNaN(date.getTime()) ? html`${String(time)}` : html`<time datetime="${date.toISOString()}" data-show="stamp">${stampFormat.format(date)} UTC</time>`;
}

/** A stored value as one line of text: strings as they are, everything else as JSON. */
export function plain(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }
    try {
        return JSON.stringify(value) ?? String(value);
    }
    catch {
        return String(value);
    }
}
