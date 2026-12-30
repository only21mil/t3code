((text) => {
  if (!document.body || document.body.innerText.includes(text)) return Boolean(document.body);
  const closedChild = (el) => el.matches("details:not([open]) > :not(summary)");
  const filledSlot = (el) => el?.tagName === "SLOT" && el.assignedNodes().length > 0;
  const rendered = (el) =>
    Boolean(el) &&
    (el.checkVisibility() ||
      (getComputedStyle(el).display === "contents" &&
        !closedChild(el) &&
        !filledSlot(el.parentElement) &&
        rendered(
          el.parentElement
            ? el.parentElement.shadowRoot
              ? el.assignedSlot
              : el.parentElement
            : el.getRootNode().host,
        )));
  const preSpace = /^(?:pre(?:-wrap)?|break-spaces)$/;
  const inlineDisplay = /^(?:inline|contents)/;
  const roots = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll("*"))
      if (el.shadowRoot && rendered(el)) roots.push(el.shadowRoot);
    if (!root.host) continue;
    let out = "";
    let breakCount = 0;
    let pendingSpace = false;
    const canSpace = () => Boolean(out) && !breakCount && !out.endsWith("\n") && !out.endsWith(" ");
    const flush = (needBreak) => {
      const breaks = Math.max(breakCount, needBreak);
      if (out) out += breaks > 0 ? "\n".repeat(breaks) : pendingSpace ? " " : "";
      breakCount = 0;
      pendingSpace = false;
    };
    const walk = (container, { visibility, whiteSpace }) => {
      const keepSpace = preSpace.test(whiteSpace);
      for (const n of container.childNodes) {
        if (n.nodeType === 3) {
          if (visibility !== "visible" || !n.data) continue;
          if (keepSpace) {
            flush(0);
            out += n.data.replace(/\r\n?/g, "\n");
            continue;
          }
          const s =
            whiteSpace === "pre-line"
              ? n.data
                  .replace(/\r\n?/g, "\n")
                  .replace(/[ \t\f]+/g, " ")
                  .replace(/ ?\n ?/g, "\n")
              : n.data.replace(/[ \t\n\f\r]+/g, " ");
          const body = s.replace(/^ | $/g, "");
          if (s.startsWith(" ") && canSpace()) pendingSpace = true;
          if (!body) continue;
          if (body.startsWith("\n")) pendingSpace = false;
          flush(0);
          out += body;
          pendingSpace = s.endsWith(" ");
          continue;
        }
        if (n.nodeType !== 1) continue;
        const style = getComputedStyle(n);
        const { display, visibility: elVis } = style;
        if (!display || (!n.checkVisibility() && display !== "contents")) continue;
        if (!n.shadowRoot && (display === "contents" || elVis !== "visible")) {
          if (!filledSlot(n) && !closedChild(n)) walk(n, style);
          continue;
        }
        if (n.tagName === "BR") {
          pendingSpace = false;
          flush(0);
          out += "\n";
          continue;
        }
        const need =
          elVis !== "visible" || inlineDisplay.test(display) ? 0 : n.tagName === "P" ? 2 : 1;
        // Element.innerText uses the live flat-tree layout, so sibling-collapsed edge
        // spaces (e.g. <div>A</div><span> B </span> -> "B") are already trimmed while
        // white-space: pre* descendants remain intact.
        const inner = n.innerText;
        if (!inner) {
          if (need > 0) breakCount = Math.max(breakCount, need);
          continue;
        }
        flush(need);
        out += inner;
        breakCount = need;
      }
    };
    walk(root, getComputedStyle(root.host));
    if (out.includes(text)) return true;
  }
  return false;
})(__text__);
