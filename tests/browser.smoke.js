import assert from "node:assert/strict";
import { chromium, devices } from "playwright";

const baseURL = process.env.BROWSER_BASE_URL ?? "http://localhost:3000";
const seat = process.env.BROWSER_TEST_SEAT ?? "C9";
const adminKey = process.env.ADMIN_KEY ?? "local-seatlock-admin-change-me";
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
  const desktop = await browser.newContext({
    baseURL,
    viewport: { width: 1440, height: 960 },
  });
  const page = await desktop.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await page.getByRole("heading", { name: "Afterhours Live" }).waitFor();
  await page.getByRole("button", { name: "Join waiting room" }).click();
  await page.getByText("Admitted · You can reserve a seat").waitFor();
  await page
    .getByRole("button", { name: new RegExp("^Seat " + seat + ", available") })
    .click();
  await page.getByRole("button", { name: "Reserve seat" }).click();
  await page.getByText("Seat " + seat + " on hold").waitFor();
  await page.getByRole("button", { name: /^Pay ₹/ }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Simulate failure" })
    .click();
  await page
    .getByRole("alert")
    .getByText(/Test payment failed/)
    .waitFor();
  await page.getByRole("button", { name: /^Pay ₹/ }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Simulate success" })
    .click();
  await page.getByRole("heading", { name: "My tickets" }).waitFor();
  const entry = page.getByRole("article").filter({ hasText: "Seat " + seat });
  await entry.getByRole("button", { name: "Show QR ticket" }).click();
  const qr = entry.getByAltText("QR ticket for seat " + seat);
  await qr.waitFor();
  await qr.evaluate(async (element) => {
    await element.decode();
  });
  const ticket = await entry
    .getByRole("link", { name: "Verify ticket" })
    .getAttribute("href");
  assert.ok(ticket);
  const verification = await desktop.newPage();
  await verification.goto(ticket);
  await verification.getByText("Valid ticket", { exact: true }).waitFor();
  await entry.getByRole("button", { name: "Cancel ticket" }).waitFor();
  page.once("dialog", (dialog) => dialog.accept());
  await entry.getByRole("button", { name: "Cancel ticket" }).click();
  await entry.getByText(/cancelled/).waitFor();
  await verification.reload();
  await verification
    .getByRole("alert")
    .getByText(/invalid or cancelled/)
    .waitFor();
  await page.getByRole("button", { name: "Admin", exact: true }).click();
  await page.getByLabel("Dashboard access key").fill(adminKey);
  await page.getByRole("button", { name: "View analytics" }).click();
  await page.getByText("Confirmed value").waitFor();
  // A second tab can release the hold while checkout is open.
  await page.getByRole("button", { name: "Book seats" }).click();
  await page.getByRole("button", { name: "Reserve seat" }).click();
  await page.getByRole("button", { name: /^Pay ₹/ }).click();
  await page.getByRole("dialog").waitFor();
  const profile = await (await desktop.request.get("/api/me")).json();
  const active = profile.bookings.find(
    (item) => item.status === "held" && item.seat_id === seat,
  );
  assert.ok(active);
  assert.ok(
    (await desktop.request.post("/api/bookings/" + active.id + "/cancel")).ok(),
  );
  await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 8000 });
  await page.getByRole("button", { name: "Reserve seat" }).waitFor();
  assert.deepEqual(errors, []);
  await desktop.close();

  const mobile = await browser.newContext({ ...devices["iPhone 13"], baseURL });
  const small = await mobile.newPage();
  await small.goto("/");
  const openSeat = small.getByRole("button", {
    name: new RegExp("^Seat " + seat + ", available"),
  });
  await openSeat.waitFor();
  await openSeat.click();
  assert.equal(await openSeat.getAttribute("aria-pressed"), "true");
  const fits = await small.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  assert.ok(fits, "The mobile page should not overflow horizontally.");
  await mobile.close();
  console.log("Desktop and mobile Chromium checks passed.");
} finally {
  await browser.close();
}
