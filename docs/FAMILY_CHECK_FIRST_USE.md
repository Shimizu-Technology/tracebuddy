# Family check: first use, finding work and privacy (#112)

This is the session kit for [#112](https://github.com/Shimizu-Technology/tracebuddy/issues/112). It builds on tasks K1 to K3 in the [family and hardware pilot](DRAWING_PILOT.md). No sessions have run and no results are recorded here. Lines marked **Leon decides:** need Leon's choice before the first session.

## 1. Before the sessions

### Get ready

- Use a release-candidate build of the 2.0 interface with production settings (reef and paper review off).
  In internal builds with the reef on, the reef stays on the device. It can hold screen drawings and, if the paper trial is enabled, postcards a grown-up approved. Clear all removes the reef and its Recently Deleted postcards.
  **Leon decides:** the build number, and whether iPhone, iPad and Android each need a session.
- **One device per family, from day 1 through day 2.** Each test device stays reserved for one family until that family's last session (N1), or until they say they won't come back. Clearing it for another family would erase the first child's drawings before day 2.
  **Leon decides:** how many test devices to use, and the schedule if there are more families than devices.
- Start each new family on a verified clean device: a fresh install, or a device that passed the clean-up check in section 4.
- Turn off screen recording. On the test device, turn off photo sync (iCloud Photos or Google Photos) and device backup (iCloud Backup, or Google One backup on Android), or check that they are off, before the first session. Device backups follow the device's settings, not TraceBuddy's, so a backup taken during the study could copy the children's drawings off the device.
  **Leon decides:** whether to use a test device signed in to no personal account at all.
- Print one blank observation form (section 2) per child. Number the forms ahead of time.
- Read the grown-up's privacy notes in Grown-ups (**Where drawings are kept**) and check that they match [PRIVACY.md](PRIVACY.md) for this build.

**Leon decides:** how many children and which age groups. The pilot proposes five pre-readers and five older children, each with a grown-up.

**Leon decides:** where sessions happen and who observes.

### Instructions for the grown-up

Read this to the grown-up, or give it to them on paper:

> We're testing a drawing app called TraceBuddy. We want to see whether a child can start a drawing, change it, and find it again later. We're testing the app, not your child. There are no right or wrong answers.
>
> Your child will draw on this test phone. We'll watch and write notes on a paper form. The form has a number on it, not your child's name. We won't take photos, video or audio of you or your child, and we won't keep your child's drawings. After your last session we run Clear all and check that it finished. If the app reports anything it couldn't clear, we keep the device out of use until it's clean.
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
J2 Color    |                 | pass / fail / blocked / not run |                  |
J3 Undo     |                 | pass / fail / blocked / not run |                  |
J4 Find     |                 | pass / fail / blocked / not run |                  |
R1 Relaunch |                 | pass / fail / blocked / not run |                  |
R2 After play |               | pass / fail / blocked / not run |                  |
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

Drawings made during play time (describe each in words, then mark it after R2):
  P1 ____  found after relaunch: yes / no / not checked
  P2 ____  found after relaunch: yes / no / not checked
  P3 ____  found after relaunch: yes / no / not checked

Leave a box blank when you didn't see it. Never fill one in from memory or guess. Write the reason in "Anything that wasn't observed".

## 3. Session order

Run the tasks in this order. Say each prompt once, then watch without coaching. Help only if the child asks or gets upset, and write down the help you gave.

### Day 1

1. **F1 Fish first.** Start at Home on a verified clean device. Say: "Can you draw a fish?" Time from Home to the first mark. Count hints, backtracks and strokes the app ignored.
2. **F2 Coloring.** Say: "Can you give it your favorite color?" Note whether fill and crayons do what the child expects.
3. **F3 Undo.** Say: "Can you change something?" Then, if it doesn't come up: "Can you take back the last thing you did?" Note Undo and Redo. Note any tap that removed work the child wanted to keep.
4. **F4 Find.** Go back to Home. Say: "Show me your fish." Note whether the child finds the right picture.
5. **J1 Just Draw, on its own.** Say: "Now can you draw anything you like on a blank page?" Time to the first mark.
6. **J2 Coloring.** Say: "Can you add your favorite color to this one?" Note whether the colors do what the child expects here.
7. **J3 Undo.** Say: "Can you change something?" Then, if it doesn't come up: "Can you take back the last thing you did?" Note Undo and Redo, and any tap that removed work the child wanted to keep.
8. **J4 Find.** Go back to Home. Say: "Show me the drawing you just made."
9. **R1 Relaunch.** The observer closes the app fully and opens it again. Say: "Show me your fish." Then: "Show me your other drawing."
10. **G1 Grown-up.** Ask the grown-up, with the child free to play or leave:
    - "If your child deleted a drawing by mistake, how would you get it back?" (Expected: Grown-ups, then Recently Deleted.)
    - "If you saved a drawing to Photos, what would happen to that copy if you cleared the app?" (Expected: the Photos copy stays.)
    - "Is there anything on the Grown-ups screen that worried you or didn't make sense?"
    Write the answers in your own words. Don't correct the grown-up during the session; explain afterward if they want.
11. **Play time.** Offer more play time. Note whether the child draws again without being asked, and why they stop. Write each drawing they made on its own line (P1, P2, …), described in words.
12. **R2 After play.** If the child made any drawing in play time, close the app fully and open it again. Ask for each recorded drawing in turn, using the child's own words where you can: "Can you show me the [dog] you made?" Mark each one found, not found, or not checked. R2 passes only if every recorded drawing was found. If any checked drawing was not found, R2 fails, even if others were not checked. If none was not found but some were not checked (the child left, didn't want to, or ran out of time), mark R2 "not run" and list which ones weren't checked.

### Day 2

13. **N1 Next day.** Same device, nothing cleared, kept reserved for this family since day 1. Say: "Show me your fish." Then: "Show me your other drawing." If they made drawings in play time, ask for those too. Note whether the right pictures come up and whether anything is missing.

**Leon decides:** how many hours count as "the next day", and what happens if a family can't come back. Mark a missed day 2 as "not run" with the reason. Don't count it as a fail. Once the family says they won't come back, the device can go through clean-up (section 4) and be used again.

### Keep these apart in the results

- **Returning children.** A child on day 2 gets a new form marked "Day 2" with their day 1 form number. Report day 2 results separately. Don't count a returning child as a new child.
- **Missing observations.** A box that wasn't observed stays blank, with the reason. Don't count it as a pass or a fail. Report how many were missing for each task.
- **Retries.** If a session has to restart (crash, interruption, wrong build), start a new form marked "retry" with the same form number. Report first tries and retries separately. Note why the retry happened.

**Leon decides:** whether a crash counts as a failed task or a blocked one.

## 4. After the sessions: checklist

Mark each item before release:

- **yes**: every child's form has the observation, and it passed.
- **no**: any form shows a failure. Write the form numbers and task.
- **unverified**: no failure, but at least one relevant observation is blank, "not run", "blocked" (for example, the camera or the app failed before the task could be seen), or "not checked", or the session stopped early. Write the form numbers and what's missing. For example, a child who stopped before F3 leaves "no accidental exports" unverified for that child, not passed.

An unverified item doesn't count as a pass. **Leon decides:** whether to release with any item unverified, or to run more sessions first.

### No lost drawings

- [ ] Every drawing made before R1 was found again after relaunch (R1).
- [ ] Every drawing made in play time was found again after relaunch (R2).
- [ ] Every drawing made on day 1 was found again the next day (N1), for children who came back.
- [ ] No drawing went missing after Undo, Redo or an accidental touch, in Fish or Just Draw.
- [ ] Anything a child deleted or started over is in Recently Deleted, and a grown-up could bring it back. One expected exception: Start over on a page with only a chosen photo and nothing drawn keeps the photo on the page and adds nothing to Recently Deleted. Record that as expected, not as a lost drawing.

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

### Clean up (after each family's last session, and before a device is used again)

- [ ] Clear all in Grown-ups finished with the message "Local work cleared" and "Pick a picture to start again." Any other message under "Local work cleared" is a warning. These don't count as a clean device:
  - "Clear all couldn't start", or the app closing before Clear all finished. Run it again.
  - "Local work is on hold". Choose Try again until it finishes.
  - A warning that some repair files couldn't be erased, or that some cached photo previews couldn't be cleared. Keep the device out of use. Delete and reinstall the app, or use a different verified clean device, and don't sign off this item until the warning is gone.
- [ ] My drawings and Recently Deleted are both empty after Clear all.
- [ ] Photos and Files on the device have no stray copies from the sessions.
- [ ] Device backup (iCloud Backup, Google One backup) was off for the whole study. If it was on at any point, confirm separately that every backup taken during the study was deleted from the account.
- [ ] Photo sync (iCloud Photos, Google Photos) was off for the whole study. If it was on at any point, confirm separately that the synced photo library, on the web or another device, has no copies from the sessions, including Recently Deleted in that library. Clear all can't reach a copy that was saved to Photos.
- [ ] Completed forms are stored outside the repository, with no names.
- [ ] Results are reported as counts by age group, with returning children, missing observations, unverified items and retries kept apart. A small group can show problems; it doesn't prove the app works for everyone.

**Leon decides:** the pass rule. The pilot ([K1 to K3](DRAWING_PILOT.md)) proposes, per age group:

- F1 and J1: at least 4 of 5 children make a mark within 15 seconds of Home, without help.
- F2, F3, J2 and J3: at least 4 of 5 finish without help.
- F4, J4, R1 and N1: at least 4 of 5 find the right picture.
- Zero lost drawings, ignored invitations or accidental exports.
