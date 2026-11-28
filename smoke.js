// Run in the Hammerspoon 2 console:
//   require("~/Code/hugoh/MacWatcher.spoon2/smoke.js")
// It only logs, plus a marker file in /tmp written by the whenStop command.
const log = (text) => console.log(`MacWatcher smoke: ${text}`);
const spoon = hs.spoons.load("MacWatcher", { path: __dirname });
log(`Location permission: ${hs.permissions.checkLocation()}`);
spoon
  .whenResume(() => log("resume"))
  .whenSuspend(() => log("suspend"))
  .onWifiChange((ssid) => log(`SSID "${ssid}"`))
  .onThemeChange((appearance) => log(`appearance ${appearance}`))
  .onThemeChange(["/bin/echo"])
  .whenStop(["/bin/sh", "-c", "date >> /tmp/macwatcher-smoke-stop"])
  .start();
log("expect now: resume, the SSID, then light or dark and 'Running /bin/echo'");
log("lock then unlock the screen: suspend, then resume straight away");
log("switch appearance in System Settings: appearance and the new value");
log("switch Wi-Fi network: the new SSID");
log(
  "then reload: /tmp/macwatcher-smoke-stop gains one line; same on Quit; delete it after",
);
