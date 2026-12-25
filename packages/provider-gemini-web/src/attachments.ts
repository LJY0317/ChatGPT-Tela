import { BrowserPageTransitionTimeoutError, observePageTransition, type BrowserMemoryFile, type BrowserPageAutomation } from "@tela/browser-host";
import { geminiDiagnostic } from "./diagnostics";

/** Gemini keeps one picture input in the page; its documents input lists file extensions instead. */
const IMAGE_INPUT = 'input[type="file"][accept*="image/*"]';
const UPLOAD_TIMEOUT_MS = 60_000;

interface AttachmentSnapshot { readonly count: number; readonly uploading: number }

function inspectGeminiAttachments(): AttachmentSnapshot {
  const previews = Array.from(document.querySelectorAll("uploader-file-preview"));
  return { count: previews.length,
    uploading: previews.filter(preview => preview.querySelector('[role="progressbar"]')).length };
}

/** Adds the pictures to the message box and returns once Gemini has uploaded every one of them. */
export async function attachGeminiImages(
  page: BrowserPageAutomation, files: readonly BrowserMemoryFile[], signal: AbortSignal,
): Promise<void> {
  const started = Date.now();
  const inspect = (owner: AbortSignal) => page.evaluate<undefined, AttachmentSnapshot>(
    inspectGeminiAttachments.toString(), undefined, owner);
  if ((await inspect(signal)).count > 0) throw new Error("Gemini message box already holds attachments; nothing was sent");
  if (!page.setFileInputFiles) throw new Error("The browser cannot attach files to a Gemini message; nothing was sent");
  geminiDiagnostic("web_attachment_started", { file_count: files.length });
  await page.setFileInputFiles(IMAGE_INPUT, files, signal);
  let last: AttachmentSnapshot = { count: 0, uploading: 0 };
  try {
    await observePageTransition(page, async (_page, owner) => {
      last = await inspect(owner);
      return last.count === files.length && last.uploading === 0 ? true : undefined;
    }, { idleTimeoutMs: UPLOAD_TIMEOUT_MS }, signal);
  } catch (error) {
    if (!(error instanceof BrowserPageTransitionTimeoutError)) throw error;
    geminiDiagnostic("web_attachment_timeout", { file_count: files.length, preview_count: last.count, uploading_count: last.uploading });
    throw new Error(`Gemini did not finish uploading the pictures (${last.count - last.uploading} of ${files.length} ready); nothing was sent`, { cause: error });
  }
  geminiDiagnostic("web_attachment_verified", { file_count: files.length, duration_ms: Date.now() - started });
}
