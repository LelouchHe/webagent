import DOMPurify from "dompurify";
import { applyStoredImageAspectRatio } from "./stored-image.ts";

export function sanitizeToFragment(html: string): DocumentFragment {
  // Return DOM directly so streaming updates don't serialize and reparse it.
  const fragment = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true, mathMl: true },
    RETURN_DOM_FRAGMENT: true,
  });
  for (const image of fragment.querySelectorAll<HTMLImageElement>(
    "img.agent-image[width][height]",
  )) {
    applyStoredImageAspectRatio(image);
  }
  return fragment;
}
