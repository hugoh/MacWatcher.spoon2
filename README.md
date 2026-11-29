# MacWatcher

A [Hammerspoon 2](https://github.com/Hammerspoon/Hammerspoon2) Spoon that runs commands or functions on
sleep, wake, Wi-Fi and appearance changes. The Hammerspoon 1 version is
[MacWatcher.spoon](https://github.com/hugoh/MacWatcher.spoon).

## Requirements

Hammerspoon 2. Wi-Fi hooks need Location Services permission to read the network name; `start()` asks
for it.

## Install

Download `MacWatcher.spoon2.zip` from the
[latest release](https://github.com/hugoh/MacWatcher.spoon2/releases/latest), unzip it, and double-click
`MacWatcher.spoon2`.

## Configure

```js
const macWatcher = hs.spoons.load("MacWatcher");
macWatcher.cooldown = 30; // seconds before the same event runs its hooks again
macWatcher.taskTimeout = 30; // seconds before a command is terminated

macWatcher
  .whenResume(["~/bin/on-wake"], 5) // 5 s after wake or unlock
  .whenSuspend(["~/bin/on-sleep"]) // on sleep or lock
  .onWifiChange(["~/bin/on-wifi"], 10) // the SSID is added as the last argument
  .onThemeChange((appearance) => console.log(appearance)) // "light" or "dark"
  .whenStop(["~/bin/teardown"]) // on stop(), reload and quit
  .start();
```

A hook is either a function or a command: an array with the executable's full path (a leading `~/` is
expanded), then its arguments. Register `whenStop` commands before `start()`.

### Reload and quit

Hammerspoon 2 has no shutdown callback, so there is nothing to add to your configuration for `whenStop`:

- `whenStop` commands run on `stop()`, reload and quit. They run in your login shell, one after another,
  and have 5 seconds in total on reload and quit. Their output is discarded.
- If Hammerspoon crashes or is killed, the shell notices within `guardPoll` seconds (30 by default) and runs
  the commands then.
- This is a workaround: Hammerspoon 2 has no shutdown callback, unlike Hammerspoon 1's `hs.shutdownCallback`
  ([Hammerspoon2#528](https://github.com/Hammerspoon/Hammerspoon2/issues/528)). A small shell waits for the TERM
  that Hammerspoon sends running tasks on reload and quit, and runs the commands then.
- `whenStop` functions run only on `stop()`.
- `whenSuspend` hooks run on `stop()` but not on reload or quit; register such a command with `whenStop`
  too.

## Develop

`mise run test` type-checks and tests against [hs2-mock](https://github.com/hugoh/hs2-mock). To run the
working copy: `hs.spoons.load("MacWatcher", { path: "~/Code/hugoh/MacWatcher.spoon2" })`.
