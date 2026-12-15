import { expect, test } from "@playwright/test";
import { prepareAndStart, randomEmail, signup, uploadCv } from "./flow";

test("Mirror Lab runs calibration, layer toggles, micro-drills, and stays strictly isolated from live interviews and Hiring Mode", async ({
  browser,
}) => {
  const practice = await browser.newPage();
  const practiceErrors: string[] = [];
  practice.on("pageerror", (error) => practiceErrors.push(error.message));

  try {
    // 1. Sign up into Practice Mode and navigate to Mirror Lab from Practice Mode.
    await signup(practice, randomEmail("mirror-practice"), "Samira Patel");
    await expect(
      practice.getByRole("heading", { name: "How will you use SkillMirror?" }),
    ).toBeVisible();
    await practice.waitForLoadState("networkidle");
    await practice.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(practice).toHaveURL(/\/dashboard/);

    await expect(
      practice.getByRole("link", { name: "Open Mirror Lab" }),
    ).toBeVisible();
    await practice.getByRole("link", { name: "Open Mirror Lab" }).click();
    await expect(practice).toHaveURL(/\/mirror-lab/);

    await expect(
      practice.getByRole("heading", { level: 1, name: "Mirror Lab" }),
    ).toBeVisible();
    await expect(practice.getByTestId("mirror-lab-canvas")).toBeVisible();
    await expect(
      practice.getByText(/gaze accuracy can vary with glasses or lighting/i),
    ).toBeVisible();

    // Verify prominent camera display (wider than half the viewport on desktop) & live green signals + points.
    const canvasBox = await practice
      .getByTestId("mirror-lab-canvas")
      .boundingBox();
    expect(canvasBox?.width ?? 0).toBeGreaterThan(640);

    await expect(
      practice.getByTestId("status-pill-eye").getByText("Aligned"),
    ).toBeVisible({ timeout: 10_000 });
    await expect(practice.getByTestId("presence-points-panel")).toBeVisible();
    await expect
      .poll(async () => {
        const txt = await practice
          .getByTestId("presence-points")
          .textContent();
        return Number.parseInt(txt ?? "0", 10);
      })
      .toBeGreaterThan(0);

    // Trigger Fast Eyes (Red) scenario and confirm red signal appears, then restore Steady (Green).
    await practice.getByRole("button", { name: "Fast Eyes (Red)" }).click();
    await expect(
      practice.getByTestId("status-pill-eye").getByText("Needs fix"),
    ).toBeVisible({ timeout: 8_000 });
    await practice.getByRole("button", { name: "Steady (Green)" }).click();
    await expect(
      practice.getByTestId("status-pill-eye").getByText("Aligned"),
    ).toBeVisible({ timeout: 8_000 });

    // 2. Run the 3-second calibration flow and confirm baseline is saved.
    await practice.getByRole("button", { name: /Calibrate \(3s\)/ }).click();
    await expect(practice.getByTestId("calibration-countdown")).toBeVisible();
    await expect(practice.getByTestId("calibration-saved-badge")).toBeVisible({
      timeout: 12_000,
    });

    const savedCal = await practice.evaluate(() =>
      window.localStorage.getItem("skillmirror:mirror-lab:calibration:v1"),
    );
    expect(savedCal).toBeTruthy();

    // 3. Toggle Posture Skeleton, Eye Gaze Tracker, and Gesture & Fidget Guide layers on/off.
    for (const label of [
      "Posture Skeleton",
      "Eye Gaze Tracker",
      "Gesture & Fidget Guide",
    ]) {
      const toggle = practice.getByRole("switch", { name: label });
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "true");
    }

    // 4. Complete a zero-cost micro-drill and verify the local summary scorecard renders.
    await practice
      .getByRole("radio", { name: /45s Steady Posture Hold/ })
      .click();
    await practice.getByRole("button", { name: "Start Drill" }).click();
    await expect(
      practice.getByRole("button", { name: /Finish & Score/ }),
    ).toBeVisible();
    await practice.waitForTimeout(1200);
    await practice.getByRole("button", { name: /Finish & Score/ }).click();

    const scorecard = practice.getByTestId("drill-scorecard");
    await expect(scorecard).toBeVisible();
    await expect(scorecard.getByText("Eye-aligned")).toBeVisible();
    await expect(scorecard.getByText("Posture-aligned")).toBeVisible();
    await expect(scorecard.getByText("Calm stability")).toBeVisible();

    // Click "Save Calibration & Go to Interview" CTA -> returns to Practice Dashboard.
    await scorecard
      .getByRole("button", { name: /Save Calibration & Go to Interview/ })
      .click();
    await expect(practice).toHaveURL(/\/dashboard/);

    // 5a. Confirm Mirror Lab overlays do NOT appear during a live scored interview.
    await uploadCv(practice);
    await practice.getByLabel("Role", { exact: true }).fill("Backend Engineer");
    await practice.getByLabel("Company", { exact: true }).fill("Northstar Labs");
    await practice.getByText("2 min", { exact: true }).click();
    await practice
      .getByRole("button", { name: /Start your 2 minute interview/ })
      .click();
    await expect(
      practice.getByRole("link", { name: "Continue to setup" }),
    ).toBeVisible({ timeout: 30_000 });
    await prepareAndStart(practice, true);
    await expect(practice).toHaveURL(/\/interview\/[^/]+\/live/);
    await expect(practice.getByTestId("mirror-lab-studio")).toHaveCount(0);
    await expect(practice.getByTestId("mirror-lab-canvas")).toHaveCount(0);
    expect(practiceErrors).toEqual([]);
  } finally {
    await practice.close();
  }

  // 5b. Confirm Mirror Lab nav link and overlays are completely hidden in Hiring Mode.
  const hiring = await browser.newPage();
  const hiringErrors: string[] = [];
  hiring.on("pageerror", (error) => hiringErrors.push(error.message));

  try {
    await signup(hiring, randomEmail("mirror-hiring"), "Morgan Lee");
    await expect(
      hiring.getByRole("heading", { name: "How will you use SkillMirror?" }),
    ).toBeVisible();
    await hiring.waitForLoadState("networkidle");
    await hiring.getByRole("radio", { name: /Hire with AI interviews/ }).check();
    await hiring.getByRole("button", { name: "Continue", exact: true }).click();
    await hiring.getByLabel("Organization name").fill("Isolated Hiring Corp");
    await hiring.getByRole("button", { name: "Create organization" }).click();
    await expect(hiring).toHaveURL(/\/hiring/);

    await expect(hiring.getByRole("link", { name: "Mirror Lab" })).toHaveCount(0);
    await expect(hiring.getByTestId("mirror-lab-studio")).toHaveCount(0);
    await expect(hiring.getByTestId("mirror-lab-canvas")).toHaveCount(0);
    expect(hiringErrors).toEqual([]);
  } finally {
    await hiring.close();
  }
});
