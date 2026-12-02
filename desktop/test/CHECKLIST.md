# Bot Console — Manual QA Checklist

`node test/smoke.js` (or `test/run-tests.ps1`) covers structure, syntax, the
bootstrap helpers and a live health probe. Everything below needs a human
looking at a running window, so it is **not** automated.

Work top to bottom. Record the build and machine you tested on:

- Build / version: `________`
- Machine: `________` (OS, has Python? has Node? has Chrome?)
- Date / tester: `________`

---

## 1. Launch & first run

- [ ] App launches from `npm start` with no uncaught error in the terminal.
- [ ] App launches from the installed shortcut (packaged build).
- [ ] Window appears only once it is painted — no white/empty flash.
- [ ] DevTools console is clean: no uncaught exceptions, no failed resource loads.
- [ ] No network requests leave the machine (DevTools → Network shows only `file://` and `127.0.0.1`).
- [ ] Backend comes up on its own; the status indicator turns ready within ~45 s.
- [ ] Starting a second copy of the app focuses the first window instead of opening another.
- [ ] First run on a profile with no data files creates `accounts.json`, `.env`, `servers.txt`, `ips.txt`, `keys.txt` and does not crash.
- [ ] First-run report (if shown) is readable and lists what was created/found.

## 2. Tabs render

- [ ] **Dashboard** — renders; counters/stats populate (or show an honest empty state).
- [ ] **Control** — renders; start/pause/resume/stop buttons present and correctly enabled/disabled for the current state.
- [ ] **Accounts** — renders; list loads, search filters, add/edit/remove work, refresh re-reads from the backend.
- [ ] **Servers** — renders; list loads, "Load current list" and "Replace list" behave, search filters.
- [ ] **Settings** — renders; every field shows its current value, not a blank.
- [ ] **Logs** — renders; existing log content appears, "Clear" empties the view.
- [ ] Switching tabs repeatedly (10+ times, all six) leaks nothing: no duplicated rows, no duplicated log lines, no growing memory in Task Manager.
- [ ] Every icon renders (no empty boxes / missing `<use>` sprite references).

## 3. Control actually drives the bot

- [ ] **Start** launches a real run — the bot's own log shows activity, not just a UI state change.
- [ ] **Pause** stops progress; the bot genuinely idles.
- [ ] **Resume** continues from where it paused, without restarting from scratch.
- [ ] **Stop** ends the run; no orphaned `python`/`chrome`/`chromedriver` processes remain (check Task Manager).
- [ ] Worker count control (−/+) changes the number of workers the run actually uses.
- [ ] "Start run" with no accounts / no servers gives a clear message instead of failing silently.
- [ ] UI state matches reality after a start/stop cycle — no button stuck mid-state.
- [ ] Closing the window during a run shuts the backend and its child processes down (nothing left in Task Manager).

## 4. Logs stream live

- [ ] New lines appear in the Logs tab within ~1 s of being written to `bot.log`.
- [ ] Lines arrive **once** — not duplicated after switching tabs or restarting the backend.
- [ ] Backend stdout/stderr also reaches the Logs tab.
- [ ] Auto-scroll follows the tail; scrolling up stops it and returns to following at the bottom.
- [ ] Rotating/truncating `bot.log` while the app runs does not freeze the stream or dump the whole file again.
- [ ] A long run (thousands of lines) keeps the UI responsive.
- [ ] Log search/filter (if present) matches on live-arriving lines too.

## 5. Settings persist

- [ ] Change a setting → "Save settings" → visible confirmation.
- [ ] Reopen the Settings tab: the new value is still shown.
- [ ] **Restart the app**: the new value is still shown (written through to disk, not kept in memory).
- [ ] Values that the bot reads actually take effect on the next run.
- [ ] Invalid input (empty, non-numeric, out-of-range port) is rejected with a clear message and does not corrupt the file.
- [ ] Saving does not wipe unrelated keys in `.env`.
- [ ] File pickers (`pickFile`) open, return a path, and cancelling returns cleanly with no error toast.

## 6. Theme

- [ ] Theme toggle switches light ⇄ dark immediately.
- [ ] Every tab is legible in **both** themes — no dark text on dark, no invisible borders, no unstyled inputs.
- [ ] Charts/badges/status colours remain distinguishable in both themes.
- [ ] Chosen theme survives a tab switch and an app restart.
- [ ] Theme icon reflects the current state.

## 7. Window & layout

- [ ] Resize down to the 1000 px minimum width: no horizontal scrollbar, no clipped controls, no overlapping text, on all six tabs.
- [ ] Window cannot be resized below the minimum (1000 × 640).
- [ ] Maximise, restore, and a very tall/short window all lay out sensibly.
- [ ] Tables scroll inside their panel rather than stretching the whole page.
- [ ] Long values (long account names, long log lines, long paths) wrap or ellipsize instead of breaking the layout.
- [ ] At 125% / 150% Windows display scaling the UI is still usable.
- [ ] Keyboard only: Tab reaches every control, Enter activates, focus is always visible.

## 8. Installer on a clean machine

Test on a machine (or fresh VM) with **no Python and no Node installed**.

- [ ] Installer runs; the "choose install directory" step works.
- [ ] Desktop and Start Menu shortcuts are created and launch the app.
- [ ] App starts and the backend comes up using the **bundled** Python — no system Python required.
- [ ] `resources/python` and `resources/extensions` are present in the install directory.
- [ ] No console window flashes behind the app.
- [ ] A run completes end to end on this clean machine.
- [ ] Uninstall removes the app and its shortcuts; user data is handled as intended.
- [ ] Reinstalling over an existing install does not destroy existing `accounts.json` / settings.

## 9. No Chromium present

Test on a machine with Chrome, Edge and Chromium all absent (or renamed).

- [ ] The app still launches — it does not crash or hang on startup.
- [ ] A clear, actionable message is shown: it says a Chromium-based browser is required, names what to install, and does not just say "error".
- [ ] The message appears where the user will see it (dialog or a prominent banner), not only in the log.
- [ ] Start/run controls are disabled or fail with that same clear message rather than a raw stack trace.
- [ ] After installing Chrome and restarting, the app finds it and runs normally.

## 10. Failure modes

- [ ] Backend killed externally mid-session → UI reports it clearly and does not hang.
- [ ] Port already in use (another copy of the API running) → clear message, no silent half-start.
- [ ] `api_key.txt` missing or wrong → authentication failure is reported clearly, not as a blank screen.
- [ ] Deleting `accounts.json` while the app runs → refresh reports it gracefully.
- [ ] Machine with no internet: UI is fully functional (it must not need any CDN).
- [ ] External links open in the system browser, and only `http(s)` links are followed.

---

**Sign-off:** all boxes ticked, or each unticked box has a written reason.

---

## Run log — 2026-12-01, Electron-shell hardening pass

Machine: Windows 11 Pro 26300, repo on **exFAT** (E:), Python 3.13.1 present,
Node 22.17.0 present, Chrome present, bundled Chromium 145 staged.
Boxes above are deliberately left unticked: this pass could not cover a real
install, and ticking partially-verified items would be worse than a written
record.

Three things limited what could be executed:

1. Another session's copy of the app was **running** for the whole pass
   (5 `electron.exe`, its backend `python _run_api_only.py` on :30120, and a
   live bot run under `python main.py`). The single-instance lock blocks a
   second launch, and nothing was killed to make room — the run was real.
2. `desktop/renderer/*` was being rebuilt concurrently by another agent, so no
   UI behaviour (sections 2, 5, 6, 7) can be reported honestly.
3. No installer was executed, so nothing under section 8 was exercised in place.

Where the window could not be driven, `main.js` was loaded with a stubbed
`electron` module and exercised directly (boot order, port ownership, runtime
resolution, log tail, shutdown). That is a real execution of the shipping code,
not a reading of it — but it is not a human looking at a window, and it is
marked as such.

### 1. Launch & first run

| Item | Result | Evidence |
| --- | --- | --- |
| Launches with no uncaught error | **PASS** | `electron.exe . --user-data-dir=<temp>` reached `backend-ready`; stderr empty |
| Launches from the installed shortcut | **NOT TESTED** | no install performed |
| Window appears only once painted | **NOT VERIFIED** | `show: false` + `ready-to-show` is in place; no human saw the window |
| DevTools console clean | **NOT TESTED** | needs the window |
| No network requests leave the machine | **PARTIAL** | static check passes (no remote `src`/`href`/`url()` in `index.html`); runtime traffic not observed |
| Backend ready within ~45 s | **PASS** | ready immediately (adopted); in the stubbed packaged boot, ready in <2 s on a freshly spawned child |
| Second copy focuses the first | **PASS** | first launch attempt against the in-use data dir exited at once and created no window (`requestSingleInstanceLock`) |
| First run with no data files seeds them | **PASS** | packaged boot into an empty data dir created `accounts.json`, `servers.txt`, `ips.txt`, `keys.txt`, `.env`; no crash |
| First-run report readable | **PASS** | `Setup check: OK / Data folder / Browser: bundled / Extensions: nopecha, bomba-rejoin` |

### 3. Control actually drives the bot

**NOT TESTED.** A real run was in progress under another session; starting,
pausing or stopping it would have destroyed someone else's work. The one part
that could be checked without touching it:

| Item | Result | Evidence |
| --- | --- | --- |
| No orphaned processes after quit | **PASS** | packaged boot spawned a backend that itself spawned a grandchild; after the quit handlers fired, both were gone and the port was released |
| Quit does not kill a backend it does not own | **PASS** | the adopted run on :30120 and its bot survived the app's exit untouched |

### 4. Logs stream live

| Item | Result | Evidence |
| --- | --- | --- |
| New lines appear within ~1 s | **PASS** | appended lines arrived within one 900 ms poll |
| Lines arrive once | **PASS** | across append, truncate and rotate, zero duplicates |
| Existing content is not re-dumped | **PASS** | two pre-existing lines never streamed; the tail starts at end-of-file |
| Truncation does not freeze the stream | **PASS** | `size < pos` rewinds; the new first line arrived |
| Rename-and-new-file rotation is handled | **PASS** | previously dropped and mangled the first lines of the new file (the new file was larger than the old offset, so the offset was not reset); a file-index comparison now rewinds. All three lines arrived intact |
| Backend stdout/stderr reaches the log | **PASS** | the child's own prints appear on the `log` channel; its stderr also accumulates in the tail attached to a crash report |
| Auto-scroll / search / long-run responsiveness | **NOT TESTED** | renderer behaviour |

### 10. Failure modes

| Item | Result | Evidence |
| --- | --- | --- |
| Port already in use by another copy | **PASS** | an already-running backend is identified by its `/api/health` document and adopted, with a log line saying it will not be stopped on quit |
| Port held by an unrelated service | **PASS** | a plain HTTP server answering 200 on that port is classified `foreign` and the app reports `Port <n> is already in use by another program`, naming it |
| `api_key.txt` missing or wrong | **PASS** | the token is re-read every poll (the backend writes it *after* it starts, which the packaged boot confirms); four consecutive 401s stop the wait and report the rejected token and the file to delete, instead of timing out at 45 s |
| No Python runtime at all | **PASS** | every probed path is listed plus the two fixes; `startApi()` returns false without spawning, so there is no 45 s silence |
| Backend dies on startup | **PASS** | a child that exits 1 after writing a traceback is reported as `exit code 1` **with the traceback** — reported on `close`, not `exit`, because at `exit` the pipe is not drained yet and the tail came back empty |
| Backend killed externally mid-session | **PARTIAL** | the same exit path reports it; not reproduced against the real backend |
| Deleting `accounts.json` while running | **NOT TESTED** | backend behaviour |
| No internet | **NOT TESTED** | static check only, as in section 1 |
| External links: only `http(s)` | **PASS (by inspection)** | `open-external` tests `/^https?:\/\//i` before `shell.openExternal`; not exercised live |

### Not covered at all

Sections **2** (tabs render), **5** (settings persist), **6** (theme),
**7** (window & layout), **8** (installer on a clean machine) and **9** (no
Chromium present). Sections 2/5/6/7 need the rebuilt renderer and a human;
8 needs a clean VM; 9 needs a machine with no browser at all — on this one the
bundled Chromium is always found first, which is the point of bundling it, so
the "no browser" path can only be exercised by removing it from the resources
tree.
