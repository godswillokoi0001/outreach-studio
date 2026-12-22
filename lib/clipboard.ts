// Copy-to-clipboard that reports the truth. Callers must only show
// "Copied" when this resolves true; a denied permission or an insecure
// context resolves false so the UI can tell the user to copy manually
// instead of claiming success that never happened.
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
