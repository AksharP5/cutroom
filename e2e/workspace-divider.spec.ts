import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";

test("the left divider keeps room for the viewer and remembers its width across launches", async ({
  page,
  request,
  context,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Workspace divider" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const divider = page.getByRole("separator", { name: "Resize left panel" });
  const media = page.getByRole("region", { name: "Media" });
  const work = page.getByRole("region", { name: "Project workspace" });
  const viewer = page.getByRole("region", { name: "Viewer" });
  await expect(viewer).toBeVisible();
  await expect(divider).toHaveAttribute("aria-valuenow", "320");

  await divider.press("ArrowRight");
  await expect(divider).toHaveAttribute("aria-valuenow", "336");
  // Keyboard focus draws the seam in the focus colour, not the hover grey.
  expect(
    await divider.evaluate(
      (element) => getComputedStyle(element, "::before").backgroundColor,
    ),
  ).toBe("rgb(237, 237, 237)");
  const seam = await divider.boundingBox();
  if (!seam) throw new Error("The workspace divider has no bounds.");
  const x = seam.x + seam.width / 2;
  const y = seam.y + seam.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 450, y, { steps: 6 });
  await expect
    .poll(() => divider.boundingBox().then((box) => box?.x))
    .toBeGreaterThan(x + 200);
  expect((await work.boundingBox())?.width).toBe(336);
  await page.mouse.up();
  await expect(divider).toHaveAttribute("aria-valuenow", "560");
  expect((await media.boundingBox())?.width).toBe(560);
  expect((await work.boundingBox())?.width).toBe(560);
  expect((await viewer.boundingBox())?.width).toBeGreaterThanOrEqual(568);

  await page.reload();
  await expect(divider).toHaveAttribute("aria-valuenow", "560");
  const newWindow = await context.newPage();
  await newWindow.goto(`/#project/${project.id}`);
  await expect(
    newWindow.getByRole("separator", { name: "Resize left panel" }),
  ).toHaveAttribute("aria-valuenow", "560");
  await newWindow.close();

  await page.setViewportSize({ width: 1440, height: 1050 });
  await expect(divider).toHaveAttribute("aria-valuenow", "540");
  await page.setViewportSize({ width: 1720, height: 1050 });
  await expect(divider).toHaveAttribute("aria-valuenow", "560");
  await divider.dblclick();
  await expect(divider).toHaveAttribute("aria-valuenow", "320");
});

test("the media divider shows more files, keeps room for the agent, and remembers its height", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Media divider" },
      })
    ).json(),
  );
  await page.goto(`/#project/${project.id}`);
  const divider = page.getByRole("separator", { name: "Resize media panel" });
  const work = page.getByRole("region", { name: "Project workspace" });
  // Seven 36 px rows and the list's padding.
  await expect(divider).toHaveAttribute("aria-valuenow", "260");

  const seam = (await divider.boundingBox())!;
  const x = seam.x + seam.width / 2;
  const y = seam.y + seam.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 120, { steps: 5 });
  await page.mouse.up();
  await expect(divider).toHaveAttribute("aria-valuenow", "380");
  // Dragged as far as it goes, the agent keeps its composer.
  await page.mouse.move(x, y + 120);
  await page.mouse.down();
  await page.mouse.move(x, 1040, { steps: 5 });
  await page.mouse.up();
  expect((await work.boundingBox())!.height).toBeGreaterThanOrEqual(280);

  // At its smallest, the search field and two whole rows still show.
  await divider.press("Home");
  await expect(divider).toHaveAttribute("aria-valuenow", "112");
  await divider.press("Enter");
  await expect(divider).toHaveAttribute("aria-valuenow", "260");
  await divider.press("ArrowDown");
  await page.reload();
  await expect(divider).toHaveAttribute("aria-valuenow", "276");
});
