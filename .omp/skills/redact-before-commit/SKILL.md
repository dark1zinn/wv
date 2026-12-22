---
name: redact-before-commit
description: MANDATORY before every git commit, amend or push in the wv repo. A pass that finds and strips user/account information (credentials, personal identifiers, recorded personal data, home paths) from everything about to be committed, including compressed and base64-encoded content.
---

# Redact before commit

wv is a public repository whose features log into the owner's Spotify and YouTube Music accounts, so tests and fixtures are easily recorded from real accounts. Run this pass **every time** before creating a commit (git or the eval `commit` namespace), amending, or pushing. It is not optional, even for "small" commits. A commit that hasn't had this pass must not be made.

## 1. Fix the scope

List exactly what the commit will contain: `git diff --cached --name-only` plus any untracked/unstaged paths the commit tool will pick up (for the eval `commit` namespace, the files in `commit.draft()`). Include binary, compressed (`.gz`, `.zip`, `.br`), image metadata and fixture files: they are the usual leak.

## 2. Build the term list

Collect the concrete values that identify the user or grant access, from the session and the machine. Keep them, one per line, in `.git/info/redact-denylist`: it is local to this clone and never committed. Add new values as they show up (new accounts, playlist ids, names seen in recordings). Never put these values in a committed file, including this skill or the scanner. Never put credential values in it either; the scanner's generic shapes cover those.

- Credentials: cookie values (`sp_dc`, `SAPISID`, `SID`, `__Secure-*`…), OAuth access/refresh tokens, API keys, client secrets, private keys, `Authorization` headers, session ids, signed URLs.
- Identifiers: account usernames/handles, display names, emails, user/channel/account ids, ids of the user's private objects (playlists, documents, repos, devices), phone numbers, real names of other people seen in their data.
- Machine data: the OS username, absolute home paths (`/home/<user>`, `/Users/<user>`), hostnames, local IPs, serial numbers.

Allowed without asking: values already public in the project itself (the repo URL/owner, the git author identity in existing history) and values the user explicitly approved for this commit.

## 3. Scan, decoded

Scan every file in scope, case-insensitively, for the term list **and** for generic secret shapes:

```sh
bun .omp/skills/redact-before-commit/scan.ts --terms .git/info/redact-denylist -- $(git diff --cached --name-only)
```

The `.githooks/pre-commit` hook runs the same scan (`scan.ts --staged`) on the index; it is a backstop, not a replacement for this pass. Strings that are public on purpose (the repo URL with the owner's name) go in `.git/info/redact-allowlist`, which is also never committed. The one committed list is `.githooks/redact-public`, which CI reads too: only addresses of public services that look like emails (`git@github.com`), never anything about a person.

`scan.ts` decompresses `.gz`, scans the text, decodes every base64/base64url run of 16+ chars and every percent-encoded string and scans those bytes too, and flags credential shapes (JWTs, bearer tokens, private-key headers, cookie assignments, emails, home paths). It prints `file  kind  term(masked)` and exits 1 on any hit. If the tool can't read a format, inspect it by hand (unzip, `strings`, exiftool).

Then read the diff of every recorded/generated data file yourself: a scanner only finds values you know about. Recorded API responses copied from the user's account are personal data even when no single field matches (their likes, history, library contents, messages).

## 4. Strip

- Credentials: remove; never replace with "redacted but real-looking" values.
- Recorded fixtures: prefer hand-written fixtures that keep the observed shape. If a recording must stay: trim to a few items, replace every id with a consistent fake of the same shape, replace personal content with public data, delete opaque blobs (tracking params, protobuf/base64 context, feedback tokens, continuation tokens), set user-state fields (like status, play counts) to neutral values. In this repo, YouTube Music recordings go through `test/fixtures/ytm/scrub.ts` (used by `scripts/record-ytm-fixtures.ts`).
- Paths: use `$HOME`/relative paths in code and tests.
- Fix the generator (recording script, logger) too, so the leak can't come back.

Re-run step 3 until it reports nothing.

## 5. Report

In the reply that follows the commit, state that the redaction pass ran: files scanned, terms/patterns used (masked) and the result. If account-derived data (even scrubbed) is still in the commit, show the user the list of those files and what they contain, and get explicit approval before committing.
