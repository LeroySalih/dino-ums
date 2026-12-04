// "Show password" tick boxes: <input type="checkbox" data-show-password="id1 id2">.
document.addEventListener("change", (event) => {
  const box = event.target.closest("input[data-show-password]");
  if (!box) return;
  for (const id of box.dataset.showPassword.split(/\s+/)) {
    const field = document.getElementById(id);
    if (field) field.type = box.checked ? "text" : "password";
  }
});
