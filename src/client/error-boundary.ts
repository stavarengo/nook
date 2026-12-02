import { Component, h, type ComponentChildren } from "preact";
export type ErrorBoundaryProps = {
    children: ComponentChildren;
    fallback?: (error: Error, retry: () => void) => ComponentChildren;
};
type ErrorBoundaryState = {
    error: Error | null;
    revision: number;
};
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
    override state: ErrorBoundaryState = { error: null, revision: 0 };
    static override getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
        return { error };
    }
    retry: () => void = () => {
        this.setState((state) => ({ error: null, revision: state.revision + 1 }));
    };
    render({ children, fallback }: ErrorBoundaryProps, { error, revision }: ErrorBoundaryState): ComponentChildren {
        if (error) {
            if (fallback) {
                return fallback(error, this.retry);
            }
            return h("main", { style: "font-family: sans-serif; margin: 3rem auto; max-width: 40rem; padding: 0 1.5rem" }, [
                h("h1", null, "The app query failed"),
                h("pre", { style: "overflow-wrap: anywhere; white-space: pre-wrap" }, error.message),
                h("button", { onClick: this.retry, type: "button" }, "Retry")
            ]);
        }
        return h("div", { key: revision }, children);
    }
}
