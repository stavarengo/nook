/** Markup that `html` inserts as is. Only `html` itself makes one. */
export class Markup {
    constructor(readonly value: string) {}
    toString(): string {
        return this.value;
    }
}

function escape(value: unknown): string {
    return String(value).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

/** A template whose interpolated values are escaped, except Markup and arrays of it. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Markup {
    let out = strings[0];
    values.forEach((value, index) => {
        const items = Array.isArray(value) ? value : [value];
        out += items.map((item) => item instanceof Markup ? item.value : item === null || item === undefined || item === false ? "" : escape(item)).join("");
        out += strings[index + 1];
    });
    return new Markup(out);
}

/** The fields of a form post. */
export async function readForm(request: Request): Promise<URLSearchParams> {
    return new URLSearchParams(await request.text());
}
