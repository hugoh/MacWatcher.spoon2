const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createHs, loadSpoon } = require("hs2-mock");

const STOPPER = "/usr/bin/perl";

function setup(t) {
  const { hs, ctl } = createHs();
  const logs = [];
  for (const level of ["info", "warn", "debug"])
    t.mock.method(console, level, (...args) => logs.push(args.join(" ")));
  // After mocking: the spoon binds console methods when it loads.
  const spoon = loadSpoon(path.join(__dirname, ".."), hs);
  t.after(() => spoon.stop());
  const commands = () => ctl.tasks.filter((r) => r.launchPath !== STOPPER);
  return {
    hs,
    ctl,
    spoon,
    logs,
    commands,
    ran: () => commands().map((r) => [r.launchPath, ...r.args]),
    stoppers: () => ctl.tasks.filter((r) => r.launchPath === STOPPER),
  };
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
const theme = (ctl, style) => ctl.setInterfaceStyle(style);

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
  assert.equal(env.stoppers().length, 0);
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
  calls.length = 0;
  env.ctl.ssid = "Office";
  wake(env.ctl);
  assert.deepEqual(calls, ["Office", "light"]);
});

test("a theme change passes the appearance, until stop()", (t) => {
  const env = setup(t);
  const calls = [];
  env.spoon.onThemeChange((value) => calls.push(value)).start();
  theme(env.ctl, "dark");
  theme(env.ctl, "light");
  env.spoon.stop();
  theme(env.ctl, "dark");
  assert.deepEqual(calls, ["light", "dark", "light"]);
});

test("without Wi-Fi or theme hooks nothing is read or requested", (t) => {
  const env = setup(t);
  env.ctl.location = false;
  env.spoon.start();
  assert.equal(env.ctl.tasks.length, 0);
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
  theme(env.ctl, "dark");
  ssid(env.ctl, "Office");
  theme(env.ctl, "light");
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
  theme(env.ctl, "dark");
  await env.ctl.advance(5);
  assert.deepEqual(env.ran().sort(), [
    ["/bin/n", "a", "dark"],
    ["/bin/n", "b", "dark"],
    ["/bin/n", "b", "light"],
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

test("a command running past taskTimeout is terminated, with what it started", async (t) => {
  const env = setup(t);
  env.spoon.taskTimeout = 10;
  env.spoon.whenResume(["/bin/slow"]).whenSuspend(["/bin/quick"]).start();
  sleep(env.ctl);
  const [slow, quick] = env.commands();
  quick.finish();
  await env.ctl.advance(10);
  assert.deepEqual([slow.terminated, quick.terminated], [true, false]);
  assert.equal(slow.groupTerminated, true);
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
  theme(env.ctl, "dark");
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

/** The command line a whenStop task hands to the login shell. */
const stopLine = (task) => task.args.at(-1).split("\n").at(-1);

for (const [how, end] of [
  ["stop()", (spoon) => spoon.stop()],
  ["shutdown() on reload", (spoon) => spoon.shutdown("reload")],
  ["shutdown() on quit", (spoon) => spoon.shutdown("quit")],
]) {
  test(`${how} runs whenStop hooks once, in order, waiting for each command`, (t) => {
    const env = setup(t);
    const order = [];
    env.ctl.respondToTasks((task) => {
      order.push(stopLine(task));
      return undefined;
    });
    env.spoon
      .whenStop(() => {
        throw new Error("boom");
      })
      .whenStop(["/bin/a", "it's"])
      .whenStop(() => order.push("function"))
      .whenStop(["~/b"])
      .start();
    assert.deepEqual(order, []);
    end(env.spoon);
    end(env.spoon);
    assert.equal(order.length, 3);
    assert.ok(order[0].includes("/bin/a"));
    assert.equal(order[1], "function");
    assert.ok(order[2].includes("/Users/mock/b"));
    assert.deepEqual(
      env.stoppers().map((r) => [r.blocked, r.inputClosed]),
      [
        [true, true],
        [true, true],
      ],
    );
    assert.ok(env.logs.some((line) => line.includes("boom")));
  });
}

test("shutdown() stops watching, and leaves suspend hooks alone", (t) => {
  const env = setup(t);
  const calls = [];
  env.spoon.cooldown = 0;
  env.spoon
    .whenResume(() => calls.push("resume"))
    .whenSuspend(() => calls.push("suspend"))
    .start();
  env.spoon.shutdown("reload");
  wake(env.ctl);
  sleep(env.ctl);
  assert.deepEqual(calls, ["resume"]);
});

test("shutdown() without start() runs nothing", (t) => {
  const env = setup(t);
  env.spoon.whenStop(["/bin/s"]).shutdown("quit");
  assert.equal(env.ctl.tasks.length, 0);
});

test("a command registered with whenStop after start() runs too", (t) => {
  const env = setup(t);
  env.spoon.start().whenStop(["/bin/late"]).stop();
  assert.ok(stopLine(env.stoppers()[0]).includes("/bin/late"));
});

test("whenStop commands share stopTimeout, and the rest are skipped after it", (t) => {
  const env = setup(t);
  assert.equal(env.spoon.stopTimeout, 5);
  let now = 100;
  env.hs.timer.secondsSinceEpoch = () => now;
  env.ctl.respondToTasks(() => {
    now += 3.5;
    return undefined;
  });
  env.spoon
    .whenStop(["/bin/a"])
    .whenStop(["/bin/b"])
    .whenStop(["/bin/c"])
    .start()
    .stop();
  assert.deepEqual(
    env.stoppers().map((r) => r.args[2]),
    ["5", "2"],
  );
  assert.ok(
    env.logs.some((l) => l.includes("Skipping") && l.includes("/bin/c")),
  );
});

test("a failed whenStop command is reported", (t) => {
  const env = setup(t);
  env.spoon.whenStop(["/bin/s"]).start().stop();
  env.stoppers()[0].finish({ exitCode: 9 });
  assert.ok(env.logs.some((l) => l.includes("/bin/s") && l.includes("failed")));
});

for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5"]) {
  test(`stopTimeout ${JSON.stringify(String(bad))} is rejected before anything starts`, (t) => {
    const env = setup(t);
    env.spoon.stopTimeout = bad;
    env.spoon.whenResume(["/bin/r"]);
    assert.throws(() => env.spoon.start(), /stopTimeout/);
    assert.equal(env.ctl.tasks.length, 0);
    env.spoon.stopTimeout = 5;
    env.spoon.start();
    assert.equal(env.ctl.tasks.length, 1);
  });
}

test("a suspend lets the next resume re-check Wi-Fi and appearance within the cooldown", (t) => {
  const env = setup(t);
  const calls = [];
  env.spoon
    .onWifiChange((value) => calls.push(value))
    .onThemeChange((value) => calls.push(value))
    .start();
  calls.length = 0;
  sleep(env.ctl);
  wake(env.ctl);
  assert.deepEqual(calls, ["", "light"]);
});

test("a command that cannot start does not stop the other hooks", (t) => {
  const env = setup(t);
  const create = env.hs.task.create;
  env.hs.task.create = (path, ...rest) => {
    const task = create(path, ...rest);
    if (path === "/bin/missing")
      task.start = () => {
        throw new Error("no such file");
      };
    return task;
  };
  env.spoon.whenResume(["/bin/missing"]).whenResume(["/bin/ok"]);
  env.spoon.onWifiChange(["/bin/w"]);
  env.ctl.ssid = "Home";
  env.spoon.start();
  assert.ok(env.ran().some((c) => c[0] === "/bin/ok"));
  assert.ok(env.ran().some((c) => c[0] === "/bin/w"));
  assert.ok(
    env.logs.some(
      (l) => l.includes("/bin/missing") && l.includes("no such file"),
    ),
  );
});

for (const setting of ["taskTimeout", "cooldown"]) {
  for (const bad of [Number.NaN, -1, "5"]) {
    test(`${setting} ${JSON.stringify(String(bad))} is rejected before anything starts`, (t) => {
      const env = setup(t);
      env.spoon[setting] = bad;
      env.spoon.whenResume(["/bin/r"]);
      assert.throws(() => env.spoon.start(), new RegExp(setting));
      assert.equal(env.ctl.tasks.length, 0);
    });
  }
}

test("stop() terminates running Wi-Fi and theme commands, without reporting them", (t) => {
  const env = setup(t);
  env.ctl.ssid = "Home";
  env.spoon.onWifiChange(["/bin/w"]).onThemeChange(["/bin/t"]).start();
  const [wifi, themeRun] = env.commands();
  env.spoon.stop();
  assert.deepEqual([wifi.terminated, themeRun.terminated], [true, true]);
  wifi.finish({ exitCode: 15, reason: "uncaughtSignal" });
  assert.deepEqual(
    env.logs.filter((l) => /failed/.test(l)),
    [],
  );
});

test("start() after stop() runs the hooks again", (t) => {
  const env = setup(t);
  env.spoon.whenResume(["/bin/r"]).start().stop();
  const before = env.ran().length;
  env.spoon.start();
  assert.equal(env.ran().length, before + 1);
});

test("several events for one lock or unlock are logged once", (t) => {
  const env = setup(t);
  env.spoon.start();
  env.logs.length = 0;
  for (const event of SUSPEND) event(env.ctl);
  for (const event of RESUME) event(env.ctl);
  const count = (text) => env.logs.filter((l) => l.includes(text)).length;
  assert.equal(count("Suspend"), 1);
  assert.equal(count("Resume"), 1);
});

test("a resume cancels a delayed suspend hook, and the reverse", async (t) => {
  const { ctl, spoon, ran } = setup(t);
  spoon.whenSuspend(["/bin/s"], 10).whenResume(["/bin/r"], 10).start();
  await ctl.advance(60);
  assert.deepEqual(ran(), [["/bin/r"]]);
  sleep(ctl);
  await ctl.advance(5);
  wake(ctl);
  await ctl.advance(5);
  sleep(ctl);
  await ctl.advance(9);
  assert.deepEqual(ran(), [["/bin/r"]]);
  await ctl.advance(20);
  assert.deepEqual(ran(), [["/bin/r"], ["/bin/s"]]);
});
