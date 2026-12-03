// Runs what a whenStop command is wrapped in for real, in a temporary HOME.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHs, loadSpoon } = require("hs2-mock");

function run(t, command, stopTimeout = 5) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "macwatcher-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const log = path.join(home, "log");
  fs.writeFileSync(
    path.join(home, "my hook"),
    `#!/bin/sh\nfor a in "$@"; do printf '[%s]' "$a"; done >>'${log}'\necho noisy\n`,
    { mode: 0o755 },
  );
  const { hs, ctl } = createHs();
  ctl.home = home;
  const spoon = loadSpoon(path.join(__dirname, ".."), hs);
  t.mock.method(console, "info", () => {});
  spoon.stopTimeout = stopTimeout;
  spoon.whenStop(command).start().stop();
  const [{ launchPath, args }] = ctl.tasks;
  const result = spawnSync(launchPath, args, {
    env: { HOME: home, SHELL: "/bin/sh", PATH: "/usr/bin:/bin" },
    encoding: "utf8",
    timeout: 10_000,
  });
  return {
    ...result,
    log: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "",
  };
}

test("a whenStop command is quoted and expanded, and its output discarded", (t) => {
  const result = run(t, ["~/my hook", "it's alive", "$HOME;`x`", "~/kept"]);
  assert.equal(result.status, 0);
  assert.equal(result.log, "[it's alive][$HOME;`x`][~/kept]");
  assert.equal(result.stdout, "");
});

test("a whenStop command running past its time is ended", (t) => {
  const result = run(t, ["/bin/sleep", "30"], 1);
  assert.equal(result.signal, "SIGALRM");
});
