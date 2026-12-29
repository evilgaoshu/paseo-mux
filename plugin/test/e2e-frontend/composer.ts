import type { Locator, Page } from "playwright";

/**
 * The text input of the chat composer on screen. Paseo 0.21.1 renders a `textarea`, 0.23.0 a contenteditable
 * prompt editor marked `data-prompt-editor`; `click`, `fill` and key presses work on both.
 */
export function chatComposer(page: Page): Locator {
  return page.locator("textarea:visible, [data-prompt-editor]:visible").first();
}
