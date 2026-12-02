export type CausalExecutionContext = {
    /**
     * Marks the latest requested generation as covered by the execution that is
     * about to take its state snapshot. Calls made after this point remain dirty
     * and force a follow-up execution.
     */
    capture(): number;
    /** True only while no later requested generation has superseded this snapshot. */
    isCurrent(): boolean;
};
export type CausalExecutionOutcome<Result> = {
    result: Result;
    status: "completed";
} | {
    error: unknown;
    status: "failed";
} | {
    status: "cancelled";
};
type Runner<Result> = (context: CausalExecutionContext) => Promise<Result>;
type Waiter<Result> = {
    carryOnInvalidate: boolean;
    generation: number;
    resolve: (outcome: CausalExecutionOutcome<Result>) => void;
};
type ReservedExecution<Result> = {
    admissionGeneration: number;
    generation: number;
    needsReplacementAdmission: boolean;
    runner: Runner<Result>;
};
type PendingExecution<Result> = {
    generation: number;
    needsReplacementAdmission: boolean;
    prepare?: () => Promise<void>;
    runner: Runner<Result>;
};
/**
 * Serializes causal work for one retained query. Requests that arrive before
 * an execution snapshots state are folded into that execution. Requests that
 * arrive after the snapshot are coalesced into exactly one follow-up using the
 * newest runner. Request promises never share the internal drain rejection.
 */
export class CausalExecutionOwner<Result = void> {
    lastDeliveredAuthRevision: number | null = null;
    #active: Promise<void> | null = null;
    #activeCoveredGeneration: number | null = null;
    #activeNeedsReplacementAdmission = false;
    #activeRunner: Runner<Result> | null = null;
    #cancelled = false;
    #pending: PendingExecution<Result> | null = null;
    #reserved: ReservedExecution<Result> | null = null;
    #requestedGeneration = 0;
    #settledGeneration = 0;
    #settledOutcome: CausalExecutionOutcome<Result> | null = null;
    #waiters: Waiter<Result>[] = [];
    get active(): boolean {
        return this.#active !== null;
    }
    get dirty(): boolean {
        return this.#pending !== null || this.#reserved !== null;
    }
    /** Marks an active snapshot stale before a replacement runner is available. */
    invalidate(): number {
        if (!this.#cancelled) {
            const generation = ++this.#requestedGeneration;
            this.#resolveWaiters((waiter) => !waiter.carryOnInvalidate, { status: "cancelled" });
            const hasWaiters = this.#waiters.length > 0;
            // Queue-time invalidation must never orphan an in-flight initial owner.
            // Reserve its runner, but do not execute it until the caller that owns
            // the causal plan has completed admission/auth preparation.
            if (hasWaiters && this.#activeRunner) {
                this.#reserved = {
                    admissionGeneration: generation,
                    generation,
                    needsReplacementAdmission: this.#activeNeedsReplacementAdmission,
                    runner: this.#activeRunner
                };
                this.#pending = null;
            }
            else if (hasWaiters && this.#reserved) {
                this.#reserved = { ...this.#reserved, admissionGeneration: generation, generation };
            }
            else if (hasWaiters && this.#pending) {
                this.#reserved = {
                    admissionGeneration: generation,
                    generation,
                    needsReplacementAdmission: this.#pending.needsReplacementAdmission,
                    runner: this.#pending.runner
                };
                this.#pending = null;
            }
            else {
                this.#pending = null;
                this.#reserved = null;
            }
        }
        return this.#requestedGeneration;
    }
    request(runner: Runner<Result>, options: {
        carryOnInvalidate?: boolean;
        beforeReserved?: () => Promise<void>;
        invalidationGeneration?: number;
        preserveReservedRunner?: boolean;
        reservedAdmission?: "owned" | "required";
    } = {}): Promise<CausalExecutionOutcome<Result>> {
        if (this.#cancelled) {
            return Promise.resolve({ status: "cancelled" });
        }
        const invalidationGeneration = options.invalidationGeneration;
        if (invalidationGeneration !== undefined) {
            if (invalidationGeneration <= this.#settledGeneration && this.#settledOutcome !== null) {
                return Promise.resolve(this.#settledOutcome);
            }
            if (options.carryOnInvalidate === false &&
                invalidationGeneration < this.#requestedGeneration &&
                invalidationGeneration !== this.#reserved?.admissionGeneration) {
                return Promise.resolve({ status: "cancelled" });
            }
            const outcome = new Promise<CausalExecutionOutcome<Result>>((resolve) => {
                this.#waiters.push({
                    carryOnInvalidate: options.carryOnInvalidate ?? true,
                    generation: invalidationGeneration,
                    resolve
                });
            });
            if ((this.#activeCoveredGeneration !== null &&
                invalidationGeneration <= this.#activeCoveredGeneration) ||
                (this.#pending !== null && invalidationGeneration <= this.#pending.generation)) {
                return outcome;
            }
            if (this.#reserved && invalidationGeneration < this.#reserved.admissionGeneration) {
                return outcome;
            }
            if (this.#reserved && invalidationGeneration === this.#reserved.admissionGeneration) {
                const reserved = this.#reserved;
                this.#reserved = null;
                this.#pending = {
                    generation: reserved.generation,
                    needsReplacementAdmission: reserved.needsReplacementAdmission,
                    prepare: reserved.needsReplacementAdmission ? options.beforeReserved : undefined,
                    runner: reserved.runner
                };
                this.#startDrain();
                return outcome;
            }
            this.#reserved = null;
            this.#requestedGeneration = Math.max(this.#requestedGeneration, invalidationGeneration);
            this.#pending = { generation: invalidationGeneration, needsReplacementAdmission: false, runner };
            this.#startDrain();
            return outcome;
        }
        const generation = ++this.#requestedGeneration;
        const outcome = new Promise<CausalExecutionOutcome<Result>>((resolve) => {
            this.#waiters.push({
                carryOnInvalidate: options.carryOnInvalidate ?? true,
                generation,
                resolve
            });
        });
        if (this.#reserved && options.preserveReservedRunner) {
            this.#reserved = { ...this.#reserved, generation };
            return outcome;
        }
        this.#reserved = null;
        this.#pending = {
            generation,
            needsReplacementAdmission: options.reservedAdmission === "required",
            runner
        };
        this.#startDrain();
        return outcome;
    }
    failInvalidation(generation: number, error: unknown): void {
        if (this.#cancelled) {
            return;
        }
        let settlementGeneration = generation;
        if (this.#reserved?.admissionGeneration === generation) {
            settlementGeneration = Math.max(settlementGeneration, this.#reserved.generation);
            this.#reserved = null;
        }
        if (this.#pending && this.#pending.generation <= generation) {
            this.#pending = null;
        }
        if (this.#activeCoveredGeneration !== null &&
            this.#activeCoveredGeneration === generation &&
            this.#requestedGeneration === generation) {
            this.#requestedGeneration += 1;
        }
        const outcome: CausalExecutionOutcome<Result> = { error, status: "failed" };
        if (settlementGeneration >= this.#settledGeneration) {
            this.#settledGeneration = settlementGeneration;
            this.#settledOutcome = outcome;
        }
        this.#settleThrough(settlementGeneration, outcome);
    }
    cancel(): void {
        this.#cancelled = true;
        this.#pending = null;
        this.#reserved = null;
        this.#settleThrough(Number.POSITIVE_INFINITY, { status: "cancelled" });
    }
    #startDrain() {
        if (this.#active) {
            return;
        }
        const active = this.#drain()
            .catch((error) => {
            this.#pending = null;
            this.#settleThrough(Number.POSITIVE_INFINITY, { error, status: "failed" });
        })
            .finally(() => {
            if (this.#active === active) {
                this.#active = null;
            }
            if (!this.#cancelled && this.#pending) {
                this.#startDrain();
            }
        });
        this.#active = active;
    }
    async #drain() {
        while (!this.#cancelled && this.#pending) {
            const current = this.#pending;
            this.#pending = null;
            this.#activeRunner = current.runner;
            this.#activeNeedsReplacementAdmission = current.needsReplacementAdmission;
            let coveredGeneration = current.generation;
            this.#activeCoveredGeneration = coveredGeneration;
            const context: CausalExecutionContext = {
                capture: () => {
                    coveredGeneration = this.#requestedGeneration;
                    this.#activeCoveredGeneration = coveredGeneration;
                    if (this.#pending && this.#pending.generation <= coveredGeneration) {
                        this.#pending = null;
                    }
                    if (this.#reserved && this.#reserved.generation <= coveredGeneration) {
                        this.#reserved = null;
                    }
                    return coveredGeneration;
                },
                isCurrent: () => !this.#cancelled && coveredGeneration === this.#requestedGeneration
            };
            let outcome: CausalExecutionOutcome<Result>;
            try {
                await current.prepare?.();
                outcome = { result: await current.runner(context), status: "completed" };
            }
            catch (error) {
                outcome = { error, status: "failed" };
            }
            finally {
                if (this.#activeRunner === current.runner) {
                    this.#activeRunner = null;
                }
                this.#activeCoveredGeneration = null;
                this.#activeNeedsReplacementAdmission = false;
            }
            if (this.#cancelled) {
                this.#settleThrough(Number.POSITIVE_INFINITY, { status: "cancelled" });
                return;
            }
            if (!context.isCurrent()) {
                continue;
            }
            this.#settledGeneration = coveredGeneration;
            this.#settledOutcome = outcome;
            this.#settleThrough(coveredGeneration, outcome);
        }
    }
    #settleThrough(generation: number, outcome: CausalExecutionOutcome<Result>) {
        this.#resolveWaiters((waiter) => waiter.generation <= generation, outcome);
    }
    /** Resolves every waiter that matches and keeps the rest queued. */
    #resolveWaiters(matches: (waiter: Waiter<Result>) => boolean, outcome: CausalExecutionOutcome<Result>) {
        const remaining: Waiter<Result>[] = [];
        for (const waiter of this.#waiters) {
            if (matches(waiter)) {
                waiter.resolve(outcome);
            }
            else {
                remaining.push(waiter);
            }
        }
        this.#waiters = remaining;
    }
}
