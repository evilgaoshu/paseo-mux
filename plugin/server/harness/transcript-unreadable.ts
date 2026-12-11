import type { TranscriptUnreadableReason } from "./types.js";

export interface UnreadableTranscriptNotice {
  title: string;
  description: string;
}

/** User-facing explanation for a native transcript that exists but cannot be read (see `TranscriptSnapshot.unreadable`). */
export function unreadableTranscriptNotice(reason: TranscriptUnreadableReason, label: string): UnreadableTranscriptNotice {
  if (reason === "oversized") {
    return {
      title: `The ${label} transcript is too large for Mux to follow`,
      description:
        "It has grown past Mux's transcript limits (64 MiB, 50,000 lines or entries, or one very large line), so this " +
        "conversation is read-only and no input will be sent. Keep working in the terminal, or start a fresh native " +
        "session and open that one from the Mux screen.",
    };
  }
  return {
    title: `The ${label} transcript cannot be read safely`,
    description:
      "The transcript file is a symlink, sits under a symlinked directory, or is not a regular file, and Mux refuses to " +
      "follow it, so this conversation is read-only and no input will be sent.",
  };
}

/** One-line prompt rejection for an unreadable transcript. */
export function unreadableTranscriptPromptError(reason: TranscriptUnreadableReason, label: string): string {
  const { title } = unreadableTranscriptNotice(reason, label);
  return reason === "oversized"
    ? `${title} (over 64 MiB, 50,000 lines or entries, or one very large line); input was not sent. Continue in the terminal or start a fresh native session.`
    : `${title} (symlink or non-regular file); input was not sent.`;
}
