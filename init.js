// @ts-check
const { name } = require("./spoon.json");
const { createLog } = require("./lib/vendor/hs2-kit.js");

const { info, warn } = createLog(name);

// Lock and screensaver events come from hs.distributednotifications, not
// hs.power: hs.power observes them with a block-based observer, which macOS
// holds back while the app is inactive (as Hammerspoon almost always is).
const POWER_EVENTS = /** @type {const} */ ({
  resume: ["screensDidWake", "sessionDidBecomeActive"],
  suspend: [
    "screensDidSleep",
    "systemWillSleep",
    "systemWillPowerOff",
    "sessionDidResignActive",
  ],
});
const NOTIFICATIONS = {
  resume: [
    "com.apple.screensaver.didstop",
    "com.apple.screensaver.willstop",
    "com.apple.screenIsUnlocked",
  ],
  suspend: ["com.apple.screensaver.didstart", "com.apple.screenIsLocked"],
};
const THEME_NOTIFICATION = "AppleInterfaceThemeChangedNotification";
// These pass the current state: a newer run supersedes an older one.
const LATEST_WINS = new Set(["wifi", "theme"]);
const MAX_OUTPUT = 2000;

/**
 * A function hook. Wi-Fi hooks get the SSID, theme hooks "light" or "dark".
 * @callback HookFunction
 * @param {string} [value]
 * @returns {void}
 */

/**
 * @callback Subscription
 * @returns {void}
 */

/** @typedef {string[] | HookFunction} Command an executable's path and its arguments, or a function */
/** @typedef {"resume" | "suspend" | "wifi" | "theme" | "stop"} HookType */
/** @typedef {{ id: number, cmd: string | HookFunction, args: string[], delay: number }} Hook */

/** @type {Record<HookType, Hook[]>} */
const hooks = { resume: [], suspend: [], wifi: [], theme: [], stop: [] };
/** @type {Map<HookType, { args: string, time: number }>} */
const lastRuns = new Map();
/**
 * delayed runs
 * @type {Map<string, HSTimer>}
 */
const pending = new Map();
/**
 * running latest-wins tasks
 * @type {Map<string, HSTask>}
 */
const latest = new Map();
/**
 * tasks terminated because a newer run replaced them
 * @type {WeakSet<HSTask>}
 */
const replaced = new WeakSet();
// Numbers the hooks, so that runs are told apart by hook and not by command.
let hookCount = 0;
/** @type {Subscription[]} */
let unsubscribers = [];
/**
 * the shell that runs the whenStop commands when terminated
 * @type {HSTask | null}
 */
let guard = null;
let running = false;
let themeReads = 0;

/** @param {string} path */
const expandHome = (path) =>
  path.startsWith("~/") ? hs.fs.homeDirectory() + path.slice(1) : path;

/** @param {string} text */
const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

/**
 * @param {HookType} type
 * @param {Command} command
 * @param {number} [delay]
 */
function register(type, command, delay = 0) {
  if (typeof command === "function") {
    hooks[type].push({ id: hookCount++, cmd: command, args: [], delay });
  } else if (command?.[0]) {
    const [cmd, ...args] = command;
    hooks[type].push({ id: hookCount++, cmd, args, delay });
  } else {
    throw new Error(`${name}: a ${type} hook needs a command`);
  }
  return MacWatcher;
}

/**
 * @param {string} path
 * @param {string[]} args
 * @param {string | null} supersedeKey
 */
function runTask(path, args, supersedeKey) {
  const command = [path, ...args].join(" ");
  info(`Running ${command}`);
  let output = "";
  /** @type {HSTimer | null} */
  let watchdog = null;
  const task = hs.task.create(
    expandHome(path),
    args,
    (exitCode, reason) => {
      watchdog?.stop();
      if (supersedeKey && latest.get(supersedeKey) === task)
        latest.delete(supersedeKey);
      if ((exitCode !== 0 || reason !== "exit") && !replaced.has(task))
        warn(`${command} failed: ${reason} ${exitCode}\n${output}`);
    },
    null,
    // Reading the output also keeps a chatty command from blocking on a full pipe.
    (_stream, data) => {
      output = (output + data).slice(-MAX_OUTPUT);
    },
  );
  watchdog = hs.timer.doAfter(MacWatcher.taskTimeout, () => {
    if (!task.isRunning) return;
    warn(`Terminating ${command} after ${MacWatcher.taskTimeout} s`);
    task.terminate();
  });
  if (supersedeKey) {
    const previous = latest.get(supersedeKey);
    if (previous?.isRunning) {
      replaced.add(previous);
      previous.terminate();
    }
    latest.set(supersedeKey, task);
  }
  task.start();
  task.closeInput();
}

/**
 * @param {string | HookFunction} cmd
 * @param {string[]} args
 * @param {string | null} supersedeKey
 */
function execute(cmd, args, supersedeKey) {
  if (typeof cmd !== "function") return runTask(cmd, args, supersedeKey);
  try {
    cmd(...args);
  } catch (error) {
    warn(`Hook function failed: ${error}`);
  }
}

/**
 * @param {HookType} type
 * @param {Hook} hook
 * @param {string[]} extraArgs
 * @param {boolean} immediate
 */
function schedule(type, { id, cmd, args, delay }, extraArgs, immediate) {
  const allArgs = [...args, ...extraArgs];
  const command = `${type}:${id}`;
  const latestWins = LATEST_WINS.has(type);
  const key = latestWins ? command : `${command}:${JSON.stringify(allArgs)}`;
  const supersedeKey = latestWins ? key : null;
  pending.get(key)?.stop();
  pending.delete(key);
  if (immediate || delay <= 0) return execute(cmd, allArgs, supersedeKey);
  pending.set(
    key,
    hs.timer.doAfter(delay, () => {
      pending.delete(key);
      execute(cmd, allArgs, supersedeKey);
    }),
  );
}

/**
 * Runs the hooks of one type, unless they just ran with the same arguments.
 * @param {HookType} type
 * @param {string[]} [args]
 * @param {boolean} [now] run delayed hooks at once and ignore the cooldown
 */
function fire(type, args = [], now = false) {
  const time = hs.timer.secondsSinceEpoch();
  const last = lastRuns.get(type);
  const key = JSON.stringify(args);
  if (!now && last?.args === key && time - last.time < MacWatcher.cooldown)
    return;
  lastRuns.set(type, { args: key, time });
  if (type === "resume") lastRuns.delete("suspend");
  if (type === "suspend") lastRuns.delete("resume");
  for (const hook of hooks[type]) schedule(type, hook, args, now);
}

function checkWifi() {
  if (!hooks.wifi.length) return;
  const ssid = hs.wifi.currentNetwork();
  if (!ssid)
    warn(
      "No SSID: disconnected, or Hammerspoon lacks Location Services permission",
    );
  fire("wifi", [ssid ?? ""]);
}

// HS2 has no API for the appearance; `defaults` exits 1 in light mode, where the
// key is absent.
function checkTheme() {
  if (!hooks.theme.length) return;
  const read = ++themeReads;
  let output = "";
  const task = hs.task.create(
    "/usr/bin/defaults",
    ["read", "-g", "AppleInterfaceStyle"],
    (exitCode, reason) => {
      if (read !== themeReads) return;
      if (reason !== "exit") {
        warn(`Cannot read the appearance: ${reason}`);
        return;
      }
      const dark = exitCode === 0 && output.trim() === "Dark";
      fire("theme", [dark ? "dark" : "light"]);
    },
    null,
    (stream, data) => {
      if (stream === "stdout") output += data;
    },
  );
  task.start();
  task.closeInput();
}

function onResume() {
  info("Resume");
  fire("resume");
  checkWifi();
  checkTheme();
}

function onSuspend() {
  info("Suspend");
  fire("suspend");
}

/**
 * @param {string} event
 * @param {Subscription} on
 * @param {Subscription} off
 */
function watch(event, on, off) {
  try {
    on();
    unsubscribers.push(off);
  } catch (error) {
    warn(`Cannot watch ${event}: ${error}`);
  }
}

/**
 * @param {string} event
 * @param {Subscription} listener
 */
function watchNotification(event, listener) {
  watch(
    event,
    () => hs.distributednotifications.on(event, listener),
    () => hs.distributednotifications.off(event, listener),
  );
}

function subscribe() {
  for (const [type, listener] of /** @type {const} */ ([
    ["resume", onResume],
    ["suspend", onSuspend],
  ])) {
    for (const event of POWER_EVENTS[type])
      watch(
        event,
        () => hs.power.on(event, listener),
        () => hs.power.off(event, listener),
      );
    for (const event of NOTIFICATIONS[type]) watchNotification(event, listener);
  }
  watch(
    "ssidChange",
    () => hs.wifi.on("ssidChange", checkWifi),
    () => hs.wifi.off("ssidChange", checkWifi),
  );
  watchNotification(THEME_NOTIFICATION, checkTheme);
}

// HS2 has no shutdown callback (requested in
// https://github.com/Hammerspoon/Hammerspoon2/issues/528, as HS1 had one), but
// reloading or quitting sends running tasks SIGTERM (and SIGKILL 5 s later).
// This shell waits for it to run the commands. Replace it with the callback if
// Hammerspoon 2 gains one.
// If Hammerspoon dies without that, as when it crashes or is killed, the shell
// would outlive it for good, so it also watches its parent and ends. It does not
// run the commands then: Hammerspoon may already be back, and they would undo
// what its start-up hooks just did.
// The task's pipes may be gone by then, hence the redirection.
function startGuard() {
  const commands = hooks.stop.flatMap(({ cmd, args }) => {
    if (typeof cmd === "function") return [];
    const line = [expandHome(cmd), ...args].map(quote).join(" ");
    // A login shell, for the user's PATH.
    return [`"\${SHELL:-/bin/sh}" -lc ${quote(line)}`];
  });
  if (!commands.length) return;
  const script = [
    "exec </dev/null >/dev/null 2>&1",
    // Read once: a shell's $PPID may follow the process to launchd.
    'parent="$PPID"',
    "cleanup() {",
    // Not '': the commands would inherit an ignored TERM.
    "trap : TERM",
    'kill "$!"',
    ...commands,
    "exit 0",
    "}",
    "trap cleanup TERM",
    `while kill -0 "$parent" 2>/dev/null; do sleep ${MacWatcher.guardPoll} & wait "$!"; done`,
    "exit 0",
  ].join("\n");
  const task = hs.task.create(
    "/bin/sh",
    ["-c", script],
    (exitCode, reason) => {
      if (guard !== task) return;
      guard = null;
      warn(`The whenStop shell ended early: ${reason} ${exitCode}`);
    },
    null,
    null,
  );
  guard = task;
  task.start();
}

/**
 * Runs commands or functions on sleep, wake, Wi-Fi and appearance changes.
 *
 * A command is an array: the executable's full path (a leading `~/` is expanded),
 * then its arguments.
 * @namespace MacWatcher
 */
const MacWatcher = {
  /** Seconds before the same event runs its hooks again. A resume or suspend always runs if the other one happened since. */
  cooldown: 30,
  /** Seconds a command may run before it is terminated. */
  taskTimeout: 30,
  /** Seconds between the `whenStop` shell's checks that Hammerspoon still runs, read by `start()`. */
  guardPoll: 30,

  /**
   * Runs a command after the system wakes or unlocks.
   * @param {Command} command
   * @param {number} [delay] seconds to wait first
   */
  whenResume: (command, delay) => register("resume", command, delay),

  /**
   * Runs a command when the system sleeps or locks, and on `stop()`.
   * @param {Command} command
   * @param {number} [delay] seconds to wait first
   */
  whenSuspend: (command, delay) => register("suspend", command, delay),

  /**
   * Runs a command when the Wi-Fi network changes, on `start()` and on resume.
   * The SSID, or "" without one, is added as the last argument. Hammerspoon needs
   * Location Services permission to read it.
   * @param {Command} command
   * @param {number} [delay] seconds to wait first
   */
  onWifiChange: (command, delay) => register("wifi", command, delay),

  /**
   * Runs a command when the appearance changes, on `start()` and on resume.
   * "light" or "dark" is added as the last argument.
   * @param {Command} command
   * @param {number} [delay] seconds to wait first
   */
  onThemeChange: (command, delay) => register("theme", command, delay),

  /**
   * Runs a command on `stop()`, and when Hammerspoon reloads or quits. Register it
   * before `start()`. On reload and quit only commands run, not functions, and they
   * have 5 seconds in total.
   * @param {Command} command
   */
  whenStop(command) {
    if (running && typeof command !== "function")
      warn("whenStop() command ignored until the next start()");
    return register("stop", command);
  },

  /** Starts watching, and runs the resume, Wi-Fi and theme hooks. */
  start() {
    if (running) return MacWatcher;
    // It is written into the guard's shell script, so it must be a plain number.
    const poll = MacWatcher.guardPoll;
    if (typeof poll !== "number" || !Number.isFinite(poll) || poll <= 0) {
      throw new Error(
        `${name}: guardPoll must be a positive number, not ${poll}`,
      );
    }
    running = true;
    startGuard();
    subscribe();
    if (hooks.wifi.length && !hs.permissions.checkLocation())
      hs.permissions.requestLocation();
    fire("resume");
    checkWifi();
    checkTheme();
    return MacWatcher;
  },

  /** Stops watching, runs the suspend hooks without their delay, then the whenStop hooks. */
  stop() {
    if (!running) return MacWatcher;
    running = false;
    for (const unsubscribe of unsubscribers) unsubscribe();
    unsubscribers = [];
    themeReads++;
    for (const timer of pending.values()) timer.stop();
    pending.clear();
    fire("suspend", [], true);
    for (const { cmd } of hooks.stop) {
      if (typeof cmd === "function") execute(cmd, [], null);
    }
    // The shell runs the commands when terminated, so they run only once.
    // shortcut: a stop() within milliseconds of start() can beat the shell's
    // trap and skip them; have the shell signal readiness if that ever matters.
    const shell = guard;
    guard = null;
    shell?.terminate();
    return MacWatcher;
  },
};

module.exports = MacWatcher;
