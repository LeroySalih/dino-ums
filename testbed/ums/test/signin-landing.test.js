// Where UMS's own sign-in lands (Leroy, Dec 11 2026): site admins on the Site
// admin page, a school's admin on that school's page, unless the sign-in was
// for somewhere in particular.
import { test } from "node:test";
import assert from "node:assert/strict";
import { landingAfterSignIn } from "../src/websession.js";

const SCHOOL = "e628b7fa-afed-4389-bd23-63508d75c9c5";
const OTHER = "11111111-2222-4333-8444-555555555555";

test("a site admin signing in with no particular target lands on /admin", () => {
  assert.equal(landingAfterSignIn(null, { isPlatformAdmin: true }), "/admin");
  assert.equal(landingAfterSignIn("", { isPlatformAdmin: true }), "/admin");
  // The home page's "Sign in" buttons go via /account.
  assert.equal(landingAfterSignIn("/account", { isPlatformAdmin: true }), "/admin");
  // A bad target falls back to the default, so the same.
  assert.equal(landingAfterSignIn("//evil.example/x", { isPlatformAdmin: true }), "/admin");
  // Site admin wins over being a school's admin too.
  assert.equal(landingAfterSignIn("/account", { isPlatformAdmin: true, adminSchoolIds: [SCHOOL] }), "/admin");
});

test("the admin of one school lands on that school's page", () => {
  assert.equal(landingAfterSignIn("/account", { adminSchoolIds: [SCHOOL] }), `/school/${SCHOOL}`);
  assert.equal(landingAfterSignIn(null, { adminSchoolIds: [SCHOOL] }), `/school/${SCHOOL}`);
});

test("the admin of several schools lands on /account, which lists them", () => {
  assert.equal(landingAfterSignIn("/account", { adminSchoolIds: [SCHOOL, OTHER] }), "/account");
});

test("unseen notices are shown on /account first", () => {
  assert.equal(landingAfterSignIn("/account", { isPlatformAdmin: true, hasNotices: true }), "/account");
  assert.equal(landingAfterSignIn("/account", { adminSchoolIds: [SCHOOL], hasNotices: true }), "/account");
});

test("an explicit target (join link, school page, account sub-page) is kept", () => {
  for (const p of [`/school/${OTHER}`, "/join/ABC123", "/account/join-requests", "/admin/schools?q=x", "/account?done=x"]) {
    assert.equal(landingAfterSignIn(p, { isPlatformAdmin: true }), p);
    assert.equal(landingAfterSignIn(p, { adminSchoolIds: [SCHOOL] }), p);
  }
});

test("everyone else is unchanged", () => {
  assert.equal(landingAfterSignIn(null), "/account");
  assert.equal(landingAfterSignIn("/account", { isPlatformAdmin: false, adminSchoolIds: [] }), "/account");
  assert.equal(landingAfterSignIn(`/school/${SCHOOL}`), `/school/${SCHOOL}`);
  assert.equal(landingAfterSignIn("//evil.example/x"), "/account");
});

test("someone who must agree to new Terms does that first, then lands where they were going", () => {
  assert.equal(landingAfterSignIn("/account", { termsDue: true }), "/account/terms?next=%2Faccount");
  assert.equal(landingAfterSignIn("/account/children/new", { termsDue: true }), "/account/terms?next=%2Faccount%2Fchildren%2Fnew");
  assert.equal(landingAfterSignIn(null, { termsDue: true, isPlatformAdmin: true }), "/account/terms?next=%2Fadmin");
  for (const p of ["/account/terms?app=x", "/account/close"]) assert.equal(landingAfterSignIn(p, { termsDue: true }), p);
});
