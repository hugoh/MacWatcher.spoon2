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
let running = false;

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
 * @param {string} command
 * @param {number} exitCode
 * @param {string} reason
 * @param {string} [detail]
 */
function warnIfFailed(command, exitCode, reason, detail) {
  if (exitCode !== 0 || reason !== "exit")
    warn(
      `${command} failed: ${reason} ${exitCode}${detail ? `\n${detail}` : ""}`,
    );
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
    (exitCode, reason, error) => {
      watchdog?.stop();
      if (supersedeKey && latest.get(supersedeKey) === task)
        latest.delete(supersedeKey);
      if (!replaced.has(task))
        warnIfFailed(command, exitCode, reason, error ?? output);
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
    task.terminateProcessGroup();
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
  try {
    if (typeof cmd === "function") cmd(...args);
    else runTask(cmd, args, supersedeKey);
  } catch (error) {
    warn(
      `Hook ${typeof cmd === "function" ? "function" : cmd} failed: ${error}`,
    );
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
 * Drops the delayed runs of one type of hook.
 * @param {HookType} type
 */
function cancelPending(type) {
  for (const [key, timer] of pending) {
    if (!key.startsWith(`${type}:`)) continue;
    timer.stop();
    pending.delete(key);
  }
}

/**
 * Runs the hooks of one type, unless they just ran with the same arguments.
 * @param {HookType} type
 * @param {string[]} [args]
 * @param {boolean} [now] run delayed hooks at once and ignore the cooldown
 * @returns {boolean} whether the hooks were run
 */
function fire(type, args = [], now = false) {
  const time = hs.timer.secondsSinceEpoch();
  const last = lastRuns.get(type);
  const key = JSON.stringify(args);
  if (!now && last?.args === key && time - last.time < MacWatcher.cooldown)
    return false;
  lastRuns.set(type, { args: key, time });
  // A delayed run must not follow the event that undoes its own.
  if (type === "resume") {
    lastRuns.delete("suspend");
    cancelPending("suspend");
  }
  if (type === "suspend") {
    cancelPending("resume");
    for (const other of /** @type {const} */ (["resume", "wifi", "theme"]))
      lastRuns.delete(other);
  }
  for (const hook of hooks[type]) schedule(type, hook, args, now);
  return true;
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

function checkTheme() {
  if (hooks.theme.length) fire("theme", [hs.hostinfo.interfaceStyle()]);
}

function onResume() {
  if (fire("resume")) info("Resume");
  checkWifi();
  checkTheme();
}

function onSuspend() {
  if (fire("suspend")) info("Suspend");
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
  watch(
    "interfaceStyle",
    () => hs.hostinfo.on("interfaceStyle", checkTheme),
    () => hs.hostinfo.off("interfaceStyle", checkTheme),
  );
}

/**
 * Runs a command in a login shell, for the user's PATH, and blocks until it ends:
 * nothing asynchronous survives the teardown on reload and quit.
 * @param {string[]} command
 * @param {number} seconds before the command is ended
 */
function runAndWait(command, seconds) {
  const [path, ...args] = command;
  const line = [expandHome(path), ...args].map(quote).join(" ");
  info(`Running ${command.join(" ")}`);
  const script = [
    // Nothing reads the pipes while Hammerspoon is blocked, so a full one would hang.
    "exec </dev/null >/dev/null 2>&1",
    `exec "\${SHELL:-/bin/sh}" -lc ${quote(line)}`,
  ].join("\n");
  // A blockUntilExit() timeout would leave the command running; the alarm survives
  // exec and ends it.
  const task = hs.task.create(
    "/usr/bin/perl",
    ["-e", "alarm shift; exec @ARGV", String(seconds), "/bin/sh", "-c", script],
    (exitCode, reason) => warnIfFailed(command.join(" "), exitCode, reason),
    null,
    null,
  );
  task.start();
  task.closeInput();
  task.blockUntilExit();
}

function runStopHooks() {
  const deadline = hs.timer.secondsSinceEpoch() + MacWatcher.stopTimeout;
  for (const { cmd, args } of hooks.stop) {
    if (typeof cmd === "function") {
      execute(cmd, [], null);
      continue;
    }
    const seconds = Math.ceil(deadline - hs.timer.secondsSinceEpoch());
    if (seconds > 0) runAndWait([cmd, ...args], seconds);
    else warn(`Skipping ${cmd}: stopTimeout is used up`);
  }
}

/**
 * @param {"stopTimeout" | "taskTimeout" | "cooldown"} setting
 * @param {(value: number) => boolean} isValid
 * @param {string} expected
 */
function requireNumber(setting, isValid, expected) {
  const value = MacWatcher[setting];
  if (!Number.isFinite(value) || !isValid(value))
    throw new Error(`${name}: ${setting} must be ${expected}, not ${value}`);
}

function unwatch() {
  running = false;
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  for (const timer of pending.values()) timer.stop();
  pending.clear();
  for (const task of latest.values()) {
    if (!task.isRunning) continue;
    replaced.add(task);
    task.terminate();
  }
  latest.clear();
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
  /** Seconds a command may run before it and the processes it started are terminated. */
  taskTimeout: 30,
  /** Seconds all `whenStop` commands together may take. Hammerspoon is blocked while they run. */
  stopTimeout: 5,

  /**
   * Runs a command after the system wakes or unlocks.
   * @param {Command} command
   * @param {number} [delay] seconds to wait first; a sleep or lock meanwhile cancels the run
   */
  whenResume: (command, delay) => register("resume", command, delay),

  /**
   * Runs a command when the system sleeps or locks, and on `stop()`.
   * @param {Command} command
   * @param {number} [delay] seconds to wait first; a wake or unlock meanwhile cancels the run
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
   * Runs a command or function on `stop()`, and when Hammerspoon reloads or quits.
   * They run one after another, in the order registered, and Hammerspoon waits for them.
   * @param {Command} command
   */
  whenStop: (command) => register("stop", command),

  /** Starts watching, and runs the resume, Wi-Fi and theme hooks. */
  start() {
    if (running) return MacWatcher;
    requireNumber("stopTimeout", (value) => value > 0, "a positive number");
    requireNumber("taskTimeout", (value) => value > 0, "a positive number");
    requireNumber("cooldown", (value) => value >= 0, "zero or more");
    running = true;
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
    unwatch();
    fire("suspend", [], true);
    runStopHooks();
    return MacWatcher;
  },

  /**
   * Called by Hammerspoon before a reload or quit: stops watching and runs the
   * whenStop hooks. Suspend hooks don't run, as their commands would be cut off.
   * @param {"reload" | "quit"} _reason
   */
  shutdown(_reason) {
    if (!running) return;
    unwatch();
    runStopHooks();
  },
};

module.exports = MacWatcher;
