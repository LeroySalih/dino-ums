// The sign-up wizard (src/wizard.js). Every step works without this file; it adds
// "Show password" and moves the "Check your email" page on by itself.
document.querySelectorAll("input[data-show-password]").forEach((box) => {
  box.checked = false;
  box.closest("label").hidden = false;
  box.addEventListener("change", () => {
    const field = document.getElementById(box.dataset.showPassword);
    if (field) field.type = box.checked ? "text" : "password";
  });
});

const waiting = document.querySelector("[data-wizard-poll]");
if (waiting) {
  const started = Date.now();
  const ask = async () => {
    try {
      const res = await fetch(waiting.dataset.wizardPoll, { cache: "no-store" });
      if (res.ok && !(await res.json()).waiting) return location.reload();
    } catch { /* offline for a moment: ask again */ }
    // Every 3 seconds at first, then more slowly.
    setTimeout(ask, Date.now() - started < 300_000 ? 3000 : 15_000);
  };
  setTimeout(ask, 3000);
}
