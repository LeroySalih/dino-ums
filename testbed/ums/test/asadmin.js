// Only school admins make classes (Leroy, Dec 16 2026). For tests that are about
// something else and need a teacher with a class: the same person, as an admin
// for this one call. createClass makes whoever calls it the class's teacher.
export const asAdmin = (ctx) => ({ ...ctx, caps: [...ctx.caps, ...ctx.caps.filter((c) => c.r === "teacher").map((c) => ({ r: "school_admin", school: c.school }))] });
