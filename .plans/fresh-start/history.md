# History: Fresh start

## 2026-12-30 11:48, plan created
- Wrote DESIGN.html, STATUS.html and concepts.html (three candidate looks).
- Drafted the phase 1 prompt. Nothing in the app has changed yet.

## 2026-12-30 11:51, design change
- Special days now count as neutral (balance zero) in the averages. The first draft left them out. Updated R3, T1, T2, T4, phase 1 and its prompt.

## 2026-12-30 11:56, design change
- Dropped the new look phase and removed concepts.html. The plan now has four phases; the old phase 5 is phase 4.
- Replaced the special-day wording with a plain statement.

## 2026-12-30 11:58, plan approved
PR: 
- Andy approved the four-phase plan.

## 2026-12-30 11:58, plan PR opened
PR: https://github.com/andybastable-home/food-and-weight/pull/1
- Fills in the link left blank in the previous entry.

## 2026-12-30 12:57, phase 1: Special meals
Committed directly to main at Andy's request (no PR).
- Added the Special meal button and form, the neutral-day helpers, the even tile and chart markers. v1.8.0.
- Checked in headless Chrome at phone width with made-up data and no Sheet connected.

## 2026-12-30 13:15, design change
- Andy: a special meal is a way of logging food, not a top-level action. Moved the button into the Log Food form and removed the separate special form (v1.8.1). DESIGN updated.

## 2026-12-31 08:50, phase 2: A Gemini call that can't hang
PR: https://github.com/andybastable-home/food-and-weight/pull/2
- 20 s limit with one automatic fallback, new model list, removed the "Try with Gemini 2.5" button. v1.8.3.
- Tested with a faked network only.

## 2026-12-31 15:00, phases 3 and 4: Snap and eat, Easy to come back to
PR: https://github.com/andybastable-home/food-and-weight/pull/3
- Done together on one branch at Andy's request. Phase 2 was tested and working. v1.9.0.
- Photo queue, Snap button, Edit on selected rows, days logged, welcome line, "Since back" range, weekly bars skip empty days.
- Checked in headless Chrome with a faked Gemini and no Sheet. Sheet writes, camera and Google Photos untested.
