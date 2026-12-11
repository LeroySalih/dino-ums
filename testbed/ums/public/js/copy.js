// "Copy" buttons (data-copy="text to copy"). Hidden until this script runs,
// so pages without scripts just show the text to select by hand.
// An icon button (data-copied-icon) shows a tick and says "Copied" in its tooltip
// and accessible name; a text button changes its words.
for (const btn of document.querySelectorAll("button[data-copy]")) {
  btn.hidden = false;
  const icon = btn.dataset.copiedIcon;
  const before = { html: btn.innerHTML, text: btn.textContent, label: btn.getAttribute("aria-label"), title: btn.getAttribute("title") };
  const show = (words, html) => {
    if (icon) {
      btn.innerHTML = html ?? before.html;
      btn.setAttribute("aria-label", words);
      btn.setAttribute("title", words);
    } else btn.textContent = words;
  };
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      show("Copied", icon);
    } catch {
      show("Select and copy it");
    }
    setTimeout(() => {
      if (icon) {
        btn.innerHTML = before.html;
        btn.setAttribute("aria-label", before.label ?? "");
        btn.setAttribute("title", before.title ?? "");
      } else btn.textContent = before.text;
    }, 2000);
  });
}
