import { useEffect, useState } from "react";

/** The window width from which a wizard session's campaign document sits beside the conversation; narrower, it opens as a dialog. */
export const DOCKED_DOCUMENT_QUERY = "(min-width: 1400px)";

/** Whether the window is wide enough for the campaign document beside the conversation now. */
export function dockedDocumentNow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(DOCKED_DOCUMENT_QUERY).matches;
}

/** Whether the window is wide enough for the campaign document beside the conversation, following every resize. */
export function useDockedDocument(): boolean {
  const [docked, setDocked] = useState(dockedDocumentNow);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(DOCKED_DOCUMENT_QUERY);
    const update = () => setDocked(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return docked;
}
