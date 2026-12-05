// Filter and sort for the "Classes <app> covers" tables (src/web.js
// licensedClassesForm). Rows are only hidden or moved, never removed, so
// hidden classes keep their ticks when the form is saved.
for (const form of document.querySelectorAll("form[data-class-table]")) {
  const tools = form.querySelector(".ct-tools");
  const filter = form.querySelector("input[name=ct-filter]");
  const sort = form.querySelector("select[name=ct-sort]");
  const tbody = form.querySelector("tbody");
  const count = form.querySelector(".ct-count");
  const shown = form.querySelector(".ct-shown");
  // No data-limit: the app has no class cap, so just count the ticks.
  const limit = form.dataset.limit ? Number(form.dataset.limit) : null;
  if (!tools || !filter || !sort || !tbody) continue;
  tools.hidden = false;
  const rows = [...tbody.rows];
  const label = (r) => r.dataset.label ?? "";
  const ticked = (r) => r.querySelector("input[type=checkbox]")?.checked ?? false;
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

  function apply() {
    const q = filter.value.trim().toLowerCase();
    const how = sort.value;
    const ordered = [...rows].sort((a, b) => {
      if (how === "covered" && ticked(a) !== ticked(b)) return ticked(a) ? -1 : 1;
      const c = collator.compare(label(a), label(b));
      return how === "za" ? -c : c;
    });
    let visible = 0;
    for (const r of ordered) {
      const match = !q || label(r).toLowerCase().includes(q);
      r.hidden = !match || (how === "covered-only" && !ticked(r));
      if (!r.hidden) visible++;
      tbody.appendChild(r);
    }
    if (shown) shown.textContent = visible === rows.length ? `· ${rows.length} classes` : `· showing ${visible} of ${rows.length} classes`;
  }
  function counted() {
    const n = rows.filter(ticked).length;
    if (count) {
      count.textContent = limit === null ? `${n} ticked` : `${n} of ${limit} ticked`;
      count.classList.toggle("ct-over", limit !== null && n > limit);
    }
  }
  filter.addEventListener("input", apply);
  sort.addEventListener("change", apply);
  tbody.addEventListener("change", () => { counted(); if (sort.value === "covered-only") apply(); });
  apply();
  counted();
}
