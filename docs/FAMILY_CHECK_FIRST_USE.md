# Family check: first use, finding work and privacy (#112)

This is the session kit for [#112](https://github.com/Shimizu-Technology/tracebuddy/issues/112). It builds on tasks K1 to K3 in the [family and hardware pilot](DRAWING_PILOT.md). No sessions have run and no results are recorded here. Lines marked **Leon decides:** need Leon's choice before the first session.

## 1. Before the sessions

### Get ready

- Use a release-candidate build of the 2.0 interface with production settings (reef and paper review off).
  **Leon decides:** the build number, and whether iPhone, iPad and Android each need a session.
- Start each new child on a fresh install, or after Clear all in Grown-ups, so nothing from another family is on the device.
- Turn off screen recording, and keep photo sync on the test device off, so no picture of a child or their work leaves the device.
- Print one blank observation form (section 2) per child. Number the forms ahead of time.
- Read the grown-up's privacy notes in Grown-ups (**Where drawings are kept**) and check that they match [PRIVACY.md](PRIVACY.md) for this build.

**Leon decides:** how many children and which age groups. The pilot proposes five pre-readers and five older children, each with a grown-up.

**Leon decides:** where sessions happen and who observes.

### Instructions for the grown-up

Read this to the grown-up, or give it to them on paper:

> We're testing a drawing app called TraceBuddy. We want to see whether a child can start a drawing, change it, and find it again later. We're testing the app, not your child. There are no right or wrong answers.
>
> Your child will draw on this test phone. We'll watch and write notes on a paper form. The form has a number on it, not your child's name. We won't take photos, video or audio of you or your child, and we won't keep your child's drawings. Everything is cleared from the device after the last session.
>
> We may ask you to look at the Grown-ups screen and tell us what you think some things mean. Please don't help your child unless they ask you or get upset. You or your child can stop at any time, for any reason.
>
> **Leon decides:** If we ask to come back tomorrow, the drawing stays on this test phone overnight. [Say where the phone stays.]

### Permission script

Ask the grown-up first. Then ask the child, in words they understand. Both need to say yes. If either says no, or seems unsure, don't run the session.

**Grown-up:**

> Is it OK for your child to try the app while we watch and take notes? We won't write down names or take photos or recordings.

Write "grown-up agreed" on the form only after a clear yes.

**Child:**

> We made a drawing game, and we want to see if it's easy to use. Would you like to try it? You can stop whenever you want. Just tell us, or put the phone down.

Write "child agreed" on the form only after a clear yes. If the child later says stop, looks away for a long time or pushes the phone back, stop the session and mark it "stopped by child". Don't ask again that day.

**Leon decides:** whether a written signature is needed in addition to spoken permission, and who keeps it. If you keep signed forms, store them apart from the observation forms and never write the form number on them.

## 2. Anonymous observation form

Use one form per child per day. Write no names, initials, birthdays, school, address or anything else that could identify the family. Don't take photos of the child, the grown-up or the drawing. Describe what you saw in words.

Copy this outside the repository. Don't commit completed forms.

```text
Form number: ____   Day: 1 / 2   Session: first try / retry
Returning child?  no / yes, form number from day 1: ____
Age group: pre-reader / older child     Hand: left / right / not seen
Build: ____   Device: iPhone / iPad / Android   Observer: (role, not name) ____
Grown-up agreed: yes   Child agreed: yes

Task        | Started (mm:ss) | Result                         | Help given       | Notes
------------|-----------------|--------------------------------|------------------|------
F1 Fish     |                 | pass / fail / blocked / not run |                  |
F2 Color    |                 | pass / fail / blocked / not run |                  |
F3 Undo     |                 | pass / fail / blocked / not run |                  |
F4 Find     |                 | pass / fail / blocked / not run |                  |
J1 Draw     |                 | pass / fail / blocked / not run |                  |
J2 Find     |                 | pass / fail / blocked / not run |                  |
R1 Relaunch |                 | pass / fail / blocked / not run |                  |
N1 Next day |                 | pass / fail / blocked / not run |                  |
G1 Grown-up |                 | pass / fail / blocked / not run |                  |

Counts this session:
  Seconds from Home to first mark (Fish): ____   (Just Draw): ____
  Hints from an adult: ____   Backtracks: ____   Strokes the app ignored: ____
  Lost drawings: ____   Unwanted exports or shares: ____   Taps that removed work by mistake: ____
  Invitations to draw that did nothing: ____
  Chose to draw again without being asked: yes / no
Stopped early?  no / stopped by child / stopped by grown-up / stopped by observer. Reason: ____
Anything that wasn't observed, and why: ____
```

Leave a box blank when you didn't see it. Never fill one in from memory or guess. Write the reason in "Anything that wasn't observed".

## 3. Session order

Run the tasks in this order. Say each prompt once, then watch without coaching. Help only if the child asks or gets upset, and write down the help you gave.

### Day 1

1. **F1 Fish first.** Start at Home on a fresh install. Say: "Can you draw a fish?" Time from Home to the first mark. Count hints, backtracks and strokes the app ignored.
2. **F2 Coloring.** Say: "Can you give it your favorite color?" Note whether fill and crayons do what the child expects.
3. **F3 Undo.** Say: "Can you change something?" Then, if it doesn't come up: "Can you take back the last thing you did?" Note Undo and Redo. Note any tap that removed work the child wanted to keep.
4. **F4 Find.** Go back to Home. Say: "Show me your fish." Note whether the child finds the right picture.
5. **J1 Just Draw, on its own.** Say: "Now can you draw anything you like on a blank page?" Time to the first mark.
6. **J2 Find.** Go back to Home. Say: "Show me the drawing you just made."
7. **R1 Relaunch.** The observer closes the app fully and opens it again. Say: "Show me your fish." Then: "Show me your other drawing."
8. **G1 Grown-up.** Ask the grown-up, with the child free to play or leave:
   - "If your child deleted a drawing by mistake, how would you get it back?" (Expected: Grown-ups, then Recently Deleted.)
   - "If you saved a drawing to Photos, what would happen to that copy if you cleared the app?" (Expected: the Photos copy stays.)
   - "Is there anything on the Grown-ups screen that worried you or didn't make sense?"
   Write the answers in your own words. Don't correct the grown-up during the session; explain afterward if they want.
9. Offer more play time. Note whether the child draws again without being asked, and why they stop.

### Day 2

10. **N1 Next day.** Same device, nothing cleared. Say: "Show me your fish." Then: "Show me your other drawing." Note whether the right pictures come up and whether anything is missing.

**Leon decides:** how many hours count as "the next day", and what happens if a family can't come back. Mark a missed day 2 as "not run" with the reason. Don't count it as a fail.

### Keep these apart in the results

- **Returning children.** A child on day 2 gets a new form marked "Day 2" with their day 1 form number. Report day 2 results separately. Don't count a returning child as a new child.
- **Missing observations.** A box that wasn't observed stays blank, with the reason. Don't count it as a pass or a fail. Report how many were missing for each task.
- **Retries.** If a session has to restart (crash, interruption, wrong build), start a new form marked "retry" with the same form number. Report first tries and retries separately. Note why the retry happened.

**Leon decides:** whether a crash counts as a failed task or a blocked one.

## 4. After the sessions: checklist

Check each item before release. Write "no" with the form numbers and task when anything failed.

### No lost drawings

- [ ] Every drawing a child made on day 1 was found again after relaunch (R1).
- [ ] Every drawing a child made on day 1 was found again the next day (N1), for children who came back.
- [ ] No drawing went missing after Undo, Redo or an accidental touch.
- [ ] Anything a child deleted or started over is in Recently Deleted, and a grown-up could bring it back.

### No ignored invitations

- [ ] Every invitation to draw (Fish, Just Draw) took ink on the first try.
- [ ] No child was stuck at Home without a way to start.

### No accidental exports

- [ ] No picture was saved to Photos, shared, printed or backed up without a grown-up choosing it.
- [ ] No grown-up question or hold was passed by a child alone.
- [ ] The test device's Photos library and Files have nothing new from the sessions.

### Privacy guidance

- [ ] Grown-ups' "Where drawings are kept" notes match what the build did in the sessions.
- [ ] Grown-ups answered G1's recovery and Photos questions correctly, or the notes were changed to fix what confused them.
- [ ] [PRIVACY.md](PRIVACY.md) and the public privacy and support pages match this build.
  **Leon decides:** the public page text. The proposed text is in the PR that added this kit.

### Clean up

- [ ] Clear all was run on every test device after the last session, and Photos and Files were checked for stray copies.
- [ ] Completed forms are stored outside the repository, with no names.
- [ ] Results are reported as counts by age group, with returning children, missing observations and retries kept apart. A small group can show problems; it doesn't prove the app works for everyone.

**Leon decides:** the pass rule. The pilot proposes at least 4 of 5 children in each age group for F1, F4 and N1, and zero lost drawings, ignored invitations or accidental exports.
