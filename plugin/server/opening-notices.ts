import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { CONFIG_ANNOUNCE_DELAY_MS } from "./session-types.js";

type NoticeEvent = Extract<ProviderEvent, { type: "session.notice" }>;

/**
 * Paseo writes the notices a session emits while opening only to a timeline that this open created or imported (a new,
 * bound or imported chat). A reopened chat keeps its timeline, so Paseo drops them: they are sent once more when it
 * listens. Each reopen adds its own row; nothing records what an earlier one showed.
 */
export class OpeningNotices {
  /** Notices still to send again; null when this open needs none. */
  private held: NoticeEvent[] | null = null;
  private collecting = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly emit: (event: NoticeEvent) => void) {}

  /** A reopen: keep what it says until `session.ready`. */
  collect(): void {
    this.held = [];
    this.collecting = true;
  }

  /** Every event the session emits. A later notice with the same id, or its dismissal, replaces a held one. */
  note(event: ProviderEvent): void {
    if (!this.held || event.type !== "session.notice") return;
    this.forget(event.notice.id);
    if (this.collecting && !event.notice.dismissed) this.held.push(event);
  }

  forget(id: string): void {
    this.held &&= this.held.filter((event) => event.notice.id !== id);
  }

  /** The chat changed: nothing held says how it is now. */
  clear(): void {
    this.held &&= [];
  }

  /** `session.ready` was sent; Paseo subscribes a few awaits later. */
  sendLater(): void {
    this.collecting = false;
    if (!this.held?.length) return this.close();
    this.timer = setTimeout(() => {
      const held = this.held ?? [];
      this.close();
      for (const event of held) this.emit(event);
    }, CONFIG_ANNOUNCE_DELAY_MS);
    this.timer.unref();
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.held = null;
    this.collecting = false;
  }
}
