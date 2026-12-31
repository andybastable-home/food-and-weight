# Learnings: Fresh start

Newest entries supersede older ones. Add to the end and leave old entries as they are.

## 2026-12-30 11:48, planning
Google's deprecations page (https://aistudio.google.com/docs/deprecations) says gemini-2.5-flash requests have been routed to gemini-3.5-flash-lite since 2026-12-01, and gemini-3.5-flash requests are routed to gemini-3.6-flash. So app v1.7.0 is not running the models it names, and "Try with Gemini 2.5" really calls 3.5 Flash-Lite.

## 2026-12-30 11:48, planning
Google's docs list gemini-3.8-flash, gemini-3.6-flash, gemini-3.5-flash-lite and gemini-3.1-flash-lite as stable. Default thinking is medium on both Flash models and minimal on both Flash-Lite models. 3.8 Flash cannot go below low. Not confirmed: image input on these models, the generateContent field name for the thinking level, and free-tier daily limits (Google only shows those in AI Studio). Blogs claim roughly 20 requests a day for Flash and 500 for Flash-Lite; treat that as a rumour.

## 2026-12-30 11:48, planning
geminiGenerate() in app.js has no timeout or AbortController, so a stalled request leaves the button on the hourglass until the browser gives up.

## 2026-12-30 11:48, planning
On v1.7.0, a day with breakfast logged and dinner missing counts as a complete day with a big deficit in computeRollingDeficit and computeWeeklyOutlook. weeklyNetDeficitStats goes further and credits a wholly empty day with its full target.

## 2026-12-30 11:51, planning
Andy decided that a special day has a balance of zero and is included in the averages. It is a deliberate simplification to avoid all-or-nothing days, so don't "correct" it with an estimate or by excluding the day. See R2 and R3.

## 2026-12-30 11:56, planning
Andy didn't take to any of the three look concepts (Enamel, Allotment, Late supper), so the current look stays. Special-day text should state what happened, without lines like "Enjoy yourself".

## 2026-12-30 11:58, planning
Opening PRs here needs gh to be on the andybastable-home account. With andybastable active it fails with "must be a collaborator". Switch with gh auth switch, then switch back.

## 2026-12-30 12:57, phase 1
A special meal is never a pending plan, even with a later time of day, so marking dinner at lunch settles the day at once.

Andy was happy for Claude to test with a throwaway headless Chrome driven from a node script over the DevTools protocol (no new dependencies). A fresh profile has no Sheet connection, which covers T7.

## 2026-12-31 08:50, phase 2
Google's docs confirm image input on 3.6/3.8 Flash and 3.5/3.1 Flash-Lite, and the generateContent field generationConfig.thinkingConfig.thinkingLevel. 3.1 Flash-Lite shuts down 2027-05-07. Free-tier limits are only shown in AI Studio. Not confirmed: thinking level together with responseMimeType (no real API call made yet).
R9 stays open. Provisional order is in PHOTO_MODELS / TEXT_MODELS in app.js.

## 2026-12-31 15:00, phases 3 and 4
The Sheet pull is sheet-wins, so an edit that hadn't been pushed was lost on the next open. Entries now carry `dirty` until the row update succeeds, and background sheet writes go through queueSheetSync, one at a time.
A page load must retry the photo queue at once: an attempt killed by a reload otherwise sits out the retry gap.
Snap replaced the in-field camera button.
In headless tests, Page.addScriptToEvaluateOnNewDocument needs Page.enable first, or the fake is silently missing.
Noticed, not fixed: the selected row never shows its kcal (buildDeleteConfirmRow inserts it before the label has a parent).
