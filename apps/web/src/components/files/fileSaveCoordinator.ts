import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

export interface FileSaveCoordinatorOptions<A, E> {
  readonly debounceMs: number;
  readonly canPersist?: () => boolean;
  readonly persist: (contents: string) => Promise<AtomCommandResult<A, E>>;
  readonly onPendingChange: (pending: boolean) => void;
  /** Return false when another editor has newer unsaved contents. */
  readonly onConfirmed: (contents: string) => boolean | void;
  /** Called for every write that does not succeed; the draft stays pending. */
  readonly onFailed?: (result: AtomCommandResult<A, E>) => void;
  /** Called when a write pass ends with nothing further scheduled. */
  readonly onSettled?: () => void;
}

export class FileSaveCoordinator<A = unknown, E = unknown> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latestContents = "";
  private latestRevision = 0;
  private confirmedRevision = 0;
  private lastChangeAt = 0;
  private saving = false;
  private sentContents = "";
  private disposed = false;
  private flushing = false;
  /** Set when the editor flushes or closes during a write, so a failed write of the newest draft is retried once. */
  private retryFailedWrite = false;
  /** Incremented by discard() so an in-flight write for an abandoned draft is ignored on settlement. */
  private writeGeneration = 0;
  private sentGeneration = 0;

  constructor(private readonly options: FileSaveCoordinatorOptions<A, E>) {}

  change(contents: string): void {
    if (this.disposed) return;
    this.flushing = false;
    this.retryFailedWrite = false;
    this.latestContents = contents;
    this.latestRevision += 1;
    this.lastChangeAt = Date.now();
    this.options.onPendingChange(true);
    this.schedule(this.options.debounceMs);
  }

  /** The newest contents not yet written, which is the last write this coordinator will make. */
  get unconfirmedContents(): string | null {
    return this.latestRevision === this.confirmedRevision ? null : this.latestContents;
  }

  /** Whether the running write sends text that the newest draft has already replaced. */
  get isWritingOlderDraft(): boolean {
    const newest = this.unconfirmedContents;
    return (
      this.saving &&
      newest !== null &&
      (this.sentGeneration !== this.writeGeneration || newest !== this.sentContents)
    );
  }

  /** Writes the newest draft now instead of after the debounce, then any draft queued behind it. */
  flush(): void {
    this.clearTimer();
    this.flushing = true;
    this.retryFailedWrite = this.saving;
    void this.persistLatest();
  }

  /** Forgets the draft, so no later flush writes it and any in-flight write is ignored when it settles. */
  discard(): void {
    const hadPendingPass = this.timer !== null || this.flushing;
    this.clearTimer();
    this.writeGeneration += 1;
    this.flushing = false;
    this.retryFailedWrite = false;
    this.confirmedRevision = this.latestRevision;
    this.options.onPendingChange(false);
    if (!this.saving && hadPendingPass) this.settle();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.retryFailedWrite = this.saving;
    if (this.latestRevision > 0) void this.persistLatest();
  }

  private schedule(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.persistLatest();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private async persistLatest(): Promise<void> {
    if (this.saving) return;
    if (this.latestRevision === this.confirmedRevision || this.options.canPersist?.() === false) {
      this.settle();
      return;
    }

    this.saving = true;
    const contents = this.latestContents;
    this.sentContents = contents;
    const sentRevision = this.latestRevision;
    const sentGeneration = this.writeGeneration;
    this.sentGeneration = sentGeneration;
    const result = await this.options.persist(contents);
    if (sentGeneration !== this.writeGeneration) {
      this.saving = false;
      if (this.latestRevision === this.confirmedRevision) {
        this.settle();
        return;
      }
      this.scheduleNextWrite();
      return;
    }

    const succeeded = result._tag === "Success";
    // An undo back to the text that was just saved leaves nothing to send.
    const revision =
      succeeded && contents === this.latestContents ? this.latestRevision : sentRevision;
    let confirmed = false;
    if (succeeded) {
      this.confirmedRevision = revision;
      confirmed = this.options.onConfirmed(contents) !== false;
    } else {
      this.options.onFailed?.(result);
    }

    this.saving = false;
    const wroteLatest = revision === this.latestRevision;
    const retry = this.retryFailedWrite && !succeeded && wroteLatest;
    // Keep the retry for the newest draft when an older write finished first.
    if (wroteLatest) this.retryFailedWrite = false;
    if (wroteLatest && !retry) {
      if (confirmed) this.options.onPendingChange(false);
      this.settle();
      return;
    }

    this.scheduleNextWrite();
  }

  private scheduleNextWrite(): void {
    const remainingDebounce = Math.max(
      0,
      this.options.debounceMs - (Date.now() - this.lastChangeAt),
    );
    if (this.disposed || this.flushing) {
      void this.persistLatest();
    } else {
      this.schedule(remainingDebounce);
    }
  }

  private settle(): void {
    this.flushing = false;
    this.retryFailedWrite = false;
    this.options.onSettled?.();
  }
}
