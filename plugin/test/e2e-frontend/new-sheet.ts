import type { Page } from "playwright";

export interface SheetFooter {
  label: string;
  summary: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
  height: number;
  /** The button, and not something over it, is what a tap on its middle lands on. */
  hittable: boolean;
}

const PRIMARY = "/^(Start .+|Resume .+|Open terminal|Create pane)$/";

/** The `+ New` primary button and the line beside it, as they are now: nothing is scrolled to reach them. */
export async function sheetFooter(page: Page): Promise<SheetFooter | null> {
  return await page.evaluate<SheetFooter | null>(`(() => {
    const button = [...document.querySelectorAll("button, [role='button']")]
      .filter((el) => ${PRIMARY}.test(el.getAttribute("aria-label") || "") && el.getBoundingClientRect().height > 0)
      .at(-1);
    if (!button) return null;
    const box = button.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return {
      label: button.getAttribute("aria-label"),
      summary: button.parentElement?.querySelector("[aria-live='polite']")?.innerText ?? "",
      left: box.left, right: box.right, top: box.top, bottom: box.bottom, height: box.height,
      hittable: Boolean(hit && button.contains(hit)),
    };
  })()`);
}

/** Scrolls the body to the sheet's last option and reports whether it is then clear of the footer and can be used. */
export async function reachLastOption(page: Page): Promise<boolean> {
  const name = page.locator("input[aria-label='Name']").last();
  await name.scrollIntoViewIfNeeded();
  const footer = await sheetFooter(page);
  const box = await name.boundingBox();
  if (!footer || !box || box.y + box.height > footer.top) return false;
  return await name.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return el.contains(el.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  });
}
