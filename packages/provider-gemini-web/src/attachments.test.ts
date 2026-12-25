import { expect, test } from "bun:test";
import type { BrowserMemoryFile, BrowserPageAutomation } from "@tela/browser-host";
import { attachGeminiImages } from "./attachments";
import { withGeminiDom } from "./dom-fixture";

const file = (name: string): BrowserMemoryFile => ({ name, mimeType: "image/png", bytes: new Uint8Array([1]) });
const addPreviews = `count => { for (let i = 0; i < count; i++) document.body.insertAdjacentHTML("beforeend",
  '<uploader-file-preview><div role="progressbar"></div></uploader-file-preview>'); }`;
const finishOne = `() => document.querySelector('uploader-file-preview [role="progressbar"]').remove()`;

test("pictures are ready only after every upload finished, and existing attachments are never mixed in", async () => {
  await withGeminiDom("<rich-textarea></rich-textarea>", async page => {
    const selectors: string[] = [];
    const surface: BrowserPageAutomation = { ...page, async setFileInputFiles(selector, files) {
      selectors.push(selector);
      await page.evaluate(addPreviews, files.length);
    } };
    let settled = false;
    const attached = attachGeminiImages(surface, [file("a.png"), file("b.png")], new AbortController().signal)
      .then(() => { settled = true; });
    while (await page.evaluate<undefined, number>(`() => document.querySelectorAll("uploader-file-preview").length`, undefined) < 2) await Bun.sleep(5);
    await page.evaluate(finishOne, undefined);
    await Bun.sleep(100);
    expect(settled).toBe(false);
    await page.evaluate(finishOne, undefined);
    await attached;
    expect(selectors).toEqual(['input[type="file"][accept*="image/*"]']);

    await expect(attachGeminiImages(surface, [file("c.png")], new AbortController().signal)).rejects.toThrow("already holds attachments");
    expect(selectors).toHaveLength(1);
  });
}, 20_000);
