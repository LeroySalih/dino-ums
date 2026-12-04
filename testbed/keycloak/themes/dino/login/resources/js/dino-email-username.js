// Registration form: teachers sign up with an email (Leroy, Dec 4), so the
// username is their email. Keycloak's "Email as username" setting can't be on,
// because pupils who join by class link may pick a username with no email.
// So on this page the username box is hidden and copies the email as it's typed.
// Without JavaScript, or when Keycloak reports a problem with the username, the box stays visible.
(() => {
  if (document.body.dataset.pageId !== "login-register") return;
  const user = document.getElementById("username");
  const email = document.getElementById("email");
  if (!user || !email || user.getAttribute("aria-invalid") === "true") return;
  user.closest(".kp-field")?.setAttribute("hidden", "");
  const copy = () => { user.value = email.value.trim().toLowerCase(); };
  email.addEventListener("input", copy);
  email.form?.addEventListener("submit", copy);
  copy();
})();
