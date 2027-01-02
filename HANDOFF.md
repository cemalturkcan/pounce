# Handoff

State of `feat/turp`, on top of `main` (`6ba1e89`): two browsers instead of one, and a socket through which a program shows
the tabs of the agents to their owner and lets them take part. Made for Turp, usable by any program. The switch below is done:
the owner's service runs `580972a` since 2027-01-01. What came after it waits for
[the next state](#bringing-in-a-later-state).

What it does and how to talk to it is in [docs/screens-socket.md](docs/screens-socket.md), settings and folders in
[docs/configuration.md](docs/configuration.md), the layout of the code and how to test it in
[CONTRIBUTING.md](CONTRIBUTING.md).

## What a client that knows nothing of screens notices

The 28 tools of before are there with their names, and take what they took; `close_session_tabs` is new, and `navigate` has
`browser` and `self_made` besides. What differs, all of it meant:

- **`navigate` without `browser` opens in the agents' browser**, whose profile (`agents-profile`) starts empty. The profile
  of before, with its sign-ins, is now that of the owner's browser, which an agent asks for with `browser: "owner"`.
- A tab opened as `about:blank` in the shared cookies does not go to a local address afterwards; a new tab does.
- The owner's browser takes public addresses only, and none of the mock and response tools. A script there reaches the agents' tabs
  only: cookies, routes, CDP and browser-wide calls are refused.
- `tabs` names the browser of each tab and both profiles.
- The tabs of a session are closed when it ends or is lost. Without the socket a lost session still leaves them orphaned.
- `pounce open` and links from other apps open in the owner's browser, in front of them, and are out of reach of the tools.
- The windows of the agents are not on the desktop. Unless a program at the socket names the session as one it
  shows, `handoff` still notifies and waits in a tab of the owner's browser, and brings the agents' window there forward for as
  long as it needs. In a tab of the agents' browser, which the owner cannot see, it fails at once without a notification and
  names the way: open the address with `browser: "owner"` and hand off there, or ask in the conversation.

## Bringing in a later state

`580972a` starts the owner's Chrome without their extensions and `chrome-flags.conf`, and lets their own windows float on a
hidden workspace in Hyprland. The state after it repairs both, and keeps the live picture close behind the owner's input and in the
size of its page. The settings of the service and the data folder stay as they are. Names as in
the switch below.

**What closes meanwhile:** the whole Chrome of the owner that pounce runs, with every tab and window, and the agents'
browser with every agent's tab. Running downloads are cancelled, unsent forms are lost, `handoff` and running scripts end. Sign-ins, history
and finished files stay. So first finish downloads and note or bookmark the tabs still needed: pounce does not open them again,
but they are in the history. It takes a few seconds.

1. Make `TREE.new` as in step 2 of the switch, with `config.json`, and `ask-adapter.mjs` where it exists. Nothing closes yet.
2. Change over, in a terminal and not through an agent that works in pounce:
   ```sh
   systemctl --user stop UNIT
   mv TREE TREE.580972a && mv TREE.new TREE
   systemctl --user start UNIT
   ```
3. Look: `pounce open https://example.com` opens a tiled, focused window on the present workspace; `chrome://extensions`
   has the owner's extensions; `chrome://version` has the flags of `chrome-flags.conf`, and neither `--disable-extensions`
   nor `--class`; `navigate` with `browser: "owner"` leaves the desktop as it was.
4. Agents connect anew. On a fault stop the unit, swap the two folders back and start it.

Google Chrome itself ignores `--load-extension` ("not allowed in Google Chrome"), however it is started. An extension
named there runs only when a policy installs it or it was loaded with "Load unpacked" in developer mode.

## The switch

Done on the owner's machine on 2027-01-01; kept for another one. One operation, on the owner's word. **It closes every tab of that Chrome**, those of other agents too, so nobody should be at
work in it. Names below: `TREE` is the folder the service runs in, `DATA` its `WEB_AGENT_DAEMON_DATA_DIR`, `UNIT` the name of
the service (`systemctl --user cat <unit>` shows all three), `REPO` a clone with this branch.

1. **Look first.** `Xvfb` and `ffmpeg` are installed and on the `PATH` of the service, `ExecStart` runs Bun 1.4.5 or newer, and
   `systemctl --user show-environment` has `WAYLAND_DISPLAY` and `HYPRLAND_INSTANCE_SIGNATURE` (the latter is needed on
   Wayland). `WEB_AGENT_HEADLESS` is not set to true. Compare `du -sh TREE DATA` with `df -h`: both are saved whole.
2. **Make the new tree beside the old one**, while the service still runs:
   ```sh
   mkdir TREE.new
   git -C REPO archive feat/turp src skills package.json bun.lock | tar -x -C TREE.new
   cd TREE.new && bun install --frozen-lockfile --production
   ```
   Copy what is the owner's own from `TREE`: `config.json` and `ask-adapter.mjs`, where they exist.
3. **Add the surroundings** with `systemctl --user edit --stdin UNIT`; `%t` is `XDG_RUNTIME_DIR`. It comes before the stop, because
   `KillMode` counts for that one already: without it systemd ends Chrome beside pounce, and sign-ins of the last half minute are lost.
   ```ini
   [Service]
   KillMode=mixed
   Environment=WEB_AGENT_SCREENS_SOCKET=%t/pounce/screens.sock
   Environment=XDG_RUNTIME_DIR=%t
   PassEnvironment=DISPLAY WAYLAND_DISPLAY XAUTHORITY HYPRLAND_INSTANCE_SIGNATURE
   ```
   The agents' browser needs no setting: it starts at the first `navigate`, with its profile in `DATA/agents-profile`.
   `WEB_AGENT_CHROME_EXECUTABLE` names another Chrome for both browsers.
4. **Stop and save.** The data folder is saved after the stop, or its databases are caught in the middle of a write.
   ```sh
   systemctl --user stop UNIT
   cp -a --reflink=auto DATA DATA.before
   mv TREE TREE.before && mv TREE.new TREE
   ```
5. **Start and look.** `systemctl --user start UNIT`; then
   - `curl -s http://127.0.0.1:29741/healthz` answers, and `$XDG_RUNTIME_DIR/pounce/screens.sock` is there with mode `0600`
     (if not, `journalctl --user -u UNIT` has a line `pounce runs without its screens socket` with the folder that is open to others);
   - a job of Turp opens a public page: its tab shows live in Turp, and no window, focus or sound came to the desktop;
   - the owner takes that tab, clicks and gives it back;
   - `navigate` with `browser: "owner"` to a site they are signed in to shows them signed in, and the desktop stays as it was;
   - the owner downloads a file in a tab of their own, once with a click and once with a middle click on the link: both are in
     their download folder with their real name, and Chrome's list (Ctrl+J) shows them with "Show in folder";
   - Ctrl+S in a tab of their own opens Chrome's own window for saving;
   - the owner opens an incognito window (Ctrl+Shift+N) and closes it again: their browser stays, with all its tabs, and
     `pounce open <address>` still opens a tab in it;
   - `handoff` in a tab of the owner's browser, in a session no program shows, brings that tab forward with a notification and
     returns when the step is done; in a tab of the agents' browser it fails at once, names `browser: "owner"`, and nobody is
     notified.
6. **Then** copy `skills/pounce/SKILL.md` to where the agents read it, and have every agent connect anew: the list of tools changed.
7. **On a fault put the old folder back:**
   ```sh
   systemctl --user stop UNIT
   mv TREE TREE.failed && mv TREE.before TREE
   mv DATA DATA.failed && mv DATA.before DATA
   systemctl --user revert UNIT
   systemctl --user start UNIT
   ```
   `revert` drops every drop-in of the unit; when it had others, remove only the one of step 3 and run `daemon-reload`. What was
   signed in to or saved after the switch is in `DATA.failed`. Its log (`DATA.failed/logs`) says what went wrong.
8. When it has held for some days, `TREE.before` and `DATA.before` can go. They hold sign-ins, so they are nobody else's.

Not tried before the switch, because only the owner's machine in use can show it: the real profile, the locked screen, the real
speakers. The real Chrome has ended before while a sandboxed `srcdoc` page was set through pounce. That scene was played in a
stand-in browser only, where Chrome stayed; the tools now refuse to set a page in the owner's browser.

## Checked

On Bun 1.5.0 with Chrome: format, lint, types and 2150 unit tests pass, and so do 2751 e2e tests, run in parts, 8 skipped. The
skipped ones are cases that only the other engine has. Every sample of
`tests/screens-socket` was sent to a running pounce or provoked from it, but `not_there_yet`, which it never says.

`WEB_AGENT_ENGINE=playwright bun run test:e2e` passed with 2232 tests, 45 skipped, and the measurements below were taken, before the last
repairs (scripts and frames in the owner's browser, display cookies, hanging pages, early dialogs, copies, the owner's downloads,
`handoff` by session, the end of the owner's browser); neither was repeated whole. The specs of downloads, of the owner's tabs and
windows, of both browsers, of questions and of private tabs passed again with that engine, 282 tests, 3 skipped. The whole suite ran again in
parts with the default engine after downloads in the owner's browser were left to Chrome and its end went back to
`context.close()`: 2778 passed, 8 skipped, and 3 failed that passed when repeated. The specs of downloads, of the end of the
owner's browser and of `console` passed with `playwright` too. After the owner's Chrome was started like an ordinary one, the unit tests and
the specs that use that browser or the screens ran again with the default engine, all passed; the rest was not repeated.

The specs of `main`, unchanged, against this code: 1376 pass and 191 fail, each through one of the differences listed above; the
same specs in this branch are changed for exactly those. The switch and the way back were rehearsed with a stand-in service and
data folder: production packages, `healthz`, socket, one tab, then the old tree on the saved data.

One hour of dense use (`e2e/dense-use.ts`, four sessions, 41,000 tool calls, 14,116 tabs opened and closed, about 18 open at a
time, two live views and personal tabs beside them), memory as proportional set size in MiB, the mean of each quarter:

| Part                          | 1st  | 2nd  | 3rd  | 4th  | Highest | After, no tab open |
| ----------------------------- | ---- | ---- | ---- | ---- | ------- | ------------------ |
| daemon                        | 320  | 361  | 355  | 349  | 494     | 304                |
| agents' browser               | 1111 | 1143 | 1223 | 1223 | 1526    | 636                |
| owner's browser               | 395  | 400  | 432  | 425  | 527     | 434                |
| Xvfb, ffmpeg and script hosts | 77   | 76   | 83   | 84   |         | 33                 |

Nothing crashed and no tab was left. What was refused was meant to be: tabs that had just closed, input to a page that had moved on, tabs
the owner had in hand, a hover on a page without height. One thing is open: `listen` answered `failed` 76 times. In the
one case looked at, the capture inside a tab with cookies of its own did not start; why was not found.

## How things are built

- **Two browsers** (`src/browser/manager.ts`, `src/browser/launch.ts`). The agents' browser has an Xvfb display of 1920 × 1080
  without a window manager. In the owner's one the agents' window stands on a silent Hyprland workspace (`src/browser/hyprland.ts`) or
  behind the X11 display filter, and the windows the owner opens are ordinary ones. The cookies of both displays, and the names of what a killed pounce would leave behind, are files in
  `DATA/displays` (`src/browser/displays.ts`); the next start of the browser clears them. Every tab of an agent in the shared cookies has a window of its job, and local cookies have a window of
  their own.
- **Pages of the agents' browser are composed in memory** (`--disable-gpu-compositing`, `src/browser/launch.ts`). On Xvfb a
  graphics card sends every picture back through the X socket. That cost a whole core and delayed the live pictures, and
  with the NVIDIA video library a film stood still in them. WebGL goes on using the card.
- **What the owner's browser opens** (`src/browser/guard-documents.ts`). Every document request is paused and traced through its
  frame and its openers to a tab; local addresses fail for the agents' tabs only. A frame that no page claims is stopped.
  The search (`src/browser/target-families.ts`) also serves the agents' browser, where a page with the shared cookies gets no local
  address (`src/browser/clean-tabs.ts`).
- **Other windows of the owner's browser** (`src/screens/owner-tabs.ts`). Pounce asks Chrome for its windows when the list is asked
  for and registers no listener there: one on `chrome.windows` ended the whole browser when an incognito window opened. Pages of
  another profile, incognito and guest windows included, are neither listed nor watched. Playwright itself still attaches to them,
  as it does on `main`, and puts the console and passkey scripts of the browser into them.
- **Scripts in the owner's browser** (`src/script/owner-access.ts`) reach the methods and events that are named there and nothing
  else. A new Playwright method is refused until it is added to that list. What a script set for its tab goes back to what `emulate`
  holds for it; when the page does not answer within 2 s the script ends anyway, and the tools refuse the tab (`restoring` in
  `src/browser/tab.ts`) until it is as before. Only closing it, or answering its dialog, goes through.
- **Copies** (`src/screens/draw-copy.ts`) end movement by hand, through the browser protocol: Playwright's own screenshot does not
  reach closed shadow roots or SVG animations, and starts endless ones again after its picture, so nothing could be measured. The
  close picture is taken by the protocol too, because Playwright enlarges only with another `devicePixelRatio`.
- **Recording** (`src/browser/recording.ts`) records a tab to mp4 through the system ffmpeg.
- **Downloads in the owner's browser** are Chrome's own: folder, name, list, pause, resume, "Save as". Pounce sets no download
  behaviour on that browser and never holds, names, moves or deletes a file there. Any behaviour set on a context, `default` too,
  takes the window away from Ctrl+S for as long as Chrome runs, so Playwright's own is kept off with its internal
  `internal-browser-default` (`leavingDownloads` in `src/browser/launch.ts`), and the events are switched on through an empty context
  that is dropped at once (`hearDownloads` in `src/browser/downloads.ts`); they then come for the whole browser. A download of an agent
  is copied from where Chrome says it lies to `agent` below the download folder. Playwright knows nothing of these downloads, so
  scripts get `download` events from `src/browser/script-download.ts`, without `cancel` and `delete`. Chrome sends no event for one
  that is resumed after it broke: the file is there, but a session is not told. Nothing here sends it a cancel: when Turp or a
  look-only visit drops a file, only the copy is left out, and when the tab closes, Chrome loads on and the file is told at its end.
  With the last window the browser waits for a running download, but not for one resumed after it broke. When pounce stops, or
  ends this Chrome in any other way, a running download is cancelled; finished files stay. The end goes through `context.close()`,
  because Chrome ended by a signal loses the sign-ins, cookies and history of the last half minute; the service needs
  `KillMode=mixed` for it. When every process of Chrome gets the signal at once, it takes about 5 s to end, because its wrapper's
  helpers end before it. On X11 a crash of pounce ends Chrome with it, and they are lost there too; on Wayland it stays.
- **Several files at once.** After one automatic download in a page, Chrome may hold back the next ones until the owner allows
  them ("download all" buttons, frames, scripts). It sends no event for a held file, so an agent hears only of the first. Each
  click of its own brings its file. Chrome also asks the owner before it keeps an insecure or dangerous file.
- **Downloads in the agents' browser** are caught in `DATA/downloads` and copied to `agent` below the download folder under their name,
  claimed with an exclusive create, numbered like Chrome (`name (1).ext`) and cut to 255 bytes. What was caught goes at the end of
  the browser, and only once it was saved; a file that cannot be saved is linked into `DATA/downloads/unsaved` and told from there.
  A download that goes on after it broke is noticed by its file, as Chrome sends no event for it. Chrome also tells nobody of what
  an extension loads: it lies in `DATA/downloads` without its name.
- **Whose a download is** says its frame, the opener or the link that was pressed (`src/browser/target-families.ts`), not a page,
  because a tab that turns into a download never becomes one. When that is not known, nobody is told.
- **Scripts.** `run_script` runs each script, foreground or background, in its own worker thread (src/script/worker.ts); src/script/host.ts is the main-thread side and src/script/wire.ts the shared message and value encoding. Calls on browser objects block the worker on an `Atomics.wait` while the main thread runs them on the real Playwright object, so synchronous methods (locator chains, `url()`, `on()`) stay synchronous; a call that returns a promise answers with a pending id that is settled by a later message. Class instances come back as handles (released when the worker's proxy is collected, counted so a handle sent again in flight survives), plain data as structured-clone copies, and functions the script passes become callbacks the main thread invokes in the worker (functions given to `evaluate`, `$eval`, `addInitScript` and `waitForFunction` are sent as source). On timeout or cancel the host aborts the script's `signal`, waits up to 200 ms for its listeners, then terminates the worker and removes what the script registered.

- **What still differs in the owner's Chrome from one they start themselves.** One hidden window of the agents is there, and Chrome ends
  with pounce's service. `LC_ALL` is `C.UTF-8` so that file names are read right, while `LANGUAGE` keeps the
  language. `--password-store` is pounce's setting, `--no-first-run` keeps the welcome dialog of a new profile away, and every document request
  passes the address check. The console and passkey scripts are in all pages, and a page can find them.
  Pages are driven through the protocol pipe, which a site may notice. `--hide-crash-restore-bubble`, `--test-type` and
  `--no-default-browser-check` are no longer added; without the sandbox `--test-type` still is.

## Deferred, with reasons

- **Async iteration over browser objects** (for example the stream of `download.createReadStream()`) is not bridged; a script reads such data with `download.path()` or `saveAs()` instead. `fetch` runs inside the worker, so its bodies iterate as usual.
- **Cyclic plain values** cannot be passed between the script and the browser objects; they fail with a stack overflow error.
- **exposeFunction with patchright** never calls the function from the page (patchright limitation, also outside scripts); the e2e case for it runs on the Playwright engine only.
- **routeWebSocket** registrations made by a script cannot be removed when the script ends; Playwright has no API for it.
- **Tool-choice eval misses.** In the 16-task eval, measured before the tool consolidation, `product-price` read the page as plain text before asking for its structured data (now both `read_page`, `format: "text"` and `format: "structured"`; the eval tasks were updated but not run again), and `staging-layout` and `figma-match` pick the right tool first but then re-read the images themselves. Descriptions are not the lever there.
- **Logger after a long stall.** After an event-loop stall of about 10 s the log write timer fires late, reports one failed write and only counts later failures.
- **ERR_BLOCKED_BY_ADMINISTRATOR** policy lookup is covered by unit tests only; reproducing it end to end needs a policy file under `/etc`.
- **Auto-consent** clicks inside consent containers only; a site with an unusual banner structure may still need `dismiss_overlays` or a click.
- **Background throttling flags** (`--disable-background-timer-throttling`, `--disable-renderer-backgrounding`) stay on because agent work in background tabs depends on them; they cost CPU when many tabs are open.
- **`not_there_yet`** is in the protocol for a later pounce; this one says it to no kind.
