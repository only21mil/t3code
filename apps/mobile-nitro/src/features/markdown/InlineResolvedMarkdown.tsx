import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useImageAssetUrlState } from "../../state/assets.ts";
import { Markdown, type MarkdownProps } from "./Markdown.tsx";
import { inlineImageLinks, rewriteInlineMarkdownImageUrls } from "./markdownDocument.ts";

/** Resolves one inline/nested host image URL inside a list, blockquote, or table for T3MarkdownView. */
function InlineImageAssetResolver(props: {
  readonly environmentId: EnvironmentId;
  readonly href: string;
  readonly resource: AssetResource;
  readonly srcFragment: string;
  readonly onResolved: (href: string, signedUrl: string | null) => void;
}) {
  const state = useImageAssetUrlState(props.environmentId, props.resource);
  const signedUrl = state._tag === "Success" ? state.url + props.srcFragment : null;
  const { href, onResolved } = props;
  useEffect(() => {
    onResolved(href, signedUrl);
  }, [href, onResolved, signedUrl]);
  return null;
}

export interface InlineAssetEntry {
  readonly href: string;
  readonly resource: AssetResource;
  readonly srcFragment: string;
}

export function InlineResolvedMarkdown({
  environmentId,
  inlineAssets,
  inlineHrefs,
  galleryIndex,
  onImagePress,
  renderImage,
  ...props
}: MarkdownProps & {
  readonly environmentId: EnvironmentId;
  readonly inlineAssets: ReadonlyArray<InlineAssetEntry>;
  readonly inlineHrefs?: ReadonlySet<string>;
  readonly galleryIndex?: ReadonlyMap<string, number>;
}) {
  const [signedByHref, setSignedByHref] = useState<ReadonlyMap<string, string>>(() => new Map());
  const onResolved = useCallback((href: string, signedUrl: string | null) => {
    setSignedByHref((prev) => {
      if (signedUrl === null) {
        if (!prev.has(href)) return prev;
        const next = new Map(prev);
        next.delete(href);
        return next;
      }
      if (prev.get(href) === signedUrl) return prev;
      const next = new Map(prev);
      next.set(href, signedUrl);
      return next;
    });
  }, []);

  const resolved = useMemo<Pick<MarkdownProps, "text" | "onImagePress" | "renderImage">>(() => {
    if (!inlineHrefs || !galleryIndex) {
      return {
        text: rewriteInlineMarkdownImageUrls(props.text, signedByHref),
        onImagePress,
        renderImage,
      };
    }
    // A standalone image can share its destination with a rewritten inline image.
    const { text, originalHref } = inlineImageLinks(
      props.text,
      signedByHref,
      inlineHrefs,
      galleryIndex,
    );
    return {
      text,
      onImagePress: onImagePress && ((url) => onImagePress(originalHref(url))),
      renderImage:
        renderImage &&
        ((image, index) => renderImage({ ...image, url: originalHref(image.url) }, index)),
    };
  }, [props.text, signedByHref, inlineHrefs, galleryIndex, onImagePress, renderImage]);

  return (
    <>
      {inlineAssets.map((entry) => (
        <InlineImageAssetResolver
          key={entry.href}
          environmentId={environmentId}
          href={entry.href}
          resource={entry.resource}
          srcFragment={entry.srcFragment}
          onResolved={onResolved}
        />
      ))}
      <Markdown {...props} {...resolved} />
    </>
  );
}
