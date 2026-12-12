import { BackendError } from "./types.js";

/** A backend client's dispose flag and abort signal; every request signal is combined with it. */
export class DisposeScope {
  disposed = false;
  private disposeReason: unknown = undefined;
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
    if (this.disposed) return;
    this.disposed = true;
    this.disposeReason = reason;
    this.disposeController.abort(reason);
  }

  /**
   * Build the rejection error for an aborted request, preserving a typed `BackendError`
   * (such as `ClientRetiredError`) from either this scope's dispose reason or the abort signal.
   */
  abortError(fallbackMessage: string, signal?: AbortSignal): BackendError {
    if (this.disposed && this.disposeReason instanceof BackendError) {
      return this.disposeReason;
    }
    if (signal?.reason instanceof BackendError) {
      return signal.reason;
    }
    return new BackendError("aborted", fallbackMessage);
  }
}
