# Parents' email addresses

Leroy, Dec 30 2026, for version 1.1. Code: `src/parentcontacts.js` and `src/parentcontactpages.js`
(the class table), `src/parentverify.js` (the email and its links), migration 066. Tests:
`test/parent-contacts.test.js`, `test/parent-verify.test.js`.

His request, in short: a teacher picks a class and types a mother's and a father's address for each
pupil; the parent confirms by a link in an email that the child is theirs; UMS writes only to
confirmed addresses; the rest are red; addresses are encrypted; every email goes to one person.

**State: the class table works. The email, its links and everything behind them work on the preview only**
(`mayAsk` in `src/parentway.js`: `NODE_ENV=preview` and `UMS_PARENT_EMAILS=on`, both set in
`deploy/preview.compose.yml`). On every other server they are off whatever is set, until the school
agreement and the privacy wording that cover them are approved. **If the class table is live before they are opened there, the
addresses typed before then need a fresh 30 days first**, or the old ones are deleted at once.

No email leaves the preview: UMS there refuses any mail server but the preview's own mailbox (`src/mailer.js`), which has
no relay set. Read them at `/mail`; "Delete all" there clears them.

One way out exists, for trying a real email: `deploy/preview/real-email.sh`, run on the preview server, keeps one address
and a sending-only Resend key in `.env.preview`. UMS's emails to exactly that address then also go out. Keycloak's emails and
every other address stay in the mailbox. Live servers ignore it. While the key is there, code on the preview could read it, so
`--off` takes it away and the key is deleted at Resend.

## The class table

- `/account/parent-emails`: a teacher sees the classes they teach, a school admin every class of the
  school. Not for classes without a school. The database checks the same (row level security).
- An address belongs to the **pupil**, so every class they are in shows the same one.
- All or nothing: with a mistake in one box nothing is saved. A box nobody touched is left alone, and
  a box a colleague changed since the page was opened is shown first.
- Needs the school's agreement. With parent access off, addresses can be cleared but not added.
- **Encrypted**: `parent_contact.email_sealed` (AES-256-GCM, `UMS_FIELD_KEYS`), with a keyed
  fingerprint to find the same address again. No key set: nothing is saved, and the page says so.
  After a new key is put first, UMS seals every address again at the next start. A parent's
  "unsubscribe" or "report" for an address the school has since cleared counts only while the key it
  was made with is still set.
- Each box starts as Mother or Father, and can be called Guardian or Other.
- **A school admin can block parents for a pupil, or lock one of the two boxes** (the school's Parents
  section). Blocked: no emails, and links give nothing until it is lifted. Locked: nothing can be typed in that box.
  A lock doesn't stop a link made with a code.
- The audit log has the pupil's id and the box, never an address. The school's export has the
  addresses; the pupil's own and a teacher's don't. They are deleted with the pupil.

## Changing or clearing an address ends the access made through it

Suggested by mr-salih ltd on data protection grounds; **not Leroy's decision yet**
(`ENDS_ACCESS` in `src/parentcontacts.js` switches it off).

- The parent link made through the address (`guardianship.confirmed_via = 'parent_email'`) ends at once.
  The teacher is warned first, box by box, and nothing is saved until they agree. The new address
  starts as not verified.
- Links made with a code stay. So does a link the parent has since made again with a code.
- Not a change: the same address in capitals or with spaces, or moved to the pupil's other box.
- Audit: `guardianship.remove` with `because: parent_email_changed`. The school's admins get one email
  each, within 10 minutes, with how many and no names.
- **The parent changes the address on their own account:** nothing ends and the school's box keeps what
  the school typed. The link belongs to the account, not to the address. (UMS has no page for this.)
- The same wrong address typed for a brother or sister is changed there separately. The admins' email
  says to look.

## The email and its three links

- One button for the whole class, one on each row. Both save first. The teacher then sees every address again, with a
  tick each; a likely typing mistake (gmial.com) starts unticked. Afterwards the page says how many went and how many
  were skipped, and why.
- It names the child by **first name** and the school, in the text only. The class is on the page behind
  the link. A pupil with no first name gets no email.
- **Verified**, **Report an issue**, **Unsubscribe from updates**. Opening a link does nothing; its page has a
  button. "Verified" works for 14 days. All three stop when the address is changed or cleared.
- **Report**: "not this child's parent" deletes the address there; "something else" keeps it, not verified. Either
  way access through it ends, no more emails go there about that child, and the school's admins and the teacher who
  sent it are told. Other children are not touched.
- **Unsubscribe**: for this child, or for all the parent's children **at this school**. "All" also marks the child in the
  email. Works without verifying. Only the parent can take it back, with a button on the same page. Typing the
  address again doesn't. Kept as a keyed fingerprint: the child's mark goes with the pupil, "all" goes when nothing
  else at the school has that fingerprint.
- **Sending again** (Leroy, Dec 30 2026): the button on a row always sends again. The class button leaves out addresses
  that got an email in the last 24 hours, says how many, and has a link to include them. The page shows when the last
  one went. At most three emails to one address in 24 hours and ten in all
  (data protection advice from mr-salih ltd, not yet Leroy's decision). The page says why it stops and what to do; clearing the
  address and typing it again starts the count again. Two presses within a minute count as one. Earlier links
  keep working for their own 14 days, and a new email doesn't give new tries at the username or code. An address nobody confirms is deleted after 30 days
  (only while the emails are switched on).

### What the parent types (stays, on live too: Leroy, Dec 30 2026)

- The child's username, `<school>.<pupil ID>` too. The email and the page say which of the two the parent
  needs, what it is in general words and who to ask, never the username or the code itself. A wrong answer says how many
  tries are left.
- **A code instead** where there is no username or it holds a part of the child's name, because the email gives the first
  name; the username is refused there. A part is three letters in a row of a first or family name, or the whole
  of a two-letter name. The initials in an ID UMS made (`ae47`) and the school's code in front don't count.
- Staff see the code in the class table, and in a list right after sending, and must not email it to the address being checked. It is worked out
  from the field key and stored nowhere.
- **Five wrong answers in all for an address**, over every email and link. Then no link works, the admins and
  the teacher get an email, and staff check the address, clear it and type it again.
- After the right answer the page shows the class. The parent ticks parental responsibility and the terms,
  chooses a password (or keeps the account they have), and sees the child's progress.

## The old parent codes stop when this opens

Leroy, Dec 30 2026. One switch decides both (`src/parentway.js`), so a server never has neither: codes stop only where the emails are on
and can go. Parents who linked with a code stay linked. A pupil has two boxes, so a third adult can't be linked any more.

## Every email goes to one person (design rule 40)

`send()` in `src/mailer.js` is the only way out, and refuses a list, a name with an address, Cc and Bcc.
`UMS_ALERT_EMAIL` may hold several addresses: each gets its own email. UMS can't tell a mailing list from a
person, so don't put a group's address there.

## Not built

- Updates to parents: version 1.1 sends none (Leroy, Dec 30 2026), and the pages say so. Unsubscribe stops later updates, not emails
  about the parent's own account. When it does, only to an address that is verified, not
  unsubscribed and not reported. When a parent link is removed or an address reported, the other must follow.
