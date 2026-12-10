/** A backend client's dispose flag and abort signal; every request signal is combined with it. */
export class DisposeScope {
  disposed = false;
  private readonly disposeController = new AbortController();

  /** The dispose signal alone, for shared fetches that no single caller may cancel. */
  get signal(): AbortSignal {
    return this.disposeController.signal;
  }

  /** `signal` combined with the dispose signal, or the dispose signal alone. */
  effectiveSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
  }

  /** Mark the scope disposed and abort its signal with `reason`. A second call keeps the first reason. */
  dispose(reason: unknown): void {
    this.disposed = true;
    this.disposeController.abort(reason);
  }
}
