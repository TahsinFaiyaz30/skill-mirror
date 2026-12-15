import { expect, type Page } from "@playwright/test";

export const password = "SkillMirror2026!";
export const randomEmail = (prefix: string) =>
  prefix + "-" + crypto.randomUUID().slice(0, 8) + "@example.test";
export async function signup(
  page: Page,
  email: string,
  name: string,
  next = "",
) {
  await page.goto(
    "/signup" + (next ? "?next=" + encodeURIComponent(next) : ""),
  );
  await page.getByLabel("Full name").fill(name);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Create account" }).click();
}
export async function uploadCv(page: Page, clickContinue = false) {
  await page.waitForLoadState("networkidle");
  await page
    .locator('input[type="file"]')
    .setInputFiles("tests/fixtures/sample-cv.pdf");
  await expect(page.getByText("Skills you'll be asked about")).toBeVisible({
    timeout: 20_000,
  });
  if (clickContinue) {
    await page.getByRole("button", { name: "Continue", exact: true }).click();
  }
}
export async function prepareAndStart(page: Page, calibrate = false) {
  await page.getByRole("link", { name: "Continue to setup" }).click();
  if (calibrate) {
    await page
      .getByRole("button", { name: "Allow camera & microphone" })
      .click();
    const next = page.getByRole("button", { name: "Next", exact: true });
    await expect(next).toBeEnabled({ timeout: 20_000 });
    await next.click();
    await page.getByRole("button", { name: "Play test tone" }).click();
    await page
      .getByRole("group", { name: "Did you hear it?" })
      .getByRole("radio", { name: "Yes", exact: true })
      .check();
    await page
      .getByRole("group", { name: "Are you using headphones?" })
      .getByRole("radio", { name: "Yes", exact: true })
      .check();
    await next.click();
  } else {
    await page.getByRole("button", { name: "Use mock calibration" }).click();
  }
  await expect(
    page.getByRole("heading", { name: "Consent and start" }),
  ).toBeVisible();
  const boxes = page.getByRole("checkbox");
  for (const checkbox of await boxes.all()) await checkbox.check();
  await page.getByRole("button", { name: "Start interview" }).click();
  await page.getByRole("button", { name: "Begin interview" }).click();
}
const strong =
  "I designed the service with bounded queues and idempotent requests. We tested a failure scenario then compared latency numbers. I measured the result and changed the approach after evidence suggested a bottleneck. ".repeat(
    4,
  );
const partial =
  "I would first check the latency metrics and database constraints before deciding whether to add caching or adjust timeouts across the service layer.";
export async function answerAll(
  page: Page,
  onTurn?: (question: string, index: number) => void,
) {
  const answer = page.getByLabel("Simulated answer");
  const button = page.getByRole("button", { name: /Done answering/ });
  for (let index = 0; index < 50; index++) {
    if (!/\/live(?:\?|$)/.test(page.url())) break;
    await expect
      .poll(
        async () => {
          if (!/\/live(?:\?|$)/.test(page.url())) return "ended";
          return (await button.isEnabled({ timeout: 300 }).catch(() => false))
            ? "answer"
            : "waiting";
        },
        { timeout: 45000, intervals: [50, 100, 250, 500] },
      )
      .not.toBe("waiting");
    if (!/\/live(?:\?|$)/.test(page.url())) break;
    const question = await page
      .locator(".room-question h2")
      .textContent()
      .catch(() => "");
    onTurn?.(question ?? "", index);
    await answer.fill(index % 3 === 1 ? partial : strong);
    await button.click();
    await expect
      .poll(
        async () =>
          !/\/live(?:\?|$)/.test(page.url()) ||
          (await page
            .locator(".room-debug small")
            .textContent()
            .then(
              (text) =>
                !text?.includes("LISTENING") ||
                !text.includes("Seq " + (index + 1)),
              () => true,
            )),
        { timeout: 5000 },
      )
      .toBeTruthy();
    await page.waitForTimeout(140);
  }
}
