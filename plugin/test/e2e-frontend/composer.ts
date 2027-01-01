import type { Locator, Page } from "playwright";

/**
 * The text input of the chat composer on screen. Paseo 0.21.1 renders a `textarea`, 0.23.0 a contenteditable
 * prompt editor marked `data-prompt-editor`; `click`, `fill` and key presses work on both.
 */
export function chatComposer(page: Page): Locator {
  return page.locator("textarea:visible, [data-prompt-editor]:visible").first();
}

/** The draft as the composer holds it. The 0.23.0 prompt editor renders one child element per line. */
export function composerText(page: Page): Promise<string> {
  return chatComposer(page).evaluate((input) =>
    input instanceof HTMLTextAreaElement ? input.value : Array.from(input.children, (line) => line.textContent ?? "").join("\n"),
  );
}

/**
 * Wait until Paseo has caught up with what was typed. Its web composer passes the draft and cursor to the `/`
 * menu only after a paint, and an open menu takes Enter, Shift+Enter included (#746). A key pressed while the
 * menu is behind is dropped: the skill is not picked, or the line break is lost.
 */
export async function composerPainted(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0))));
}
