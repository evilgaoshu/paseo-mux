/** What a transcript snapshot says about its user rows only so that submitted prompts can be matched to them. */
export interface UserRowSnapshot {
  /** Full recorded text, by item id, of the user rows whose displayed `text` was cut. */
  uncutUserText?: Readonly<Record<string, string>>;
  /** By item id of a row shown as the slash command `/<name> args`: every name that runs it, the row's own first. */
  userCommandNames?: Readonly<Record<string, readonly string[]>>;
}
