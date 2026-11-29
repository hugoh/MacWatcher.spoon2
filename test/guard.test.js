// Runs the shell that holds the whenStop commands for real, in a temporary HOME.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createHs, loadSpoon } = require("hs2-mock");

const hasChild = (pid) => {
  try {
    execFileSync("pgrep", ["-P", String(pid)]);
    return true;
  } catch {
    return false;
  }
};

async function runGuard(t, register, signals = 1) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "macwatcher-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const log = path.join(home, "log");
  const hook = path.join(home, "my hook");
  fs.writeFileSync(
    hook,
    `#!/bin/sh\nfor a in "$@"; do printf '[%s]' "$a"; done >>'${log}'\necho >>'${log}'\nsleep 0.2\necho noisy\n`,
    { mode: 0o755 },
  );
  const { hs, ctl } = createHs();
  ctl.home = home;
  const spoon = loadSpoon(path.join(__dirname, ".."), hs);
  t.mock.method(console, "info", () => {});
  register(spoon);
  spoon.start();
  const [{ launchPath, args }] = ctl.tasks;
  const child = spawn(launchPath, args, {
    env: { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin" },
    stdio: "ignore",
  });
  t.after(() => child.kill("SIGKILL"));
  const exit = once(child, "exit");
  while (!hasChild(child.pid)) await delay(10);
  assert.equal(fs.existsSync(log), false, "nothing runs before TERM");
  for (let i = 0; i < signals; i++) {
    child.kill("SIGTERM");
    await delay(50);
  }
  const [code] = await exit;
  assert.equal(code, 0);
  return fs.readFileSync(log, "utf8");
}

test("TERM runs the whenStop commands in order, quoted and expanded", async (t) => {
  const out = await runGuard(t, (spoon) =>
    spoon
      .whenStop(["~/my hook", "it's alive", "/Applications/My App.app"])
      .whenStop(["/usr/bin/false"])
      .whenStop(["~/my hook", "$HOME;`x`", "~/kept"]),
  );
  assert.equal(
    out,
    "[it's alive][/Applications/My App.app]\n[$HOME;`x`][~/kept]\n",
  );
});

test("a second TERM during cleanup does not run the commands again", async (t) => {
  const out = await runGuard(
    t,
    (spoon) => spoon.whenStop(["~/my hook", "once"]),
    2,
  );
  assert.equal(out, "[once]\n");
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("the shell exits without running the commands when Hammerspoon dies without a TERM", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "macwatcher-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const log = path.join(home, "log");
  const hook = path.join(home, "hook");
  fs.writeFileSync(hook, `#!/bin/sh\necho "$1" >>'${log}'\n`, { mode: 0o755 });
  const { hs, ctl } = createHs();
  ctl.home = home;
  const spoon = loadSpoon(path.join(__dirname, ".."), hs);
  t.mock.method(console, "info", () => {});
  spoon.guardPoll = 0.1;
  spoon.whenStop(["~/hook", "orphan"]).start();
  const [{ launchPath, args }] = ctl.tasks;

  // Stands in for Hammerspoon: the guard's parent, which is then killed.
  const parent = spawn(
    "/bin/sh",
    ["-c", '"$@" & echo $!; wait', "sh", launchPath, ...args],
    {
      env: { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const [chunk] = await once(parent.stdout, "data");
  const guard = Number(String(chunk).trim());
  t.after(() => {
    parent.kill("SIGKILL");
    if (alive(guard)) process.kill(guard, "SIGKILL");
  });
  await delay(300);
  assert.equal(alive(guard), true, "waits while its parent lives");
  assert.equal(fs.existsSync(log), false);

  parent.kill("SIGKILL");
  for (let i = 0; i < 100 && alive(guard); i++) await delay(50);
  assert.equal(alive(guard), false, "exits once its parent is gone");
  assert.equal(fs.existsSync(log), false, "the commands do not run");
});
