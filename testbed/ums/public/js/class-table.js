// The "Classes each app covers" grid (src/web.js classChoiceSection): classes
// in rows, apps in columns. Find and sort move or hide rows, never remove
// them. Each tick is saved straight away (Leroy, Dec 6 2026); if a save is
// refused, the tick goes back and the reason is shown.
for (const form of document.querySelectorAll("form[data-class-grid]")) {
  const tools = form.querySelector(".ct-tools");
  const filter = form.querySelector("input[name=ct-filter]");
  const sort = form.querySelector("select[name=ct-sort]");
  const tbody = form.querySelector("tbody");
  const shown = form.querySelector(".ct-shown");
  const saved = form.querySelector(".ct-saved");
  const saveBtn = form.querySelector(".ct-save");
  const csrf = form.querySelector("input[name=csrf]")?.value ?? "";
  const tickUrl = form.dataset.tickUrl;
  if (!tools || !filter || !sort || !tbody) continue;
  tools.hidden = false;
  const rows = [...tbody.rows];
  const label = (r) => r.dataset.label ?? "";
  const covered = (r) => [...r.querySelectorAll("input[type=checkbox]")].some((b) => b.checked);
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

  function apply() {
    const q = filter.value.trim().toLowerCase();
    const how = sort.value;
    const ordered = [...rows].sort((a, b) => {
      if (how === "covered" && covered(a) !== covered(b)) return covered(a) ? -1 : 1;
      const c = collator.compare(label(a), label(b));
      return how === "za" ? -c : c;
    });
    let visible = 0;
    for (const r of ordered) {
      const match = !q || label(r).toLowerCase().includes(q);
      r.hidden = !match || (how === "covered-only" && !covered(r));
      if (!r.hidden) visible++;
      tbody.appendChild(r);
    }
    if (shown) shown.textContent = visible === rows.length ? `${rows.length} classes` : `Showing ${visible} of ${rows.length} classes`;
  }
  filter.addEventListener("input", apply);
  sort.addEventListener("change", apply);
  apply();

  if (!tickUrl || !window.fetch) continue;
  if (saveBtn) saveBtn.hidden = true;
  if (saved) saved.hidden = false;
  const say = (text, bad = false) => { if (saved) { saved.textContent = text; saved.classList.toggle("ct-over", bad); } };
  tbody.addEventListener("change", async (e) => {
    const box = e.target;
    if (!(box instanceof HTMLInputElement) || box.type !== "checkbox") return;
    const [app, classId] = [box.dataset.app, box.value.slice(box.value.lastIndexOf(":") + 1)];
    box.disabled = true;
    say("Saving…");
    try {
      const res = await fetch(tickUrl, { method: "POST", credentials: "same-origin",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ csrf, app, class_id: classId, on: box.checked ? "yes" : "no" }) });
      const out = await res.json().catch(() => ({ ok: false, error: "Not saved. Reload the page and try again." }));
      if (!res.ok || !out.ok) throw new Error(out.error || "Not saved.");
      const count = form.querySelector(`.ct-count[data-app="${CSS.escape(app)}"]`);
      if (count) count.textContent = out.status;
      say("Saved.");
    } catch (err) {
      box.checked = !box.checked;
      say(err.message, true);
    } finally {
      box.disabled = false;
      if (sort.value === "covered-only") apply();
    }
  });
}
