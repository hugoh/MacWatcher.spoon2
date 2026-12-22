# MacWatcher

A [Hammerspoon 2](https://github.com/Hammerspoon/Hammerspoon2) Spoon that runs commands or functions on
sleep, wake, Wi-Fi and appearance changes. The Hammerspoon 1 version is
[MacWatcher.spoon](https://github.com/hugoh/MacWatcher.spoon).

## Requirements

Hammerspoon 2 1.0.0-beta.8 or later. Wi-Fi hooks need Location Services permission to read the network name; `start()` asks
for it.

## Install

Add this to your Hammerspoon 2 config:

```js
hs.spoons.use("MacWatcher", {
  source:
    "https://github.com/hugoh/MacWatcher.spoon2/releases/latest/download/MacWatcher.spoon2.zip",
  start: true,
});
```

The first time it runs, it downloads and installs the Spoon in the background, with a notification when it is ready.
After that it loads the installed copy.

- **Update**: run `hs.spoons.update("MacWatcher")` in the console, then reload your config.
- **Pin a version**: use a [release](https://github.com/hugoh/MacWatcher.spoon2/releases)'s own zip URL as `source`, and
  its SHA-256, shown on the release page, as `sha256`.
- **Install by hand**: download `MacWatcher.spoon2.zip` from the
  [latest release](https://github.com/hugoh/MacWatcher.spoon2/releases/latest), unzip it, and double-click
  `MacWatcher.spoon2`. `source` is then not needed, but `hs.spoons.update()` can't update it.

Use the release zip, not `source: "hugoh/MacWatcher.spoon2"`: the repository is not a ready-to-run Spoon.

## Configure

The examples below leave out `source`: add their options to the `hs.spoons.use()` call above rather than calling it twice.

```js
hs.spoons.use("MacWatcher", {
  config: {
    cooldown: 30, // seconds before the same event runs its hooks again
    taskTimeout: 30, // seconds before a command, and what it started, is terminated
    stopTimeout: 5, // seconds for all whenStop commands together
  },
  fn: (macWatcher) =>
    macWatcher
      .whenResume(["~/bin/on-wake"], 5) // 5 s after wake or unlock
      .whenSuspend(["~/bin/on-sleep"]) // on sleep or lock
      .onWifiChange(["~/bin/on-wifi"], 10) // the SSID is added as the last argument
      .onThemeChange((appearance) => console.log(appearance)) // "light" or "dark"
      .whenStop(["~/bin/teardown"]), // on stop(), reload and quit
  start: true,
});
```

A hook is either a function or a command: an array with the executable's full path (a leading `~/` is
expanded), then its arguments.

A delayed `whenSuspend` hook is cancelled if the Mac wakes or unlocks before it runs, and a delayed `whenResume` hook if
it sleeps or locks.

### Reload and quit

Hammerspoon calls the Spoon before a reload or quit, so there is nothing to add to your
configuration for `whenStop`:

- `whenStop` hooks run on `stop()`, reload and quit, one after another, in the order registered.
- Hammerspoon waits for them. Commands run in your login shell, their output is discarded, and together they
  have `stopTimeout` seconds (5 by default).
- A command still running at the timeout is ended, but not the processes it started.
- They don't run if Hammerspoon crashes or is killed.
- `whenSuspend` hooks run on `stop()` but not on reload or quit; register such a hook with `whenStop` too.

## Develop

`mise run test` type-checks and tests against [hs2-mock](https://github.com/hugoh/hs2-mock). To run the
working copy: `hs.spoons.load("MacWatcher", { path: "~/Code/hugoh/MacWatcher.spoon2" })`.
