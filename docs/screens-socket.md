# The socket for screens

What a program that shows and uses the tabs of the agents says to pounce, and what pounce answers. MCP carries the tools;
pictures, sound, input and everything the owner does with a tab go over this socket. Turp is the program it was made for,
so the other side is called Turp here.

The types are in [`src/screens/messages.ts`](../src/screens/messages.ts). A sample of each message lies in
[`tests/screens-socket`](../tests/screens-socket); both sides are tested with them.

## The way in

- It is a Unix socket below `$XDG_RUNTIME_DIR`: `pounce/screens.sock`, or the path in `WEB_AGENT_SCREENS_SOCKET`. The
  folder has mode `0700` and the socket `0600`, so only the user who runs pounce can open it. There is no key and no port.
- The tool `close_session_tabs` names the absolute path in its `_meta`, under `com.cemalturkcan.turp/screens`.
- **Filled:** Only the daemon serves screens. Without an absolute `XDG_RUNTIME_DIR` it advertises no socket. The socket
  must stay below that directory. A live socket or another file is never replaced; a stale socket is reclaimed. A second
  daemon of the same user does not start on a socket another one serves, and names the variable. The variable counts
  from `config.json` as from the environment.
- **Filled:** The folder that holds the socket must belong to the user and be closed to all others, and the folders above it
  up to `$XDG_RUNTIME_DIR` must belong to the user and be writable by nobody else. When they are not, or the socket cannot be made, the
  daemon runs without a socket, says why on stderr and logs `screens_unavailable`; it changes no folder that was there.
- Several programs may be connected at once. Each is told of every tab; pictures, sound and answers go to the one that
  asked for them.

## A message

Numbers are unsigned, 32 bits, big-endian. A message is its length and its content, and the content is always the same:

| Part     | Holds                                  |
| -------- | -------------------------------------- |
| 4 bytes  | the length of everything that follows  |
| 4 bytes  | the length of the JSON                 |
| the JSON | one object, UTF-8                      |
| the rest | bytes, for the kinds below that say so |

- Every object has a `kind`. All fields named here are there each time; one without a value is `null`. A field that is not
  named here makes the message invalid.
- When the length of the JSON does not fit into its message, nothing after it can be read: the reader closes the connection.
- A `time` is in milliseconds since 1970. A place on a picture, `x` and `y`, is a share of its width and height from 0
  to 1. Sizes are CSS px of the page, those of a picture its own px.

## The version

The version is 1. Both sides send `hello` with it as soon as they are connected, and nothing else before they have read the
other one. When the versions differ, pounce sends the error `version` and closes the connection. A change of any kind,
field or code gives a new version. **Filled:** That begins with the first pounce that serves this socket in use. Until then a
change goes into version 1, and both sides change together.

## Requests and their answers

Every message of Turp but `hello` is a request with an `id`, a whole number above 0 that is new on this connection. Each
request is answered once, with `done` or `error`, both with its `id`. `to` in `done` is the kind of the request.

- **A state counts once it is confirmed.** What a request changes is told first, to everybody, and then confirmed:
  `changed` or `closed` comes before its `done`.
- Requests for one tab are carried out in the order in which they came. **Filled:** Moves of the pointer and turns of the wheel
  on a page are handed to the browser as they come, without waiting for the page to take the ones before, so a page that is
  busy gets them joined and a press behind them goes out at once. What follows a press, a key or a text waits until the page
  has taken it. On a window, moves that still wait are replaced by the newest and turns are added up; each request
  is answered. Only `give`, `take` and `close` pass a `take` that
  still waits. **Filled:** A `close` passes every request of its tab that still runs or waits, such as a `give` or a
  `copy` in a page that hangs: the one that runs is `cancelled`, and those behind it find the tab closed. The mark of a
  `secret` stays. The answer to a dialog passes them too, because the page does nothing else until it has it.
- An answer can take as long as it needs. There is no time limit.

| Error               | Means                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------- |
| `version`           | the other side speaks another version; the connection closes. `id` is `null`                        |
| `invalid`           | the message is not as described here. `id` is `null` when it could not be read                      |
| `unknown_kind`      | there is no such kind                                                                               |
| `not_there_yet`     | this pounce knows the kind and cannot do it; the present one says it to no kind                     |
| `unknown_tab`       | the tab is not open, or it is none this request may touch                                           |
| `unknown_session`   | no such MCP session is open                                                                         |
| `unknown_view`      | this connection watches no such view                                                                |
| `unknown_download`  | there is no such download, or it was collected                                                      |
| `stale`             | the `hold`, the `document`, the `number` or the `ask` is not the present one; nothing was done      |
| `cancelled`         | a waiting `take` was called off, or a `close` of the tab passed the request                         |
| `secret`            | a secret tab is neither given back nor kept                                                         |
| `refused`           | pounce does not do this, such as opening a local page in the owner's browser for an agent's session |
| `browser_ended`     | the browser it is about does not run                                                                |
| `download_complete` | the file was complete before it could be cancelled                                                  |
| `failed`            | it was tried and did not work                                                                       |

`message` says it in words, for a log. It has nothing in it that was typed or that a page shows.

## Tabs

After the two `hello`, pounce sends `tabs` with every tab of every session, those of ended sessions that are still open
too, and then a `download` for each one that was not collected. From then on:

| From pounce | Holds                      | When                                                                  |
| ----------- | -------------------------- | --------------------------------------------------------------------- |
| `tabs`      | `tabs`, a list of tabs     | once, after `hello`                                                   |
| `opened`    | `tab`                      | a tab is new                                                          |
| `changed`   | `tab`, whole, as it is now | any field of it has another value                                     |
| `closed`    | `tab`, its id; `reason`    | it is gone, for good                                                  |
| `typed`     | `tab`, `document`          | the owner typed into a password, card or code field, at the first key |
| `front`     | `from` and `tab`, two ids  | the owner went from one tab to another in the window of a job         |

A tab:

| Field              | Holds                                                                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | the id that the tools use too; never used twice, not after a restart either                                                             |
| `session`          | the MCP session it belongs to                                                                                                           |
| `opened`           | `by`: `agent`, with a tool; `page`, with `opener`, the id of the tab whose page did it; `owner`, in the window of a job or with `open`  |
| `browser`          | `agents` or `owner`                                                                                                                     |
| `title`, `address` | as the browser has them, the address whole                                                                                              |
| `width`, `height`  | of the page                                                                                                                             |
| `document`         | names the document that is open in the tab; another one after each load, the same after a change within the page                        |
| `privateTyped`     | the owner typed into a password, card or code field of this document                                                                    |
| `kept`             | the owner keeps it: the end of its session does not close it                                                                            |
| `secret`           | it is [closed for every tool](#a-secret-tab)                                                                                            |
| `holder`           | `null` while the agents have it; `state` `taking` while the running action still ends; `state` `held` with `hold` once the owner has it |

- **Filled:** MCP `navigate` selects `browser` when opening a tab. Omission means `agents`; an existing tab keeps its browser.
  The owner's browser accepts public HTTP(S) pages only. The caller must identify a public page made by agents or for
  tests with `self_made: true`; a public URL alone does not say who made it. Local addresses and non-web URLs are
  refused independently of that field. Only `owner_open` bypasses this rule. Closing the agents' window from outside
  stops further agent opens there for as long as this browser runs. It ends when it is quit, crashes, or its last window closes, whichever
  window that is, and the next `navigate` or `owner_open` starts it anew with a window for the agents. A file the owner is still
  loading holds that end back until it is there. Pages keep their native popup handles and opener relationships.
  Agent actions must not take desktop focus; a click by the owner keeps Chrome's own window behavior.
- **Filled:** The owner's Chrome starts as they would start it: through the wrapper of its channel (`google-chrome-stable`),
  so with the flags of `chrome-flags.conf`, with their extensions and with its ordinary window class. Pounce adds the profile
  folder, its pipe, a start without a window, no first-run dialog, the password store and the display platform, and
  nothing else of its own. Pages of the owner see the real focus and the motion, contrast and colour settings of the desktop.
  Extension popups, workers and hidden pages are not tabs; a page of an extension in a tab is a personal tab.
- **Filled:** On Hyprland the owner browser runs natively on Wayland. A runtime rule for the title of the one window
  pounce opens for the agents puts that window on a silent special workspace, and is switched off as soon as the window is there.
  Every window the owner opens is an ordinary one: on their workspace, tiled, with focus, also while an agent works. What an
  agent's page opens, popups and shift-clicked links included, becomes a tab of the agents' window there. A popup
  keeps its opener and handle; only the size asked for is dropped. The current workspace
  and focus stay as they were. No changes to the owner's config are needed. This requires the instance signature and
  the Lua window-rule API. A failed rule stops launch. On X11 the browser's private display connection filters focus
  requests while an agent acts on the opener. It gets a private copy of the session's X11 cookie for that display. What a killed pounce
  left of a rule or a display is taken away when the owner's browser starts next.
- **Filled:** The virtual display of the agents' browser asks for a cookie, which only this pounce and its Chrome have.
- **Filled:** In the owner's browser a document is checked with all its frames and popups: one that an agent's tab holds or
  opened never loads a local address, and the owner's own tabs load what they like.
- **Which tabs.** Those a session opened, and those their pages opened. A tab of the owner is never named, and neither is one
  that a page opened without a known opener.
- **A tab a page opened** has the session, the holder, `kept` and `secret` of its opener from the start. One that is held
  has a `hold` of its own.
- **The reasons** of `closed`: `page`, the page closed itself; `agent`, a tool closed it; `owner`, in the window of a job;
  `turp`, the request `close` or the end of keeping; `session_ended`, with its session; `crashed`, the page crashed, and
  pounce closes such a tab; `browser_ended`.
- **Filled: The cookies of a tab.** In the agents' browser all sessions share one set of cookies and site data, but for local
  addresses: each session has a set of its own for those, so two jobs on two ports of one machine sign out without
  touching each other. Local are `localhost`, private and link-local IP addresses, names without a dot, those below
  `.localhost`, `.local`, `.test`, `.internal` and `.home.arpa`, and names that lead to such an IP address. The set lives in
  memory, and goes with its session and the last of its tabs. `move` takes it to the new session when that has none yet.
- **Filled:** The place of a tab is settled when it opens. A tool that would take it to an address of the other kind is refused
  and told to open a new tab. A page with the shared cookies that leads to a local address gets no
  answer there, also in a frame at any depth or in a popup, and the agent is told; pounce goes by the name in the address then,
  so one that only leads to a local IP address passes. The tabs a page opens have the cookies of their opener.
- **Filled:** `navigate` with `clean: true`, and `openTab(url, "clean")` in a script, open a tab with cookies of its own, for any
  address. They go when it and the tabs its pages opened are closed. The owner's browser has none.
- **A tab goes with its session**, unless it is kept or the owner has it. One of an ended session closes as soon as it is
  neither.
- **Filled:** A reservation for tab ids must reach disk before any of the ids can be used. If it cannot be saved or
  an existing reservation cannot be read, opening fails rather than risk reusing an id.
- **Filled:** Moving from a live session is `refused`. An expired session ends like one closed by DELETE. If an
  `open` fails to navigate, the new tab is closed instead of leaving a held tab with no answer.
- Pounce opens no tab again after its own restart: `tabs` is empty then.

| From Turp | Holds                           | Does                                                                                                                              |
| --------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `keep`    | `tab`, `kept`                   | keeps it, or no longer                                                                                                            |
| `close`   | `tab`                           | closes it, also one that asks before leaving, is kept or in the owner's hand                                                      |
| `open`    | `session`, `browser`, `address` | opens the address in a new tab of this session, opened by the owner and in their hand from the start. `done` has `tab` and `hold` |
| `move`    | `tab`, `session`                | gives a tab whose session has ended to a new one, with everything in it                                                           |
| `go`      | `tab`, `hold`, `to`             | `back` or `reload`, for the owner                                                                                                 |

## Watching

| From Turp | Holds                                       | Does                                                                                                       |
| --------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `watch`   | `view`, `tab`, `surface`, `format`, `width` | sends pictures from now on, the first one at once and whole. The same `view` again replaces what it showed |
| `unwatch` | `view`                                      | ends it                                                                                                    |
| `whole`   | `view`                                      | makes the next picture a whole one and sends it at once, after Turp left some out                          |
| `listen`  | `tab`, `on`                                 | sends the sound of this tab, or no longer                                                                  |

- `view` is a number Turp chooses, for one size and format of one tab. A tab is captured only while a view shows it, and
  once for all that want the same.
- `surface` is `page`, or `window` for the whole window of the job, only in the agents' browser. While a view shows the
  window, pounce keeps its tab in front there and says with `front` when the owner goes to another one. The view still
  names the first tab then, and its pictures stop until Turp watches the other one.
- **Filled:** Every job has its window whole on the virtual display, in its upper left corner when Chrome put it beyond the
  edge, however many jobs have one.
- **Filled:** A session is the job boundary. Only a headed agents' browser on its own virtual display can show a
  window. Tabs that share cookies go together in one native window. Chrome keeps different cookie stores in
  separate native windows; the job view also offers its other tabs without moving them between stores. A change
  of tab ends input on the old view immediately. Turp follows `front` with a new watch, and handles giving back and
  taking separately. Closing a tab sends `closed` before `front` and never takes the next tab. No `front` follows the
  last close. Native new tabs opened by the owner start held like `open`.
- With `width` `null` the picture is unscaled and comes with every change. With a number it has this width and comes when
  something changed, at most once a second.
- `format` is `png`, `jpeg` or `h264`. A view in `png` gets `jpeg` while PNG cannot keep up. Each picture names what it is.

| From pounce | Holds                                                                                      | Bytes           |
| ----------- | ------------------------------------------------------------------------------------------ | --------------- |
| `picture`   | `view`, `tab`, `number`, `document`, `format`, `codec`, `width`, `height`, `time`, `whole` | the picture     |
| `silent`    | `view`, `tab`, `last`, the time of the last picture or `null`, `reason`                    | none            |
| `sound`     | `tab`, `format` (`opus`), `rate`, `channels`, `time`                                       | one Opus packet |

- `number` counts the pictures of a view from 1. PNG and JPEG are always `whole`. H.264 is Annex B, one picture for each
  message; a whole one has its parameter sets before it and names its `codec` for WebCodecs, the others have `null` there.
- **Nothing is queued.** While Turp reads slower than pictures come, pounce leaves out all but the newest, and the next one
  is whole.
- When nothing moves nothing is sent, and that is no fault. `silent` says that no picture can come: `source`, the page or
  the browser gives none; `protected`, the browser does not let it be captured. The next picture ends it.
- **Filled:** A width asks for a JPEG thumbnail. An explicit `whole` or a new watch also refreshes a still page.
  Requests for one view keep their order across tabs. Its number starts over on replacement. When PNG takes
  longer than the gap between changes, the page switches to JPEG until it has stood still for 200 ms.
- **Filled:** An unscaled page that keeps moving gives a picture about every 30 ms, so that coding them leaves room for the
  page itself. Once it stands still it is captured anew: the last picture is whole, and the page as it stands.
- **Filled:** A picture of a page has the proportions of the page, also while Chrome gives the tab another room in its
  window, as with the bar it shows while a tab is heard. A page with an emulated size or a `fit` keeps that size then, and a
  picture of another size is not sent, except while the page waits at a dialog and cannot be drawn anew. When that size
  ends the page fills the room it has by then. In a picture of the window such a page stands unscaled at the upper left
  of its room, cut where it is larger, and what the owner does on it goes to that place of the page.
- **Filled:** `input` on a window is `stale` when the window has another size than in the last picture. When only the room of
  its page has, that holds for all but moving and releasing the pointer, so that no button stays down.
- **Filled:** H.264 has even sides only. For a page with an odd one the video has one px more at the right or the bottom,
  without scaling, and `width` and `height` say how much of it is the page. The rest is not to be drawn.
- **Filled:** A socket that has not drained gets a fresh whole picture after the drain, not a queue of old ones.
  A silent view resumes with a whole picture too. Page input needs a picture of this document on this connection.
- Sound comes from tabs of the agents' browser alone; `listen` for one of the owner's is `refused`.
- **Filled:** `listen` is per connection and tab, independent of pictures. Turp switches a panel by turning off the
  old tab and turning on the new one. Different panels can hear different tabs through one connection. A repeated
  `on` is still one listener. The last `off`, disconnect or tab close stops capture. Each packet is raw stereo Opus
  at 48 kHz. A slow connection misses packets rather than playing them late.
- **Filled:** A tab with cookies of its own, a local or a clean one, is captured from within its page, which Chrome allows only
  at `https` addresses and on this machine. Another `http` address has no sound there: `listen` is `failed`. A new document
  goes on being heard. While such a page waits at a dialog `listen` is `done` at once, and what it asks for holds from the
  answer on.

## The owner's hand on a tab

| From Turp | Holds                                                    | Does                                                                                                                                  |
| --------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `take`    | `tab`                                                    | ends the running action between two steps, releases keys and buttons, closes the tab for tools, recorders and logs. `done` has `hold` |
| `give`    | `tab`                                                    | gives it back to the agents, or calls off a `take` that still waits                                                                   |
| `input`   | `tab`, `hold`, `document`, `number`, `surface`, `action` | one thing the owner did                                                                                                               |
| `answer`  | `tab`, `hold`, `ask`, `answer`                           | answers what the page [asks](#what-a-page-asks)                                                                                       |
| `copy`    | `tab`, `hold`                                            | `done` has `text`, the selected text, empty without any                                                                               |
| `fit`     | `tab`, `hold`, `size`                                    | gives the page this `width` and `height` for a while, with `null` the size it had                                                     |

- **Filled:** Taking a tab or marking it secret also stops tools, scripts and recordings on the tabs related to it, and
  closes them until it is over. What is related is settled once, when a tab opens: one that a page opened without
  `noopener` belongs to the group of its opener for good, every other tab starts a group. An opener set to `null`, a
  closed tab between two others or a navigation changes nothing. A tab that is still opening counts as one of its opener's
  group, and a `take` or `secret` in that moment waits until it is settled or closed. The agent hears when work or
  intercept rules on a related page end. Unrelated pages, individual requests and site permissions keep working.
- **Filled:** Tools cannot read a protected page through its cookie set or browser: listeners for requests, responses or
  the console, routes, cookies and browser-wide DevTools sessions have to wait, and a script that uses one is ended by a
  `take`. What hands out nothing of a page, such as the event `page`, the number of listeners, timeouts or the version of
  the browser, goes on. The event `page` passes over a tab that opens in the owner's hand or secret. A
  DevTools session for an open page or one of its frames can use every domain that works on that page; it reads and sets
  cookies while no tab with the same cookies is protected. While screens are served, agents cannot navigate
  to Chrome or extension pages or use the extension worker. Pounce does not delete browser history.
- **Taking.** The tab is `taking` until the action has ended; no new one of an agent begins there. When it cannot be ended,
  `take` has no answer yet. `take` once more tries again and gets the answer; the one before is `cancelled`. After `give` the
  agents have the tab as before, and the waiting `take` is `cancelled`.
- **Filled:** An already sent browser call may still have an effect. The tool says its result is unknown, and even a
  timed-out or unawaited script call must settle before confirmation. Jobs queued on the tab are cancelled too. A tab
  opened during the wait follows the outcome of its opener's take unless separately taken or given back. Recordings end
  as on tab close; intercept rules are removed. Lists show the id and that the owner has the tab instead of page details.
- **`hold`** is a number that is new with each confirmed `take`, also when the owner already had the tab. What comes with an
  older one is `stale`.
- **`input` is looked at once more when it is carried out:** the tab is held with this `hold`, the `document` is the present
  one, and `number` is higher than the last one of this `hold`. Otherwise it is `stale`, nothing reaches the page, and
  nothing is tried again. `done` means that the browser has it.
- Giving back, a `hold` that ends and a connection that ends release every key and button that is still down.
- **Filled:** The size of a `fit` ends with its `hold` too: with `give`, with another `take`, and with the connection that
  asked for it. The page gets back the size it had, also the one of a device that an agent emulates.
- **Filled:** During a drag, consecutive sizes waiting on the same connection for the same hold are applied once, at the
  last size. Each request gets the result of that change, in order. A return to the original size is a separate step.
- **Filled:** While a dialog is open the page takes no input: `input`, `go`, `copy`, `fit` and the `answer` to another question are
  `stale` until it is answered, and that question stays open. An
  `input` or `go` that opens one is `done` at once. A tab can be taken and given back while its dialog is open.

An `action` by its `type`:

| `type`    | Holds                                                                                                                                                                                                |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pointer` | `phase` (`move`, `down`, `up`), `x`, `y`, `button` (`none`, `left`, `middle`, `right`; of a move the one that is down), `clicks` (2 for the second press of a double one, 0 for a move), `modifiers` |
| `wheel`   | `x`, `y`, `deltaX` and `deltaY` in CSS px, `modifiers`                                                                                                                                               |
| `key`     | `phase` (`down`, `up`), `key` and `code` as a `KeyboardEvent` has them, `repeat`, `modifiers`                                                                                                        |
| `text`    | `text`, finished: letters of a phone's keyboard, composed ones and what is pasted                                                                                                                    |

`modifiers` is a list of `alt`, `control`, `meta` and `shift`. A page that is shown as on a phone gets the pointer as a
touch.

### When the owner has done it

| From   | Kind       | Holds                                                                                                       |
| ------ | ---------- | ----------------------------------------------------------------------------------------------------------- |
| Turp   | `expect`   | `tab`, `question`, an id of Turp, and `when`: `type` `address` with `address`, or `type` `text` with `text` |
| Turp   | `forget`   | `question`: it is over. One that is not known is confirmed too                                              |
| Turp   | `shows`    | `sessions`, the MCP sessions whose tabs it shows to the owner; the list takes the place of the one before   |
| pounce | `happened` | `tab`, `question`                                                                                           |

An address holds when the page has the same origin and its path is the same or lies below; what follows `?` counts only when
the address names it. A text holds when the page shows it, in a frame too. What holds already is told at once. `happened`
comes once, and the question is forgotten with it. `expect` for a secret tab is `secret`.

- **Filled:** Each value named after `?` has to be there; others may stand beside it, in any order. What follows `#` counts only
  when it is named too. What is no address is `invalid`.
- **Filled:** A text is found whatever its case. It is shown when Playwright finds it in one element of the page and calls that
  element visible, so words that a page hides by clipping, opacity or a hidden part of the same element count too. pounce looks
  about three times a second, and less often at a page so large that a look takes long.
- **Filled:** `expect` does not wait behind a `take` of its tab. For a question that is expected already the new one replaces the
  old. `happened` goes to the connection that asked, whoever has the tab, and never comes after the `done` of `forget`. An
  expectation ends with its tab, without a word.
- **Filled:** When a connected program names in `shows` both the session that calls the tool `handoff` and that of the tab, the
  tool brings no window forward, notifies nobody and does not wait. It answers at once with the tab, what is needed and when
  it is done, and the agent asks its owner with that. For every other session it brings a tab of the owner's browser forward,
  notifies and waits. The agents' browser has no window on the desktop, so for its tabs the tool notifies nobody there: it
  fails at once, and says to open the address with `browser: "owner"` and hand that tab over, or, for a step that is done
  elsewhere, such as an approval on a phone, to ask in the conversation.
- **Filled:** `shows` may name no session, or one that pounce does not know. It counts for its own connection. Turp says it after
  each `tabs`, and before the first call of a new session.
- **Filled:** When the last connection that shows the session of a `handoff` ends before the step is done and before its
  `timeout_ms` is over, pounce asks the owner itself: it brings a tab of the owner's browser forward, notifies, and waits
  `timeout_ms` anew. The agent hears how it went with its next action on the tab; for a tab of the agents' browser it hears
  there that nobody was asked, and the way above. A tab that was marked secret, has closed or got a newer `handoff` since is
  left alone. The end of pounce itself asks nobody.
- **Filled:** Forward means for a tab in the owner's browser that the agents' window there comes onto the desktop with the tab in
  front, and goes back when no `handoff` needs it any more. When the time ran out it stays until the tab closes or a later
  `handoff` of it is done, because the owner may still be at it.

### What stays covered

What the owner typed into a password, card or code field while they had the tab leaves pounce in no text and no picture once
the tab is given back, however short it is. In a text `<covered>` stands in its place, in a picture a grey area.

- **Filled:** Such a field is one of type `password`, also after the page turned it into plain text; one whose `autocomplete` is a
  password, a code or a card; one whose name, label or placeholder says so in English, Turkish, German, French or Spanish, also with an ending or in a compound; and
  four or more boxes of one character. The same fields count for `typed` and `privateTyped`.
- **Filled:** The page itself is covered before the agents have it, so screenshots, recordings, prints and the pictures of a
  `watch` all show the cover. The next `take` uncovers it for the owner. A copy of the value elsewhere in that document, as
  text or in a field put in the place of the first one, is covered too. In a picture of another document, such as the next page
  or another frame, a copy in the text stays readable, as does one that is drawn or cut into pieces; texts cover it.
- **Filled:** In texts the value is covered in tool results, logs, saved files, requests to models, and `title` and `address` of a
  tab, for all sessions: as it is, with the spaces or dashes of a card number, and as JSON, HTML and addresses write it. A
  number, and a value under four characters, is covered where it stands by itself: `417` in `cvv=417`, not in `4170`. The
  references of a snapshot stay as they are. In a file with JSON a bare number becomes `null`.
- **Filled:** The values are held in memory until a minute after the tab has closed and its last action has ended, because a
  request or a script can still hold them when the page no longer does. They are written nowhere.
- **Filled:** A field that an agent empties or fills anew is its own from then on.
- Not covered: a value a script takes apart or encodes, a field in a closed shadow root, and binary files.

### A secret tab

`secret` with `tab` closes the tab, and every tab its pages open from then on, for all tools, pictures of tools, recorders and
logs of every session until it is gone. It is confirmed once this holds, and nothing takes it back: `give` and `keep` are
answered with the error `secret`. It says nothing about who holds the tab. Only views, input and `close` still reach it. A
tab that cannot be closed stays shut.

- **Filled:** The mark blocks new work immediately. A repeated request waits for the same protection, even after
  disconnect. Only `done` confirms that earlier work and recording have ended, including browser and context traces
  a script left running. A failed request never removes the mark.
- **Filled:** The tools omit these tabs from lists and session cleanup. No title or address of one goes into tab history.
  The live views use the private socket as before; the program on it serves only the owner's devices.
- **Filled:** Closing the marked tab closes its later popups, including their popups, even when an intermediate tab
  is gone. A failed close can be requested again for a surviving tab. The mark outlives a socket, not the browser:
  after daemon death the old pages are gone and their ids cannot address new pages.

## What a page asks

| From pounce | Holds                                                                           |
| ----------- | ------------------------------------------------------------------------------- |
| `asks`      | `tab`, `document`, `ask`, a number that is new for each, and `asks`, what it is |
| `asked`     | `tab`, `ask`: it is over, whoever answered it, or the page went on              |

| `type` in `asks` | Holds                                                                                                | `answer` holds, with the same `type`                        |
| ---------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `dialog`         | `dialog` (`alert`, `confirm`, `prompt`, `beforeunload`), `message`, `value`, what stands in a prompt | `accept`; `text` for a prompt, else `null`                  |
| `file`           | `accept` as the page gave it, `multiple`, `folder`                                                   | `paths`, absolute, on this machine; empty for none          |
| `list`           | `multiple`, `options` with `label`, `group`, `disabled`, `chosen`                                    | `chosen`, the positions in `options` from 0                 |
| `date`           | `field` (`date`, `datetime-local`, `month`, `time`, `week`), `value`, `min`, `max`                   | `value`, as the field has it; empty to clear it             |
| `colour`         | `value`, such as `#1a5fb4`                                                                           | `value`                                                     |
| `permission`     | `wants`: `camera`, `microphone`, `location`, `notifications`                                         | nothing: pounce has refused it, and `asked` follows at once |
| `passkey`        |                                                                                                      | nothing: it needs the key at the PC                         |
| `app`            | `link`                                                                                               | nothing: no app is opened                                   |

- **Filled:** After the `download` messages of a new connection comes an `asks` for each question that is still open. A
  question ends with its document, its frame and its tab too. A `list`, a `date` and a `colour` also end when their field is
  disabled or hidden and when the owner goes on to something else in the same document.
- **Filled:** A `file` question is modal like Chrome's own chooser: it belongs to the field that opened it, and the file always
  goes to that field. It ends only when it is answered or called off, when another chooser opens in the same tab, when its
  field has left the document, when its frame went to another document or is gone, and with its tab. A click, a key or Tab
  elsewhere, the use of another field and a field that is disabled meanwhile leave it open. A field that is not in the page
  when the question comes keeps it, because many pages make one for a single click.
- **Filled:** An answer of another `type`, a date outside of `min` and `max`, an option that is disabled or not there, two
  options or files where one is asked for, and a path that is not absolute are `invalid`; the question stays open.
- **Filled:** No picker of the browser opens in a tab that is shown, not for the agents either; they set a field with `fill`.
  No file means that the choice was called off, and the page is told so. No option of a `list` without `multiple`
  leaves the choice as it is.
- **Filled:** A camera, microphone, place or notification that an agent allowed for a test in the agents' browser is not
  refused. In the owner's browser all of them are. A page that wants a picture of the screen or of a tab gets none, and
  nothing is told.
- **Filled:** `folder` goes to a site only from the tab in front of its window. In the agents' browser pounce brings it there
  first; in the owner's, where no tab is brought forward, the answer can be `failed`.
- The file at a path is given to the site as it is, under its own name.
- While the agents have the tab they answer with their tools, and `asks` is only shown: there is no `hold` to answer with.
- **Filled:** A tab whose page asks while it still loads is `opened` at once, with the size of its opener until its own is known.
  When a page asks before the browser has made its tab, nobody can see the question: pounce accepts an `alert` and
  dismisses the others, and tells the agent on the tab that opened it.
- What a page prints comes as a `download`, a PDF.
- **Filled:** The PDF is named after the title of the page, with `-` for a slash, and `page.pdf` without a title.

### Downloads

| From   | Kind               | Holds                                                                                                           |
| ------ | ------------------ | --------------------------------------------------------------------------------------------------------------- |
| pounce | `download`         | `download`, its id; `tab`, `session`, `name`, `state`, `received` and `size` in bytes, `path`, `held`, `secret` |
| Turp   | `cancel_download`  | `download`: ends it and leaves no file. `download_complete` when it was faster                                  |
| Turp   | `collect_download` | `download`: Turp has taken the file away, or does not want it, and pounce forgets it. One on its way is ended   |

- `state` is `running`, `complete`, `broken` or `cancelled`. It is told with each change of the state, and while it runs at most
  once a second. `size` is `null` while the site does not say it.
- `path` is there only when it is `complete`. The file is Turp's then, to move away.
- `held` and `secret` say how the tab was when the download began, because the tab can be gone.
- One that is on its way when its tab closes is `broken`, without a file. In the owner's browser it goes on and is told at its end.
- **Filled:** The tab of a `download` is the one whose page or frame began it. When a link, a click with ctrl or shift or a
  middle click opens another tab for it, it is the tab the link was in. The file gets its name when it is complete; until then
  nothing stands in the folder of `path`.
- **Filled:** In the owner's browser Chrome saves by itself, for agents too: `path` is a copy in the `agent` folder, to move away
  like any other, and the file Chrome saved stays with the owner. Neither `collect_download` nor anything else here removes that one.
  Chrome can ask the owner first where to save or whether to keep a file; until they answer the download is `running`. When no copy
  can be made it is `broken`, and the agent is told where Chrome put the file.
- **Filled:** Chrome is never told to end a download there. After `cancel_download` it is `cancelled` and after `collect_download`
  forgotten, both without a copy, and Chrome loads the file on for the owner. When that browser itself ends, a running one is `broken`.
- **Filled:** When a page of the owner's browser starts several files by itself, Chrome may hold back all after the first until the
  owner allows them. It says nothing of that here, so such a file is no `download`. A click for each file avoids it.
- **Filled:** In the agents' browser a file that cannot be saved to its folder is kept in `downloads/unsaved` of the data folder and
  told as `complete` with that `path`. One that was `broken` and goes on later is a new `download`. In the owner's browser Chrome
  says nothing of a download that goes on after it broke; the file is there, and nobody is told.
- **Filled:** When it cannot be told which tab began a download, as with a frame that is gone at once, nobody is told.
- **Filled:** `collect_download` leaves a complete file where it lies. The agents hear of a file that came while the owner had
  the tab when it is given back, if the file is still there.
- **Filled:** A `complete` one that nobody collected is told on after its Chrome has ended. When pounce itself ends it is told
  no more, but its file stays at its `path`. What the owner downloads in a tab of their own is no `download` here;
  pounce does not touch it.

## A copy as a picture

`draw` draws what stands in its bytes, out of sight, without scripts and without a network, and `done` has the picture as PNG
in its bytes, with `format`, `width` and `height`. It is a tab in no list.

| Field             | Holds                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `content`         | `html`, a page in one file; `svg`; `image`, any picture the browser can show                                                                               |
| `width`, `height` | the size it is drawn in. `null` for the size of the picture itself, and for the height of a page that is as high as what stands in it                      |
| `part`            | `whole`, all of it with the mark; `close`, the marked place in twice the px with some room around it, at least 400 × 300 of its px. `close` needs a `mark` |
| `mark`            | `null`; `type` `point` with `x`, `y`; `area` with `x`, `y`, `width`, `height`; `lines` with `from`, `to`                                                   |

- The mark is a ring around a point, a line around an area, and for `lines` a line around the blocks whose `data-source`,
  such as `12-14`, has one of these lines. It covers none of them. For a point the close picture shows the element that
  stands there.
- A part of a page that was scrolled has `data-turp-scroll` with how far, left and top in CSS px: `data-turp-scroll="0 40"`.
  Pounce scrolls it there before it draws.
- **Filled:** A mark lies outside of what it marks, with a gap of 2 px. Where it reaches beyond what is drawn, the picture grows
  there, in white, so `width` and `height` of `done` can be larger than those asked for.
- **Filled:** `lines` marks the innermost blocks that have the lines: the rows of a table and not the table. An outer block
  is marked when its inner ones lack the first or the last of the lines it has. A block with no box is left out of this
  choice. For `display:contents` the boxes of the children count. Lines that no block has are `failed`.
- **Filled:** A point on a pseudo-element belongs to its host, and one on a frame's root belongs to the frame. For an
  element with no box the nearest ancestor with a box counts instead, if there is one.
- **Filled:** When nothing but the page itself stands at a point, and for `image`, the close picture shows the surroundings of
  the point. The least size, 400 × 300, is counted in CSS px of the copy, so the picture has at least 800 × 600 px of its own.
- **Filled:** With one of `width` and `height`, an `image` or `svg` keeps its proportions. An `svg` that names no size has that of
  its `viewBox`, and without one 300 × 150. An `html` without a `width` is `invalid`.
- **Filled:** Animations that end are drawn at their end, endless ones as if there were none. That holds for CSS and SVG, in
  the page, its frames and its shadow roots, open or closed. An SVG animation that has not ended after 30 days counts as endless.
  A moving SVG inside an `<img>` or a background is drawn as it begins: the browser gives no hold on it.
- **Filled:** Sizes, places and marks are taken after that. An `html` without a `height` is made as high as its content until that
  stays; when it still grows after three times, as with parts of `100vh` one below the other, it is as high as its content is in
  the lowest window.
- **Filled:** The page of a copy sees one px per CSS px (`devicePixelRatio` 1) in every picture, so the twofold close picture shows
  the same content as the whole one, only sharper.
- **Filled:** The copy is drawn in a browser of its own without a window, a profile or a way to any address. It is started for
  the picture and ends with it, or when the connection that asked for it closes. The browser of the agents need not run.
- What cannot be drawn is `failed`; a `close` without a mark is `invalid`.

## The owner's own tabs

Only over this socket, and only on the owner's word; the MCP tools refuse all of it. `unknown_tab` is the answer for a tab of an
agent.

| From Turp     | Holds                        | Does                                                                                                                            |
| ------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `owner_list`  |                              | `done` has `tabs`, each with `id`, `title`, `address`, `window`, `place` from 1, `front`, `sound`, `lookedAt`, a time or `null` |
| `owner_open`  | `address`                    | opens it in front of the owner, a local page too, and starts the browser when it does not run                                   |
| `owner_front` | `tab`                        | brings it forward                                                                                                               |
| `owner_move`  | `tab`, `window`, `place`     | moves it there                                                                                                                  |
| `owner_close` | `tab`, `address` of the list | looks once more and closes, in one step. `done` has `title`, `address` and `stayed`, `null` when it is closed                   |

`stayed` is `typed`, `transfer`, `in_use` or `unknown`, or `changed` when the tab is gone or has another address than the list
said; `title` and `address` are those of now then, or the last known ones. Turp closes several one after the other, so what
was not sent yet is not closed when the owner says stop. Without a running browser all but `owner_open` are `browser_ended`.

- **Filled:** Personal tabs use the browser's native order, not the order of discovery. Pounce calls Chrome's tab and
  window controls from a hidden, non-interactive Chrome resource, without an extension in the owner's browser.
  A tab in an app window is a personal tab too, but only a normal window is a destination. Incognito and guest windows, those of
  another profile, the developer tools and a picture in picture are not listed. In pages of another profile, incognito and guest
  windows included, pounce does not watch for what the owner typed.
  `lookedAt` is the time of the list for the tab in front of the owner; for others it is when they last came to the front, or
  a later list that found them in front of the owner. Pounce registers no listener with Chrome's tab and window controls, because
  such a listener ends the whole browser when an incognito window opens.
  The agents' own window is never a destination. A new personal tab goes in the last used personal window or,
  if there is none, in a new one. The agents’ window leaves its hidden workspace for a `handoff` only. The private ids last for the life of the native tabs and are not recycled.
- **Filled:** `pounce open` and `POST /open` open a personal tab in the same way as `owner_open`, with or without a program at
  the socket.
- **Filled:** Pounce stops page input and pauses the renderers for the final check. A missing frame, an incomplete
  inspection within the normal action deadline or a page whose state cannot be confirmed means `unknown`. A pending
  request carrying an upload, a download or an unsent file means `transfer`. Edited fields, editors and leave prompts
  mean `typed`; a field that holds what Chrome itself puts there, as in a colour or a range, does not. A tab playing
  sound or capturing media, or the front tab of a window looked at within a minute, stays `in_use`. A tab kept open resumes; closing uses the inspected target, never a lookup by address or position.

## When the connection ends

| Ends with it                                                                                                    | Stays                                                 |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| views, listening, what is expected, what is shown, a `take` that waits, keys that are down, the size of a `fit` | tabs, a confirmed `hold`, `kept`, `secret`, downloads |

No tab is opened, closed or given back by it. Turp connects again, reads `tabs` and compares; what it shows and wants to watch,
hear and expect it says anew. An `input` or another request without an answer is not sent again.

When pounce itself ends, all of this is gone with its browsers, but the files of complete downloads, and `tabs` is empty at the next start.
