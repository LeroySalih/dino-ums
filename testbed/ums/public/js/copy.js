// "Copy" buttons (data-copy="text to copy"). Hidden until this script runs,
// so pages without scripts just show the text to select by hand.
for (const btn of document.querySelectorAll("button[data-copy]")) {
  btn.hidden = false;
  const label = btn.textContent;
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Select and copy it";
    }
    setTimeout(() => { btn.textContent = label; }, 2000);
  });
}
