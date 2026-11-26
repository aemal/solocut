// End-to-end smoke test: launches the built app, plays scene 2, switches
// angles, marks a segment and previews the cut. Screenshots go to argv[2].
import { _electron as electron } from "playwright-core";
import path from "node:path";
import fs from "node:fs";

const shots = process.argv[2] ?? path.resolve("smoke-shots");
fs.mkdirSync(shots, { recursive: true });
// The smoke test edits the real project, so keep a copy and restore it afterwards.
const projectFile = path.resolve(process.env.SOLOCUT_PROJECT || path.join(process.cwd(), "solocut-project.json"));
const backup = fs.existsSync(projectFile) ? fs.readFileSync(projectFile) : null;
const app = await electron.launch({ args: ["."], cwd: path.resolve(import.meta.dirname, ".."),
  env: { ...process.env, SOLOCUT_NO_PROXIES: "1" },
});
const page = await app.firstWindow();
page.on("console", (m) => m.type() === "error" && console.log("console error:", m.text()));
page.on("pageerror", (e) => console.log("page error:", e.message));

await page.getByText("Scene 2", { exact: true }).first().waitFor({ timeout: 60_000 });
// Wait for the first-open clap sync to finish.
await page.waitForFunction(() => !document.body.innerText.includes("by clap ("), null, { timeout: 180_000 });
await page.getByText("Scene 2", { exact: true }).first().click();
await page.waitForTimeout(2500);
await page.screenshot({ path: path.join(shots, "1-loaded.png") });

const times = () =>
  page.evaluate(() =>
    [...document.querySelectorAll("video")].map((v) => ({ t: v.currentTime, paused: v.paused, ready: v.readyState, muted: v.muted })),
  );
await page.keyboard.press("Space");
await page.waitForTimeout(4000);
console.log("playing:", JSON.stringify(await times()));
await page.keyboard.press("2");
await page.waitForTimeout(1500);
await page.keyboard.press("i");
await page.waitForTimeout(2500);
await page.keyboard.press("3");
await page.waitForTimeout(1500);
await page.keyboard.press("o");
await page.keyboard.press("Space");
await page.screenshot({ path: path.join(shots, "2-marked.png") });
await page.keyboard.press("p");
await page.waitForTimeout(2000);
await page.screenshot({ path: path.join(shots, "3-cut-preview.png") });
await page.waitForTimeout(3500);
console.log("after cut:", JSON.stringify(await times()), await page.locator("text=CUT PREVIEW").count());
await page.waitForTimeout(1200);
await Promise.race([app.close(), new Promise((r) => setTimeout(r, 5000))]);
try { app.process().kill("SIGKILL"); } catch {}
if (backup) fs.writeFileSync(projectFile, backup);
process.exit(0);
