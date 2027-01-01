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

/** Keep pipes inside table cells and ordinary query separators literal for Android. */
export function markdownMediaDestination(url: string): string {
  const destination = url
    .replace(/[\r\n]/g, "")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/\|/g, "%7C");
  if (!/^(?:https?:)?\/\//i.test(destination)) return destination;
  // A second Markdown parse must leave the tap URL intact, including literal character references.
  return destination.replace(/\\|&#?[a-z\d]+;/gi, (token) => {
    if (token === "\\") return "%5C";
    return decodeMarkdownString(token) === token ? token : `%26${token.slice(1)}`;
  });
}

/** Taps carry only the rendered URL. Give distinct sources of one asset unique fragments. */
export function markdownImageDestinations(
  signedByHref: ReadonlyMap<string, string>,
  inlineHrefs: ReadonlySet<string>,
  galleryIndex: ReadonlyMap<string, number>,
) {
  const replacements = new Map<string, string>();
  const hrefs = new Map<string, string>();
  for (const href of inlineHrefs) {
    const url = markdownMediaDestination(signedByHref.get(href) ?? href);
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
