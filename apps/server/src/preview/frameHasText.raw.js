((text) => {
  if (!document.body || document.body.innerText.includes(text)) return Boolean(document.body);
  const rendered = (el) =>
    Boolean(el) &&
    (el.checkVisibility() ||
      (getComputedStyle(el).display === "contents" &&
        !el.matches("details:not([open]) > :not(summary)") &&
        rendered(
          el.parentElement
            ? el.parentElement.shadowRoot
              ? el.assignedSlot
              : el.parentElement
            : el.getRootNode().host,
        )));
  const roots = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll("*"))
      if (el.shadowRoot && rendered(el)) roots.push(el.shadowRoot);
    if (!root.host) continue;
    const { visibility, whiteSpace } = getComputedStyle(root.host);
    const keepSpace = /^(?:pre(?:-wrap)?|break-spaces)$/.test(whiteSpace);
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
    for (const n of root.childNodes) {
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
        if (!body) {
          if (canSpace()) pendingSpace = true;
          continue;
        }
        if (s.startsWith(" ") && canSpace()) pendingSpace = true;
        if (body.startsWith("\n")) pendingSpace = false;
        flush(0);
        out += body;
        pendingSpace = s.endsWith(" ");
        continue;
      }
      if (n.nodeType !== 1) continue;
      const display = getComputedStyle(n).display;
      if (!display || (!n.checkVisibility() && display !== "contents")) continue;
      const inner = n.innerText;
      if (!inner) continue;
      const need = /^(?:inline|contents)/.test(display) ? 0 : n.tagName === "P" ? 2 : 1;
      if (n.tagName === "BR") pendingSpace = false;
      flush(need);
      out += inner;
      breakCount = need;
    }
    if (out.includes(text)) return true;
  }
  return false;
})(__text__);
