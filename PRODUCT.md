# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

**Primary: the academy student.** A native Spanish speaker with intermediate-to-upper-intermediate English (high B1 to B2) who is working toward C1. They get access through an academy or a teacher and use the product to practise speaking between classes, usually alone, on a phone or a laptop, out loud.

Individuals who pay for their own account are also customers, with the same level and the same goal.

**The teacher** has groups of students, sees how they are doing and gives them missions (see Capabilities and Constraints).

## Product Purpose

English Tutor is a voice tutor for spoken English. The student talks, the tutor answers out loud, keeps the conversation going and corrects what matters. It exists so that a student gets real speaking practice, with correction, in the hours when no teacher is there.

Success is a student who speaks more accurately and more naturally over time, and who comes back to practise between classes.

## Positioning

Three things together, which a general language app does not offer:

1. **Made for Spanish speakers.** The tutor listens for the mistakes Spanish produces in English: sentences built the Spanish way, false friends, wrong prepositions, "b" for "v", an "e" before words starting with "s", syllable-by-syllable rhythm. This exists today.
2. **A tutor that remembers you.** Mistakes and vocabulary carry over from one session to the next, and each session leaves something written to review. **Mistakes: built.** Each session ends in a written summary, and what it corrects comes back in later conversations until the student gets it right on three separate days. **Not built yet:** vocabulary does not carry over; it stays in the summary.
3. **Made for academies and groups.** Access is by invitation, with an admin and an hourly limit per person. Teachers have groups, see what each group needs and assign missions. This exists today.

## Operating Context

- A session is a live voice conversation. The student needs a microphone and, on a public server, HTTPS.
- The student chooses what to practise: a mission (a scene with a goal, played twice), free conversation, strict corrections, pronunciation, work and meetings, or a job interview. They also choose an American or British accent.
- The tutor speaks only English, and switches to Spanish only when the student asks for an explanation in Spanish.
- Corrections are few on purpose: one or two per turn (up to three in strict mode), so the student keeps talking.
- The student tries first: when they could fix a mistake themselves, the tutor points at it and waits, and gives the answer only if they do not get it in one try.
- In a mission nothing is corrected during the scene. The corrections come right after it, just before the second try.
- A check-in every four weeks shows what has changed, with the student's own words then and now.
- A session can be paused and resumed. It ends by itself after five minutes of silence.
- Conversations are saved per person and can be re-read or deleted on the History page.
- New accounts need an invite link that an admin creates.

## Capabilities and Constraints

Confirmed, in the code today:

- Voice conversation on the Gemini Live API, with a written transcript of both sides.
- Accounts with email and password, invites, an admin page, and an hourly usage limit per person that the admin can change.
- Everyone shares one API key, so usage has a real cost per minute and limits are part of the product.
- No password reset by email yet.
- The tutor assumes one level for everyone (upper-intermediate). This is intended: the product serves that level only.

Sold both ways: to individuals and to academies or companies.

Explicitly undecided:

- **Language of the interface.** Everything is in English today. English, Spanish, or a choice has not been decided.
- **How much the teacher sees.** Built on 2026-12-28 with a careful default, for the owner to confirm: days practised, missions and corrected mistakes since joining, never conversations, and only after the student accepts.
- **Who lets students in.** Each new account still needs an invite from an admin; a teacher's group link does not create accounts.
- **Plans and prices.** How usage limits map to what people pay.

## Brand Commitments

- Name: English Tutor.
- The interface is light unless the person picks dark on the Account page. It never follows the device's theme. Decided by the owner on 2026-12-24; the dark option was added on 2026-12-27.
- Voice of the copy: plain and warm, addressed to "you", short sentences, no exclamation marks, no emoji. A correction is shown as what you said and a more natural way to say it, never as a mark or a score.

## Evidence on Hand

- The tutor's instructions and the five practice modes: `index.html` (`BASE_PROMPT`, `MODES`). The missions and check-ins: `missions.js`.
- The running app: `index.html`, `login.html`, `history.html`, `admin.html`, `style.css`.
- No testimonials, user numbers, learning results, prices or academy customers are on record. Do not invent any.

## Product Principles

1. **The student does the talking.** Anything that makes them speak less, or stop to operate the interface, is a cost.
2. **Correct what matters, not everything.** Confidence and fluency come first; a correction has to earn the interruption.
3. **Nothing learned should be lost.** What the tutor corrects should be there to review after the session and should come back in the next one.
4. **Specific to Spanish speakers.** When a choice is between general and specific to this learner, choose specific.
5. **Simple for the person who gives access.** An academy should be able to bring a group in without help.
