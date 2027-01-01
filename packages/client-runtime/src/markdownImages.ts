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

export function parseMarkdownImageDestination(url: string): string {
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
    const url = markdownMediaDestination(signedByHref.get(href) ?? href);
    const needsEscape = parseMarkdownImageDestination(url) !== url;
    if (url === href && !needsEscape) continue;
    let destination = url;
    let suffix = hrefs.size;
    // Standalone images also use the reverse map, and HTML entities can hide their URLs in source.
    while (destination !== href && (galleryIndex.has(destination) || hrefs.has(destination))) {
      destination = `${url}#t3-image-${suffix++}`;
    }
    // Escape only the Markdown source. Both block images and native taps use the parsed URL.
    replacements.set(href, needsEscape ? destination.replace(/[\\&]/g, "\\$&") : destination);
    hrefs.set(destination, href);
  }
  return { replacements, originalHref: (url: string) => hrefs.get(url) ?? url };
}
