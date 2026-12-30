((text) => {
  if (!document.body || document.body.innerText.includes(text)) return Boolean(document.body);
  const rendered = (el) =>
    Boolean(el) &&
    (el.checkVisibility() ||
      (getComputedStyle(el).display === "contents" &&
        !el.matches("details:not([open]) > :not(summary)") &&
        rendered(el.assignedSlot ?? el.parentElement ?? el.getRootNode().host)));
  const roots = [document];
  for (const root of roots) {
    for (const el of root.querySelectorAll("*"))
      if (el.shadowRoot && rendered(el)) roots.push(el.shadowRoot);
    if (!root.host) continue;
    const style = getComputedStyle(root.host);
    const out = Array.from(root.childNodes, (n) => {
      if (n.nodeType === 3 && style.visibility === "visible")
        return /^pre/.test(style.whiteSpace) ? n.data : n.data.replace(/\s+/g, " ");
      const display = n.nodeType === 1 ? getComputedStyle(n).display : "";
      if (!display || (!n.checkVisibility() && display !== "contents") || !n.innerText) return "";
      return /^(?:inline|contents)/.test(display) ? n.innerText : `\n${n.innerText}\n`;
    }).join("");
    const norm = out.replace(/ *\n[ \n]*/g, "\n");
    if (norm.replace(/^\n|\n$/g, "").includes(text)) return true;
  }
  return false;
})(__text__);
