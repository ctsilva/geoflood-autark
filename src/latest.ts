// Asynchronous work that a newer request makes obsolete: reading a point that the user has since replaced, or opening a
// map that the user has since closed. Each request takes a ticket; only the newest ticket is still current, so work
// that finishes late can tell that it must not touch the screen.

export class Latest {
  private count = 0;

  /** Start a request: the returned function says whether it is still the newest one. */
  start(): () => boolean {
    const mine = ++this.count;
    return () => mine === this.count;
  }

  /** Make every pending request obsolete (the point was cleared, the split view closed). */
  cancel() {
    this.count++;
  }
}

/**
 * Something that takes a while to start and that the user can cancel meanwhile, such as the right map of the split
 * view: at most one start runs at a time, and a start that was cancelled disposes of what it made when that is ready.
 */
export class Opening<T> {
  private item: T | null = null;
  private pending: Promise<T | null> | null = null;
  private readonly latest = new Latest();

  constructor(private readonly dispose: (item: T) => void) {}

  /**
   * The item, started by `start` unless it is open or starting already. `ready` runs once, when the start that is
   * still wanted finishes. Resolves to null when it was cancelled; a failed start rejects, and can be tried again.
   */
  open(start: () => Promise<T>, ready: (item: T) => void): Promise<T | null> {
    if (this.item) return Promise.resolve(this.item);
    if (this.pending) return this.pending;
    const current = this.latest.start();
    const pending: Promise<T | null> = start().then(item => {
      if (!current()) {
        this.dispose(item);
        return null;
      }
      this.item = item;
      ready(item);
      return item;
    }).finally(() => {
      // A later start may own the slot by now: only this one's own entry is cleared.
      if (this.pending === pending) this.pending = null;
    });
    this.pending = pending;
    return pending;
  }

  /** Cancel a start in progress and dispose of the open item. */
  close() {
    this.latest.cancel();
    this.pending = null;
    if (this.item) this.dispose(this.item);
    this.item = null;
  }
}
