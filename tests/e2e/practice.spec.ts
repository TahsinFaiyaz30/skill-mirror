import { expect, test, type Locator } from "@playwright/test";
import {
  answerAll,
  prepareAndStart,
  randomEmail,
  signup,
  uploadCv,
} from "./flow";

const contrast = (button: Locator) =>
  button.evaluate((element) => {
    const style = getComputedStyle(element);
    const luminance = (color: string) => {
      const channels = color
        .match(/\d+(?:\.\d+)?/g)
        ?.slice(0, 3)
        .map(Number);
      if (channels?.length !== 3) throw new Error("Expected an RGB color");
      const [r, g, b] = channels.map((value) => {
        const normalized = value / 255;
        return normalized <= 0.04045
          ? normalized / 12.92
          : ((normalized + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const foreground = luminance(style.color);
    const background = luminance(style.backgroundColor);
    return (
      (Math.max(foreground, background) + 0.05) /
      (Math.min(foreground, background) + 0.05)
    );
  });
test("practice interview records answers and produces a private report in mock mode", async ({
  page,
  browser,
}, info) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signup(page, randomEmail("practice"), "Jamie Morgan");
  await expect(
    page.getByRole("heading", { name: "How will you use SkillMirror?" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Hi Jamie." }),
  ).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await uploadCv(page);
  await page.getByLabel("Role", { exact: true }).fill("Backend Engineer");
  await page.getByLabel("Company", { exact: true }).fill("Northstar Labs");
  await page.getByText("10 min", { exact: true }).click();
  await page
    .getByRole("button", { name: /Start your 10 minute interview/ })
    .click();
  await expect(
    page.getByRole("link", { name: "Continue to setup" }),
  ).toBeVisible({ timeout: 30_000 });
  const id = page.url().split("/").at(-2)!;
  const session = await page.request.get("/api/sessions/" + id);
  expect(session.ok()).toBe(true);
  expect(await session.text()).not.toMatch(
    /"plan"|"strategistState"|"customQuestions"|"evaluation"|"toneInstructions"/,
  );
  await prepareAndStart(page, true);
  await expect(
    page.getByRole("heading", { name: /Tell me about yourself/ }),
  ).toBeVisible();
  await answerAll(page);
  // Phase 3 instant exit: redirects straight to Dashboard and surfaces live Report Ready card
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 20_000 });
  const readyCard = page.getByTestId("report-ready-card");
  await expect(readyCard).toBeVisible({ timeout: 60_000 });
  await readyCard.getByRole("link", { name: "View Report" }).click();
  await expect(
    page.getByText(/Backend Engineer · Northstar Labs/),
  ).toBeVisible({ timeout: 30_000 });
  await page.getByRole("tab", { name: "Replay" }).click();
  const seek = page.getByRole("slider", { name: "Seek through the interview" });
  await seek.press("ArrowRight");
  await expect(seek).toHaveValue("500");
  await expect(seek).toBeFocused();
  await expect(
    page.getByRole("dialog", { name: "Interview clip" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Play from playhead" }).click();
  await expect(
    page.getByRole("dialog", { name: "Interview clip" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close clip" }).click();
  await expect(
    page.getByRole("dialog", { name: "Interview clip" }),
  ).toHaveCount(0);

  {
    await page.getByRole("button", { name: "More report actions" }).click();
    await page.getByRole("menuitem", { name: "Delete session" }).click();
    const dialog = page.getByRole("dialog", { name: "Delete this session?" });
    expect(
      await contrast(dialog.getByRole("button", { name: "Delete session" })),
    ).toBeGreaterThanOrEqual(4.5);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
  }

  await page.getByRole("tab", { name: /Key moments/ }).click();
  const momentsPanel = page.getByRole("tabpanel", { name: /Key moments/ });
  await expect(momentsPanel.getByRole("button")).toHaveCount(5);
  await momentsPanel.getByRole("button").first().click();
  await page.getByRole("button", { name: "Play clip", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Interview clip" }),
  ).toBeVisible();
  await expect(page.getByLabel("Interview recording")).toBeVisible();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect
    .poll(() =>
      page
        .getByLabel("Interview recording")
        .evaluate((video: HTMLVideoElement) => video.currentTime),
    )
    .toBeGreaterThan(0.05);
  await page.getByRole("button", { name: "Close clip" }).click();
  await page.goto("/settings");
  {
    await page.getByRole("button", { name: "Delete all my data" }).click();
    const dialog = page.getByRole("dialog", {
      name: "Delete your account and data?",
    });
    await dialog.getByRole("textbox", { name: "Confirmation" }).fill("DELETE");
    const confirm = dialog.getByRole("button", { name: "Delete all my data" });
    await expect(confirm).toBeEnabled();
    expect(await contrast(confirm)).toBeGreaterThanOrEqual(4.5);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
  }
  await page.getByRole("link", { name: "Progress" }).first().click();
  await expect(
    page.getByRole("heading", { name: "Your progress" }),
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: "Overall score" })).toBeVisible();
  await expect(page.getByRole("link", { name: "View report" })).toBeVisible();
  if (process.env.SKILL_MIRROR_AUDIT === "1") {
    await page
      .context()
      .storageState({ path: info.outputPath("mock-browser.json") });
    await import("node:fs/promises").then(({ writeFile }) =>
      writeFile(
        info.outputPath("report-path.txt"),
        "/interview/" + id + "/report",
      ),
    );
  }
  const other = await browser.newPage();
  try {
    await signup(other, randomEmail("other"), "Another Candidate");
    await expect(
      other.getByRole("heading", { name: "How will you use SkillMirror?" }),
    ).toBeVisible();
    const response = await other.request.get("/api/sessions/" + id);
    expect(response.status()).toBe(404);
  } finally {
    await other.close();
  }
  expect(errors).toEqual([]);
});
