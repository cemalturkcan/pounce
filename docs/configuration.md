# Configuration

`pounce install` writes everything described here. You only need this page to change a setting by hand or to run
pounce somewhere unusual.

## Folders

| What       | Where                                                          | Notes                                                                                                                                                                                                                                     |
| ---------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Binary     | `$XDG_BIN_HOME/pounce`, else `~/.local/bin/pounce`             | Left alone when pounce runs from a package manager (`bun add -g`)                                                                                                                                                                         |
| Config dir | `$XDG_CONFIG_HOME/pounce`, else `~/.config/pounce`             | Holds `config.json` and an optional `ask-adapter.mjs`                                                                                                                                                                                     |
| Data dir   | `$XDG_DATA_HOME/pounce`, else `~/.local/share/pounce`          | Holds `profile/` (your browser), `agents-profile/` (the agents' browser), `output/`, `sites/`, `logs/`, `displays/` (X11 cookies, only while a browser with a window runs) and the daemon registry `daemon.json`                          |
| Service    | `$XDG_CONFIG_HOME/systemd/user/pounce.service`                 | See [Service](#service)                                                                                                                                                                                                                   |
| Socket     | `$XDG_RUNTIME_DIR/pounce/screens.sock`                         | For programs that show and use the tabs; see [screens-socket.md](screens-socket.md)                                                                                                                                                       |
| Downloads  | Chrome's `download.default_directory`, else `XDG_DOWNLOAD_DIR` | From the preferences of each profile and `user-dirs.dirs`, else `~/Downloads`; agents' downloads go to its `agent` subfolder. In the owner's browser Chrome saves everything itself, by its own settings; an agent gets a copy in `agent` |

Older installs used other names. When the new folder does not exist and the old one does, the old one is used and
nothing is moved:

- config: `~/.config/web-agent-mcp` (always under `$HOME`, whatever `XDG_CONFIG_HOME` says)
- data: `$XDG_DATA_HOME/claude-code-pair/web-agent` (`~/.local/share/claude-code-pair/web-agent`)

## config.json

The installer saves its answers here with mode `0600`. Every field is optional.

```json
{
  "agents": ["claude", "codex"],
  "entries": { "claude": { "type": "http", "url": "http://127.0.0.1:29741/mcp" } },
  "ask": { "mode": "claude" },
  "profile": "fresh",
  "desktop": false,
  "env": { "WEB_AGENT_CHROME_EXECUTABLE": "/usr/bin/chromium" }
}
```

| Field     | Meaning                                                                                                                                                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agents`  | The agents picked last time; the picker starts with them checked                                                                                                                                                                           |
| `entries` | The MCP entry pounce wrote into each agent's config. A `pounce` entry that differs from this one is someone else's and is left alone. A `web-agent-mcp` entry from an older install that points at the same daemon is replaced by `pounce` |
| `ask`     | The model behind `ask_pages` and `compare_design`; see below. Without it, `claude` is used                                                                                                                                                 |
| `profile` | `fresh`, or the profile that was copied, as `<browser>:<profile dir>` (for example `chrome:Default`)                                                                                                                                       |
| `desktop` | Whether pounce was made the default browser                                                                                                                                                                                                |
| `env`     | `WEB_AGENT_*` variables from [the list below](#environment-variables), kept from every `pounce install` run that had them set, except `WEB_AGENT_ASK_ADAPTER`, which `ask` replaces                                                        |

`ask` takes one of these:

| Value                                         | Model                                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `{ "mode": "claude" }`                        | Your Claude Code login (`~/.claude/.credentials.json`, or `$CLAUDE_CONFIG_DIR`)          |
| `{ "mode": "api-key", "apiKey": "sk-ant-…" }` | An Anthropic API key; `ANTHROPIC_API_KEY` in the daemon's environment takes precedence   |
| `{ "mode": "adapter", "path": "/abs/x.mjs" }` | Your own adapter module; see [adapters.md](adapters.md)                                  |
| `{ "mode": "off" }`                           | `ask_pages` and the model layer of `compare_design` refuse and point at `pounce install` |

The daemon reads `config.json` when it starts, so restart it after a change. An invalid file stops the daemon with a
message; `pounce install` offers to rewrite it and keeps a copy as `config.json.bak-<time>`.

## Environment variables

Environment variables override the defaults above. `pounce install` saves the `WEB_AGENT_*` variables set when it
runs in the `env` field of `config.json`, adding to those saved by earlier runs, so the daemon, `pounce mcp`,
`pounce open` and the desktop entry all use them. `WEB_AGENT_ASK_ADAPTER` is not saved, since the `ask` setting
holds that choice, and a saved one is dropped. A variable set in the environment overrides the saved value; to drop
a saved one, delete it from `env` and restart the daemon.

| Variable                                                   | Default                                                  | Purpose                                                                                                                                               |
| ---------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEB_AGENT_DAEMON_DATA_DIR` / `WEB_AGENT_DATA_DIR`         | the data dir above                                       | Data dir                                                                                                                                              |
| `WEB_AGENT_DAEMON_PORT`                                    | `29741`                                                  | Daemon port on `127.0.0.1`                                                                                                                            |
| `WEB_AGENT_CHROME_USER_DATA_DIR`                           | `<data dir>/profile`                                     | Profile of your browser, the one `import-profile` fills; the agents' browser is always on `<data dir>/agents-profile`                                 |
| `WEB_AGENT_SCREENS_SOCKET`                                 | `$XDG_RUNTIME_DIR/pounce/screens.sock`                   | Path of the screens socket, below `$XDG_RUNTIME_DIR` in a folder closed to other users; a second daemon needs one of its own                          |
| `WEB_AGENT_OUTPUT_DIR`                                     | `<data dir>/output`                                      | Bulky results: snapshots, collected pages, screenshots, network exports, recordings                                                                   |
| `WEB_AGENT_SITES_DIR`                                      | `<data dir>/sites`                                       | Per-site notes kept by `site`                                                                                                                         |
| `WEB_AGENT_LOG_DIR`                                        | `<data dir>/logs`                                        | Daemon log                                                                                                                                            |
| `WEB_AGENT_LOG_LEVEL`                                      | `info`                                                   | `debug`, `info`, `warn` or `error`; `debug` adds the start of every tool result                                                                       |
| `WEB_AGENT_ENGINE`                                         | `patchright`                                             | `patchright` or `playwright`                                                                                                                          |
| `WEB_AGENT_CHROME_CHANNEL` / `WEB_AGENT_CHROME_EXECUTABLE` | `chrome`                                                 | Which browser to launch                                                                                                                               |
| `WEB_AGENT_HEADLESS`                                       | headed when `DISPLAY` or `WAYLAND_DISPLAY` is set        | `true`/`1` or `false`/`0`, for both browsers. Headed, the agents' browser has a virtual display of its own (`Xvfb`) that only it and pounce can reach |
| `WEB_AGENT_CHROME_SANDBOX`                                 | `true`                                                   | `false` for containers without unprivileged user namespaces                                                                                           |
| `WEB_AGENT_CHROME_POLICY_DIRS`                             | `/etc/opt/chrome/policies/*`, `/etc/chromium/policies/*` | Colon-separated folders searched for the policy behind `ERR_BLOCKED_BY_ADMINISTRATOR`                                                                 |
| `WEB_AGENT_PASSWORD_STORE`                                 | `gnome-libsecret`                                        | Chrome password store, so copied cookies and passwords decrypt                                                                                        |
| `WEB_AGENT_DEFAULT_LOCALE`                                 | Chrome's own                                             | Browser locale for every tab, such as `en-US`                                                                                                         |
| `WEB_AGENT_DEFAULT_TIMEZONE_ID`                            | the system's                                             | Time zone for every tab, such as `Europe/Berlin`                                                                                                      |
| `WEB_AGENT_DEFAULT_LAUNCH_ARGS`                            |                                                          | Extra Chrome flags, each starting with `--`                                                                                                           |
| `WEB_AGENT_SECRETS`                                        | `gopass`                                                 | `gopass` or `none`; the store `fill` reads `secret` from                                                                                              |
| `WEB_AGENT_AUTO_CONSENT`                                   | `accept`                                                 | Cookie banners on agent tabs: `accept`, `reject` or `off`                                                                                             |
| `WEB_AGENT_CONSOLE_HOOK`                                   | `local`                                                  | Where patchright captures the page's own console calls: `local` dev hosts, `all` sites, or `off`                                                      |
| `WEB_AGENT_ASK_ADAPTER`                                    |                                                          | Absolute path of an adapter module; overrides the `ask` setting, `off` included                                                                       |
| `ANTHROPIC_API_KEY`                                        |                                                          | The key for `ask` mode `api-key`                                                                                                                      |

## Service

On a machine with `systemd --user`, `pounce install` writes `pounce.service` with
`ExecStart=<pounce> --daemon`, enables it and starts it (it starts with `graphical-session.target` when one is
active, else with `default.target`). With `KillMode=mixed` a stop reaches pounce alone, which closes its browsers so that
Chrome keeps fresh sign-ins. It is left out when a `claude-code-pair-web-agent.service` from an older install
is set up for the same port and data dir. When that unit serves the same port with another data dir, install stops
before it writes anything; pick another `WEB_AGENT_DAEMON_PORT` or remove the old unit.

```sh
systemctl --user restart pounce.service      # after changing config.json or upgrading
journalctl --user -u pounce.service -n 100   # errors also go to stderr
```

Without systemd, `pounce daemon start` starts the daemon in the background; `pounce mcp` also starts it on demand.

The daemon serves MCP at `http://127.0.0.1:<port>/mcp` and accepts only requests whose `Host` and `Origin` point at
that loopback address. It serves the [screens socket](screens-socket.md) too when `XDG_RUNTIME_DIR` is set, which systemd
does for a user service.

`POST /open` with `{"url": "…"}` opens the page in your browser in front of you, starting it when it does not run, and
answers with the `url` it reached, and with `error` when the page did not load. Without a `url` it opens a new tab page. The
tab is yours: no tool lists or reaches it. `pounce open` and the desktop entry use it, one URL after the other.

## Sessions

Clients connect with MCP protocol version 2025-11-25: `initialize` answers with an `Mcp-Session-Id`, and every tab
belongs to the session that opened it.

| What happens                  | What becomes of the session, its tabs and its scripts                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the tool `close_session_tabs` | its tabs are closed, also one that asks before leaving, and its scripts on them are stopped, those that wait in line too; the session stays                             |
| `DELETE /mcp`                 | the same, and the session is over when the answer comes; a tab a call or a script of it opens later is closed when that work ends                                       |
| the connection breaks         | nothing; the client goes on with the same session id                                                                                                                    |
| 12 hours without a request    | the session is dropped and its tabs are closed; a daemon without the screens socket leaves them `orphaned`, free for any session, and closes them after 30 idle minutes |

Every request counts, a `ping` too. A script that runs on no tab of the session goes on after `DELETE` and is listed as
orphaned. Tabs of other sessions, tabs you opened and those that belong to nobody are never closed with a session.

`close_session_tabs` takes no arguments and answers one line per closed tab with title and address, or nothing when none
was open. A tab the user keeps, holds or marked secret stays open. It has `com.cemalturkcan.turp/ends-session: true` in its
`_meta`, by which a client that manages several jobs finds the tool that ends the work of a session.
`com.cemalturkcan.turp/screens` beside it is the path of the screens socket, when the daemon serves one.

## Logs

The daemon writes JSON Lines to `<data dir>/logs/daemon-YYYY-MM-DD.jsonl`, one file per local day, and deletes files
older than 14 days. Each line has `time`, `level`, `event`, and where it applies `requestId`, `session` and `tab`.
Secrets, typed text and query values are logged only as their length. A failed tool result ends with `[req <id>]`;
agents read the matching lines with the `logs` tool (`source: "server"`, `request_id`).

```sh
cd ~/.local/share/pounce/logs
jq -c 'select(.requestId == "3fa91c")' daemon-*.jsonl
jq -c 'select(.level == "error" or .level == "warn")' daemon-$(date +%F).jsonl | tail -20
```
