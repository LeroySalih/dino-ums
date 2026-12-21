// Find-as-you-type for a table (Leroy, Dec 11 2026): an input with
// data-filter-rows="<tbody id>" hides the rows whose data-label doesn't
// contain the text. Without scripts the same input filters when its form is
// sent, so this only makes it quicker.
for (const input of document.querySelectorAll("input[data-filter-rows]")) {
  const id = input.dataset.filterRows;
  const tbody = document.getElementById(id);
  if (!tbody) continue;
  const rows = [...tbody.rows];
  const count = document.querySelector(`[data-filter-count="${id}"]`);
  const none = document.querySelector(`[data-filter-none="${id}"]`);
  const first = count?.textContent ?? "";
  const noun = count?.dataset.noun ?? "rows";
  const apply = () => {
    const q = input.value.trim().toLowerCase();
    let shown = 0;
    for (const r of rows) {
      r.hidden = Boolean(q) && !(r.dataset.label ?? "").toLowerCase().includes(q);
      if (!r.hidden) shown++;
    }
    if (count) count.textContent = q ? `Showing ${shown} of ${rows.length} ${noun}.` : first;
    if (none) none.hidden = shown > 0;
  };
  input.addEventListener("input", apply);
  apply();
}
