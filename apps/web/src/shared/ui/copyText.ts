/**
 * Copies text to the clipboard and says whether it worked. The async clipboard exists only on secure pages (HTTPS or
 * localhost); elsewhere, or when it is refused, the text is copied through a hidden selection. Never throws.
 */
export async function copyText(text: string): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch { /* refused: try the selection copy */ }
  }
  if (typeof document === "undefined") return false;
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    try { return document.execCommand("copy"); } finally { area.remove(); }
  } catch {
    return false;
  }
}
