const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createHs, loadSpoon } = require("hs2-mock");

const DEFAULTS = "/usr/bin/defaults";
const GUARD = "/bin/sh";

function setup(t) {
  const { hs, ctl } = createHs();
  const logs = [];
  for (const level of ["info", "warn", "debug"])
    t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  // After mocking: the spoon binds console methods when it loads.
  const spoon = loadSpoon(path.join(__dirname, ".."), hs);
  t.after(() => spoon.stop());
  const commands = () =>
    ctl.tasks.filter((r) => ![DEFAULTS, GUARD].includes(r.launchPath));
  return {
    hs,
    ctl,
    spoon,
    logs,
    commands,
    ran: () => commands().map((r) => [r.launchPath, ...r.args]),
    reads: () => ctl.tasks.filter((r) => r.launchPath === DEFAULTS),
    guards: () => ctl.tasks.filter((r) => r.launchPath === GUARD),
  };
}

/** Finishes the latest appearance read; `defaults` exits 1 in light mode. */
function appearance(env, dark) {
  const read = env.reads().at(-1);
  if (dark) read.finish({ stdout: "Dark\n" });
  else read.finish({ exitCode: 1 });
}

const RESUME = [
  (ctl) => ctl.power("screensDidWake"),
  (ctl) => ctl.power("sessionDidBecomeActive"),
  (ctl) => ctl.notify("com.apple.screensaver.didstop"),
  (ctl) => ctl.notify("com.apple.screensaver.willstop"),
  (ctl) => ctl.notify("com.apple.screenIsUnlocked"),
];
const SUSPEND = [
  (ctl) => ctl.power("screensDidSleep"),
  (ctl) => ctl.power("systemWillSleep"),
  (ctl) => ctl.power("systemWillPowerOff"),
  (ctl) => ctl.power("sessionDidResignActive"),
  (ctl) => ctl.notify("com.apple.screensaver.didstart"),
  (ctl) => ctl.notify("com.apple.screenIsLocked"),
];
const wake = (ctl) => ctl.power("screensDidWake");
const sleep = (ctl) => ctl.power("screensDidSleep");
const ssid = (ctl, name) => {
  ctl.ssid = name;
  ctl.wifi("ssidChange");
};
const theme = (ctl) => ctl.notify("AppleInterfaceThemeChangedNotification");

test("registration methods and start()/stop() return the spoon", (t) => {
  const { spoon } = setup(t);
  for (const method of [
    "whenResume",
    "whenSuspend",
    "onWifiChange",
    "onThemeChange",
    "whenStop",
  ])
    assert.equal(spoon[method](["/bin/x"]), spoon);
  assert.equal(spoon.start(), spoon);
  assert.equal(spoon.start(), spoon);
  assert.equal(spoon.stop(), spoon);
  assert.equal(spoon.stop(), spoon);
});

test("a hook without a command is rejected", (t) => {
  const { spoon } = setup(t);
  assert.throws(() => spoon.whenResume([]), /command/);
  assert.throws(() => spoon.whenResume(), /command/);
});

test("start() runs resume then Wi-Fi hooks, with stdin closed", (t) => {
  const env = setup(t);
  env.ctl.ssid = "HomeNet";
  env.spoon
    .onWifiChange(["/bin/w", "a", "b"])
    .whenResume(["/bin/r", "hi"])
    .start();
  assert.deepEqual(env.ran(), [
    ["/bin/r", "hi"],
    ["/bin/w", "a", "b", "HomeNet"],
  ]);
  for (const record of env.commands()) {
    assert.equal(record.task.isRunning, true);
    assert.equal(record.inputClosed, true);
  }
});

test("start() twice runs the hooks once", (t) => {
  const env = setup(t);
  env.spoon.cooldown = 0;
  env.spoon.whenResume(["/bin/r"]).whenStop(["/bin/s"]).start().start();
  assert.equal(env.commands().length, 1);
  assert.equal(env.guards().length, 1);
  assert.equal(env.guards()[0].terminated, false);
});

test("static arguments are not modified by the extra one", (t) => {
  const env = setup(t);
  const command = ["/bin/w", "a"];
  env.spoon.onWifiChange(command).start();
  ssid(env.ctl, "one");
  ssid(env.ctl, "two");
  assert.deepEqual(env.ran().at(-1), ["/bin/w", "a", "two"]);
  assert.deepEqual(command, ["/bin/w", "a"]);
});

test("a leading ~ in a command is expanded", (t) => {
  const env = setup(t);
  env.spoon.whenResume(["~/bin/r", "~/kept"]).start();
  assert.deepEqual(env.ran(), [["/Users/mock/bin/r", "~/kept"]]);
});

test("every resume and suspend event runs its hooks", (t) => {
  for (const [events, hook] of [
    [RESUME, "whenResume"],
    [SUSPEND, "whenSuspend"],
  ]) {
    for (const event of events) {
      const env = setup(t);
      const calls = [];
      env.spoon[hook]((...args) => calls.push(args));
      env.spoon.cooldown = 0;
      env.spoon.start();
      calls.length = 0;
      event(env.ctl);
      assert.deepEqual(calls, [[]], `${hook}: ${event}`);
      env.spoon.stop();
    }
  }
});

test("systemDidWake runs nothing", (t) => {
  const env = setup(t);
  const calls = [];
  env.spoon.cooldown = 0;
  env.spoon
    .whenResume(() => calls.push("r"))
    .whenSuspend(() => calls.push("s"))
    .start();
  env.ctl.power("systemDidWake");
  assert.deepEqual(calls, ["r"]);
});

test("resume events also re-check Wi-Fi and appearance", (t) => {
  const env = setup(t);
  const calls = [];
  env.spoon.cooldown = 0;
  env.spoon
    .onWifiChange((value) => calls.push(value))
    .onThemeChange((value) => calls.push(value))
    .start();
  appearance(env, true);
  calls.length = 0;
  env.ctl.ssid = "Office";
  wake(env.ctl);
  appearance(env, true);
  assert.deepEqual(calls, ["Office", "dark"]);
});

test("a theme change passes the appearance", (t) => {
  const env = setup(t);
  const calls = [];
  env.spoon.onThemeChange((value) => calls.push(value)).start();
  assert.deepEqual(env.reads()[0].args, ["read", "-g", "AppleInterfaceStyle"]);
  appearance(env, true);
  theme(env.ctl);
  appearance(env, false);
  assert.deepEqual(calls, ["dark", "light"]);
});

test("a late or post-stop appearance read is ignored", (t) => {
  const env = setup(t);
  const calls = [];
  env.spoon.onThemeChange((value) => calls.push(value)).start();
  theme(env.ctl);
  const [older, newer] = env.reads();
  newer.finish({ exitCode: 1 });
  older.finish({ stdout: "Dark\n" });
  theme(env.ctl);
  env.spoon.stop();
  appearance(env, true);
  assert.deepEqual(calls, ["light"]);
});

test("an appearance read that cannot run runs no hook", (t) => {
  const env = setup(t);
  const calls = [];
  env.spoon.onThemeChange((value) => calls.push(value)).start();
  env.reads()[0].finish({ exitCode: -1, reason: "launchFailed" });
  assert.deepEqual(calls, []);
  assert.ok(env.logs.some((line) => line.includes("appearance")));
});

test("without Wi-Fi or theme hooks nothing is read or requested", (t) => {
  const env = setup(t);
  env.ctl.location = false;
  env.spoon.start();
  assert.equal(env.reads().length, 0);
  assert.equal(env.ctl.locationRequests, 0);
  assert.deepEqual(
    env.logs.filter((line) => line.includes("SSID")),
    [],
  );
});

test("Wi-Fi hooks request Location permission and warn without an SSID", (t) => {
  const env = setup(t);
  const calls = [];
  env.ctl.location = false;
  env.spoon.onWifiChange((value) => calls.push(value)).start();
  assert.equal(env.ctl.locationRequests, 1);
  assert.deepEqual(calls, [""]);
  assert.ok(env.logs.some((line) => line.includes("Location Services")));
});

test("a failing function hook does not stop the others", (t) => {
  const env = setup(t);
  let ran = false;
  env.spoon
    .onWifiChange(() => {
      throw new Error("boom");
    })
    .onWifiChange(() => {
      ran = true;
    })
    .start();
  assert.equal(ran, true);
  assert.ok(env.logs.some((line) => line.includes("boom")));
});

test("a watcher that cannot start leaves the others working", (t) => {
  const env = setup(t);
  env.hs.wifi.on = () => {
    throw new Error("no Wi-Fi hardware");
  };
  env.spoon.cooldown = 0;
  env.spoon.whenResume(["/bin/r"]).start();
  wake(env.ctl);
  assert.equal(env.commands().length, 2);
  assert.ok(env.logs.some((line) => line.includes("no Wi-Fi hardware")));
});

test("the cooldown skips a repeat within it, but not at its boundary", async (t) => {
  const env = setup(t);
  env.spoon.cooldown = 5;
  env.spoon.whenResume(["/bin/r"]).start();
  await env.ctl.advance(2);
  wake(env.ctl);
  assert.equal(env.commands().length, 1);
  await env.ctl.advance(3);
  wake(env.ctl);
  assert.equal(env.commands().length, 2);
});

test("the default cooldown absorbs the spread of one wake's events", async (t) => {
  const env = setup(t);
  env.spoon.whenResume(["/bin/r"]).start();
  await env.ctl.advance(10);
  wake(env.ctl);
  assert.equal(env.commands().length, 1);
});

test("resume runs again once a suspend happened in between", async (t) => {
  const env = setup(t);
  env.spoon.whenResume(["/bin/start"]).whenSuspend(["/bin/stop"]).start();
  await env.ctl.advance(2);
  sleep(env.ctl);
  await env.ctl.advance(2);
  wake(env.ctl);
  assert.deepEqual(env.ran(), [["/bin/start"], ["/bin/stop"], ["/bin/start"]]);
});

test("the cooldown is per event type and lets new values through", (t) => {
  const env = setup(t);
  env.ctl.ssid = "Home";
  env.spoon.whenResume(["/bin/r"]).onWifiChange(["/bin/w"]).start();
  wake(env.ctl);
  ssid(env.ctl, "Home");
  assert.equal(env.commands().length, 2);
  ssid(env.ctl, "Office");
  assert.deepEqual(env.ran().at(-1), ["/bin/w", "Office"]);
});

test("a delayed hook runs after its delay, rescheduled by a repeat", async (t) => {
  const env = setup(t);
  env.spoon.cooldown = 0;
  env.spoon.whenResume(["/bin/r"], 5).start();
  await env.ctl.advance(3);
  wake(env.ctl);
  await env.ctl.advance(4);
  assert.equal(env.commands().length, 0);
  await env.ctl.advance(1);
  assert.equal(env.commands().length, 1);
});

test("pending runs of one command with different arguments both happen", async (t) => {
  const env = setup(t);
  env.spoon.whenResume(["/bin/r", "a"], 5).whenResume(["/bin/r", "b"], 5);
  env.spoon.start();
  await env.ctl.advance(5);
  assert.deepEqual(env.ran(), [
    ["/bin/r", "a"],
    ["/bin/r", "b"],
  ]);
});

test("only the latest pending Wi-Fi or theme run happens", async (t) => {
  const env = setup(t);
  env.spoon.onWifiChange(["/bin/w"], 5).onThemeChange(["/bin/t"], 5).start();
  appearance(env, true);
  ssid(env.ctl, "Office");
  theme(env.ctl);
  appearance(env, false);
  await env.ctl.advance(5);
  assert.deepEqual(env.ran(), [
    ["/bin/w", "Office"],
    ["/bin/t", "light"],
  ]);
});

test("Wi-Fi hooks that share an executable all run, delayed", async (t) => {
  const env = setup(t);
  env.ctl.ssid = "Home";
  env.spoon
    .onWifiChange(["/bin/n", "a"], 5)
    .onWifiChange(["/bin/n", "b"], 5)
    .start();
  await env.ctl.advance(5);
  assert.deepEqual(env.ran(), [
    ["/bin/n", "a", "Home"],
    ["/bin/n", "b", "Home"],
  ]);
});

test("Wi-Fi hooks that share an executable do not terminate each other", (t) => {
  const env = setup(t);
  env.ctl.ssid = "Home";
  env.spoon.onWifiChange(["/bin/n", "a"]).onWifiChange(["/bin/n", "b"]).start();
  assert.deepEqual(
    env.commands().map((r) => r.terminated),
    [false, false],
  );
});

test("theme hooks that share an executable all run", async (t) => {
  const env = setup(t);
  env.spoon
    .onThemeChange(["/bin/n", "a"], 5)
    .onThemeChange(["/bin/n", "b"])
    .start();
  appearance(env, true);
  await env.ctl.advance(5);
  assert.deepEqual(env.ran().sort(), [
    ["/bin/n", "a", "dark"],
    ["/bin/n", "b", "dark"],
  ]);
});

test("a repeat supersedes only its own hook, not one sharing its executable", (t) => {
  const env = setup(t);
  env.ctl.ssid = "Home";
  env.spoon.onWifiChange(["/bin/n", "a"]).onWifiChange(["/bin/n", "b"]).start();
  ssid(env.ctl, "Office");
  const [a1, b1, a2, b2] = env.commands();
  assert.deepEqual(
    [a1, b1, a2, b2].map((r) => r.terminated),
    [true, true, false, false],
  );
});

test("a newer Wi-Fi run terminates the one still running", (t) => {
  const env = setup(t);
  env.ctl.ssid = "Home";
  env.spoon.onWifiChange(["/bin/w"]).start();
  ssid(env.ctl, "Office");
  const [first, second] = env.commands();
  assert.deepEqual([first.terminated, second.terminated], [true, false]);
  // The older run exiting must not make the newer one untracked.
  first.finish({ exitCode: 15, reason: "uncaughtSignal" });
  ssid(env.ctl, "Cafe");
  assert.equal(second.terminated, true);
});

test("a run ended because a newer one replaced it is not reported as a failure", (t) => {
  const env = setup(t);
  env.ctl.ssid = "Home";
  env.spoon.onWifiChange(["/bin/w"]).start();
  ssid(env.ctl, "Office");
  const [first] = env.commands();
  first.finish({ exitCode: 15, reason: "uncaughtSignal" });
  assert.deepEqual(
    env.logs.filter((line) => /failed/.test(line)),
    [],
  );
});

test("a run that fails by itself is still reported", (t) => {
  const env = setup(t);
  env.ctl.ssid = "Home";
  env.spoon.onWifiChange(["/bin/w"]).start();
  env.commands()[0].finish({ exitCode: 2 });
  assert.equal(env.logs.filter((line) => /failed/.test(line)).length, 1);
});

test("overlapping runs of other hooks are left to finish", (t) => {
  const env = setup(t);
  env.spoon.cooldown = 0;
  env.spoon.whenResume(["/bin/sync"]).start();
  wake(env.ctl);
  assert.deepEqual(
    env.commands().map((r) => r.terminated),
    [false, false],
  );
});

test("a command running past taskTimeout is terminated", async (t) => {
  const env = setup(t);
  env.spoon.taskTimeout = 10;
  env.spoon.whenResume(["/bin/slow"]).whenSuspend(["/bin/quick"]).start();
  sleep(env.ctl);
  const [slow, quick] = env.commands();
  quick.finish();
  await env.ctl.advance(10);
  assert.deepEqual([slow.terminated, quick.terminated], [true, false]);
});

test("a failed command is logged with its output", (t) => {
  const env = setup(t);
  env.spoon.whenResume(["/bin/fail"]).start();
  env.commands()[0].finish({ exitCode: 1, stdout: "it broke\n" });
  assert.ok(
    env.logs.some((l) => l.includes("/bin/fail") && l.includes("it broke")),
  );
});

test("stop() removes the watchers and cancels pending runs", async (t) => {
  const env = setup(t);
  env.spoon.cooldown = 0;
  env.spoon
    .whenResume(["/bin/r"], 5)
    .onWifiChange(["/bin/w"])
    .onThemeChange(["/bin/t"])
    .start()
    .stop();
  const before = env.ctl.tasks.length;
  wake(env.ctl);
  sleep(env.ctl);
  ssid(env.ctl, "Office");
  theme(env.ctl);
  await env.ctl.advance(10);
  assert.equal(env.ctl.tasks.length, before);
});

test("stop() runs suspend hooks at once, even delayed or in cooldown", (t) => {
  const env = setup(t);
  env.spoon.whenSuspend(["/bin/halt"], 10);
  env.spoon.whenSuspend(["/bin/now"]).start();
  sleep(env.ctl);
  env.spoon.stop();
  assert.deepEqual(env.ran(), [["/bin/now"], ["/bin/halt"], ["/bin/now"]]);
});

test("stop() runs a function whenStop hook once", (t) => {
  const env = setup(t);
  let count = 0;
  env.spoon
    .whenStop(() => {
      throw new Error("first");
    })
    .whenStop(() => count++)
    .start()
    .stop()
    .stop();
  assert.equal(count, 1);
  assert.equal(env.guards().length, 0);
});

test("stop() terminates the whenStop shell once instead of running commands", (t) => {
  const env = setup(t);
  env.spoon.whenStop(["/bin/work-focus", "stop"]).start();
  const [guard] = env.guards();
  assert.equal(guard.task.isRunning, true);
  assert.equal(guard.terminated, false);
  env.spoon.stop().stop();
  assert.equal(guard.terminated, true);
  assert.deepEqual(env.ran(), []);
  assert.equal(env.guards().length, 1);
});

test("a whenStop shell that dies early is reported", (t) => {
  const env = setup(t);
  env.spoon.whenStop(["/bin/s"]).start();
  env.guards()[0].finish({ exitCode: 9, reason: "uncaughtSignal" });
  assert.ok(env.logs.some((line) => line.includes("whenStop")));
});

test("the whenStop shell checks on Hammerspoon every 30 s by default", (t) => {
  const env = setup(t);
  assert.equal(env.spoon.guardPoll, 30);
  env.spoon.whenStop(["/bin/s"]).start();
  const [guard] = env.guards();
  assert.match(guard.args[1], /sleep 30 &/);
});

for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5; touch x"]) {
  test(`guardPoll ${JSON.stringify(String(bad))} is rejected before anything starts`, (t) => {
    const env = setup(t);
    env.spoon.guardPoll = bad;
    env.spoon.whenStop(["/bin/s"]);
    assert.throws(() => env.spoon.start(), /guardPoll/);
    assert.equal(env.guards().length, 0);
    env.spoon.guardPoll = 30;
    env.spoon.start();
    assert.equal(env.guards().length, 1);
  });
}

test("a command registered with whenStop after start() is reported", (t) => {
  const env = setup(t);
  env.spoon.start().whenStop(["/bin/s"]);
  assert.ok(env.logs.some((line) => line.includes("start()")));
});
