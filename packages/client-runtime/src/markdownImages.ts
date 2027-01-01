import {
  decodeMarkdownString,
  normalizeMarkdownLinkDestination,
  splitMarkdownLinkSearchAndHash,
} from "@t3tools/shared/markdownLinks";

export {
  classifyMarkdownImageSource,
  type MarkdownImageSource,
} from "@t3tools/shared/markdownLinks";

export function markdownImageSourceFragment(source: string): string {
  return splitMarkdownLinkSearchAndHash(normalizeMarkdownLinkDestination(source)).hash;
}

export function decodeMarkdownImageDestination(url: string): string {
  return /^(?:https?:)?\/\//i.test(url) ? decodeMarkdownString(url) : url;
}

/** Keep pipes inside table cells and leave URL ampersands literal for the Android renderer. */
export function markdownMediaDestination(url: string): string {
  return url
    .replace(/[\r\n]/g, "")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/\|/g, "%7C");
}

/** Native taps carry only the displayed URL. Distinguish shared assets without changing the request. */
export function inlineImageDestinations(
  signedByHref: ReadonlyMap<string, string>,
  inlineHrefs: ReadonlySet<string>,
  galleryIndex: ReadonlyMap<string, number>,
) {
  const replacements = new Map<string, string>();
  const hrefs = new Map<string, string>();
  for (const href of inlineHrefs) {
    let url = markdownMediaDestination(signedByHref.get(href) ?? href);
    // Keep literal references intact on a second Markdown pass without escaping query separators.
    if (decodeMarkdownImageDestination(url) !== url) {
      url = url.replace(/[\\;]/g, encodeURIComponent);
    }
    if (url === href) continue;
    let destination = url;
    let suffix = hrefs.size;
    // Standalone images also use the reverse map, and HTML entities can hide their URLs in source.
    while (galleryIndex.has(destination) || hrefs.has(destination)) {
      destination = `${url}#t3-image-${suffix++}`;
    }
    replacements.set(href, destination);
    hrefs.set(destination, href);
  }
  return {
    replacements,
    originalHref: (url: string) => hrefs.get(url) ?? url,
  };
}
