# ADR 0005: Decisions on the brief's open questions

**Status:** accepted (2026-12-05)

**Context.** The brief leaves these open. Each decision below follows a short survey of how Indian recruitment boards (SSC, UPSC, NTA, TNPSC, KEA) handle the same question, plus OWASP access-control guidance. Most process detail comes from secondary sources (coaching and news sites summarising official notices).

| # | Question | Decision | Why |
|---|---|---|---|
| 1 | How is a fee waiver verified? | Accepted on self-declaration at application, so the fee settles at once and the applicant can be allocated. The claim stays `claimed` until document verification marks it `verified` or `rejected`. A rejected claim cancels candidature, which withdraws the admit card and result (invariant 8). No fee is collected after the fact. | SSC and TNPSC verify late and cancel false claims "at any stage". Holding 9 lakh applicants as pending would block allocation for nothing. |
| 2 | How are duplicate applications stopped? | Unique mobile number (a unique DB index; 409 with the existing id). Production would use One-Time Registration with mobile and email OTP, plus ID-document dedup. | It stops casual double applications and double charges. Aadhaar dedup needs legal authorisation a demo cannot claim. |
| 3 | How do people log in? | Candidates use application id + date of birth (rate limited). Staff use seeded username + password. Both get a short-lived signed token in an HttpOnly cookie. Access is denied by default, and candidate routes use the token's own application id, never one from the URL. | This matches Indian exam portals. Per-object ownership checks are how OWASP says to prevent IDOR, and they enforce invariant 10 in one place. |
| 4 | Can allocation run again after admit cards are issued? | No. The issued allocation is frozen. A cancelled centre moves only its own candidates into spare seats (scenario 3); they get new card versions and their old ones are revoked. | The brief says "without disturbing anyone else", and NTA, CLAT and GATE re-issue only affected candidates' cards. |
| 5 | What is in the admit card QR? | A public verify URL with a signed token (HMAC over the card id). The verify page checks the signature, then the database, so a replaced or revoked card shows INVALID. It shows only status, exam, centre, shift and a masked roll number: no name, photo or DOB. | Anyone can check it with a phone. The signature stops forgeries, the database lookup catches replacements, and showing nothing personal keeps invariant 10. |
| 6 | Who sees results? | Candidates see their own scorecard after logging in with application id + DOB. The public page lists qualified roll numbers and cut-offs only, with no names or marks. | This follows SSC practice, stricter on personal data. |

**Consequences.**
- Auth (decision 3) lands with deployment.
- Decision 4 means `POST /admin/allocation/runs` is refused once a release exists. The centre-cancel flow (scenario 3) is its own operation.

**Sources:**
- SSC CHSL notice (2023): ssc.nic.in
- TNPSC instructions to candidates: tnpsc.gov.in
- UPSC OTR (ThePrint, 2022)
- NTA NEET centre changes (careers360)
- GATE 2026 centre change (collegedunia)
- KEA QR verification (careers360)
- OWASP Authorization and IDOR prevention cheat sheets
