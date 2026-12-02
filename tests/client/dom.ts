// The few DOM nodes preact needs to render: elements, text, attributes,
// listeners. Enough for components under test, nothing like a real DOM.
import type { FakeDocument } from "./browser.ts";

class FakeNode extends EventTarget {
    parentNode: FakeElement | null = null;
    get nextSibling(): FakeNode | null {
        const siblings = this.parentNode?.childNodes ?? [];
        return siblings[siblings.indexOf(this) + 1] ?? null;
    }
    get textContent(): string {
        return "";
    }
}

class FakeText extends FakeNode {
    readonly nodeType = 3;
    data: string;
    constructor(data: string) {
        super();
        this.data = String(data);
    }
    override get textContent(): string {
        return this.data;
    }
}

export class FakeElement extends FakeNode {
    readonly nodeType = 1;
    readonly localName: string;
    readonly namespaceURI: string;
    readonly childNodes: FakeNode[] = [];
    readonly attributes = new Map<string, string>();
    style: { cssText: string; setProperty(name: string, value: string): void; [name: string]: unknown } = { cssText: "", setProperty() {} };
    // `"onclick" in element` tells preact to listen for the lowercase event name.
    onclick = null;
    constructor(localName: string, namespaceURI = "http://www.w3.org/1999/xhtml") {
        super();
        this.localName = localName;
        this.namespaceURI = namespaceURI;
    }
    get firstChild(): FakeNode | null {
        return this.childNodes[0] ?? null;
    }
    override get textContent(): string {
        return this.childNodes.map((child) => child.textContent).join("");
    }
    insertBefore(child: FakeNode, reference: FakeNode | null): FakeNode {
        child.parentNode?.removeChild(child);
        const index = reference ? this.childNodes.indexOf(reference) : -1;
        this.childNodes.splice(index === -1 ? this.childNodes.length : index, 0, child);
        child.parentNode = this;
        return child;
    }
    appendChild(child: FakeNode): FakeNode {
        return this.insertBefore(child, null);
    }
    removeChild(child: FakeNode): FakeNode {
        const index = this.childNodes.indexOf(child);
        if (index >= 0) this.childNodes.splice(index, 1);
        child.parentNode = null;
        return child;
    }
    remove(): void {
        this.parentNode?.removeChild(this);
    }
    setAttribute(name: string, value: unknown): void {
        this.attributes.set(name, String(value));
    }
    removeAttribute(name: string): void {
        this.attributes.delete(name);
    }
    getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
    }
    hasAttribute(name: string): boolean {
        return this.attributes.has(name);
    }
    /** Every descendant element with this tag name, in document order. */
    findAll(localName: string): FakeElement[] {
        return this.childNodes.flatMap((child) => child instanceof FakeElement
            ? [...(child.localName === localName ? [child] : []), ...child.findAll(localName)]
            : []);
    }
    find(localName: string): FakeElement {
        const [found] = this.findAll(localName);
        if (!found) throw new Error(`No <${localName}> rendered.`);
        return found;
    }
}

/** Adds node creation to the fake document and returns a container to render into. */
export function installDom(document: FakeDocument): FakeElement {
    const documentElement = new FakeElement("html");
    Object.assign(document, {
        documentElement,
        createElement: (localName: string) => new FakeElement(localName),
        createElementNS: (namespaceURI: string, localName: string) => new FakeElement(localName, namespaceURI),
        createTextNode: (data: string) => new FakeText(data)
    });
    const body = new FakeElement("body");
    documentElement.appendChild(body);
    return body;
}

/** A primary-button click a user makes, cancelable like a real one. */
export function click(element: FakeElement, modifiers: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey", boolean>> = {}): Event {
    const event = Object.assign(new Event("click", { cancelable: true, bubbles: true }), { button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...modifiers });
    element.dispatchEvent(event);
    return event;
}
