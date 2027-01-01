import { expect, test, type Page } from "@playwright/test";
import { people } from "./helpers";

async function enterName(page: Page, name: string) {
  await page.getByPlaceholder("Como você quer aparecer").fill(name);
  await page.evaluate(() => localStorage.setItem("telinha-share-audio", "0"));
}

async function startSyntheticShare(page: Page) {
  await page.getByRole("button", { name: /Compartilhar tela|Transmitir também/ }).click();
  await page.getByRole("button", { name: "Escolher janela" }).click();
  await expect(
    page.getByRole("button", { name: /Parar transmissão|Parar minha transmissão/ }),
  ).toBeVisible();
  const preview = page.locator("[data-testid='live-preview'] video");
  if (await preview.isVisible()) {
    await expect.poll(() => preview.evaluate((element) => element.currentTime)).toBeGreaterThan(0);
  }
}

async function watchAndAssertFrames(page: Page) {
  await page.getByRole("button", { name: "Assistir" }).first().click();
  const video = page.locator("video").first();
  await expect(video).toBeVisible();
  await expect(page.getByText("Clique para reproduzir")).toHaveCount(0);
  await expect.poll(() => video.evaluate((element) => element.currentTime)).toBeGreaterThan(0);
  await expect.poll(async () => video.evaluate((element) => element.readyState)).toBeGreaterThanOrEqual(2);
}

async function resizeAndAssertVideoFits(page: Page) {
  for (const size of [
    { width: 640, height: 500 },
    { width: 900, height: 520 },
    { width: 640, height: 700 },
  ]) {
    await page.setViewportSize(size);
    await expect.poll(async () =>
      page.locator(".watch-video").evaluate((area) => {
        const video = area.querySelector("video");
        if (!video) return false;
        const outer = area.getBoundingClientRect();
        const inner = video.getBoundingClientRect();
        const tolerance = 1;
        return (
          inner.left >= outer.left - tolerance &&
          inner.top >= outer.top - tolerance &&
          inner.right <= outer.right + tolerance &&
          inner.bottom <= outer.bottom + tolerance &&
          getComputedStyle(video).objectFit === "contain"
        );
      }),
    ).toBe(true);
    await expect.poll(async () =>
      page.locator(".ui-dock.is-floating").evaluate((controls) => {
        const rect = controls.getBoundingClientRect();
        return (
          rect.left >= 0 &&
          rect.top >= 0 &&
          rect.right <= window.innerWidth &&
          rect.bottom <= window.innerHeight
        );
      }),
    ).toBe(true);
    await expect.poll(() =>
      page.evaluate(() => {
        const dock = document.querySelector(".ui-dock.is-floating")?.getBoundingClientRect();
        const volume = document.querySelector(".watch-volume")?.getBoundingClientRect();
        const fullscreen = document
          .querySelector("[aria-label='Tela cheia'], [aria-label='Restaurar janela']")
          ?.getBoundingClientRect();
        if (!dock || !volume || !fullscreen) return false;
        // O slider encolhe, mas continua à esquerda da tela cheia e dentro da dock.
        return (
          volume.left < fullscreen.left &&
          volume.left >= dock.left - 1 &&
          fullscreen.right <= dock.right + 1
        );
      }),
    ).toBe(true);
  }
}

test("compartilha nos dois sentidos e não duplica ao sair e voltar", async ({ browser }) => {
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const contextC = await browser.newContext();
  const a = await contextA.newPage();
  const b = await contextB.newPage();
  const c = await contextC.newPage();
  await Promise.all([a.goto("/"), b.goto("/"), c.goto("/")]);

  await enterName(a, "Ana");
  await a.getByRole("button", { name: "Criar sala" }).click();
  const soundAlerts = a.getByRole("button", { name: "Silenciar avisos da sala" });
  await expect(soundAlerts).toBeVisible();
  await soundAlerts.click();
  await expect(a.getByRole("button", { name: "Ativar avisos da sala" })).toBeVisible();
  await a.getByRole("button", { name: "Ativar avisos da sala" }).click();
  await expect(a.getByRole("button", { name: "Sair da sala" })).toBeVisible();
  await expect(a.getByRole("button", { name: "Compartilhar tela" })).toBeVisible();
  await expect
    .poll(() =>
      a.evaluate(() => {
        const head = document.querySelector(".room-head")?.getBoundingClientRect();
        const body = document.querySelector(".room-body")?.getBoundingClientRect();
        const dock = document.querySelector(".ui-dock")?.getBoundingClientRect();
        if (!head || !body || !dock) return false;
        return (
          head.bottom <= body.top + 1 &&
          body.bottom <= dock.top + 1 &&
          dock.right <= window.innerWidth + 1 &&
          dock.bottom <= window.innerHeight + 1
        );
      }),
    )
    .toBe(true);
  // Na janela padrão, com a lista de pessoas fixada, o palco não pode cortar o convite.
  const desktop = a.viewportSize()!;
  await a.setViewportSize({ width: 720, height: 580 });
  await a.getByRole("button", { name: "Fixar a lista de pessoas na lateral" }).click();
  await expect
    .poll(() => a.locator(".waiting-inner").evaluate((box) => box.scrollHeight - box.clientHeight))
    .toBe(0);
  await a.getByRole("button", { name: "Soltar a lista de pessoas da lateral" }).click();
  await a.setViewportSize(desktop);
  const code = (await a.getByTestId("room-code").textContent())?.trim();
  expect(code).toMatch(/^[A-Z0-9]{6}$/);

  await enterName(b, "Bia");
  await b.getByRole("textbox", { name: "Código ou link do convite" }).fill(code!);
  await b.getByRole("button", { name: "Entrar na sala" }).click();
  await expect((await people(a)).filter({ hasText: "Bia" })).toBeVisible();

  await enterName(c, "Caio");
  await c.getByRole("textbox", { name: "Código ou link do convite" }).fill(code!);
  await c.getByRole("button", { name: "Entrar na sala" }).click();
  await expect((await people(a)).filter({ hasText: "Caio" })).toBeVisible();

  await a.getByRole("button", { name: "Ligar câmera", exact: true }).click();
  await expect(a.locator(":is(.camera-tile, .camera-cell).local video")).toHaveCount(1);
  for (const viewer of [b, c]) {
    const camera = viewer.locator(":is(.camera-tile, .camera-cell) video");
    await expect(camera).toHaveCount(1);
    await expect(viewer.locator(".camera-tile-name")).toHaveText("Ana");
    await expect.poll(() => camera.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
  }

  await startSyntheticShare(a);
  await expect((await people(b)).filter({ hasText: "Ana" }).getByRole("button", { name: "Assistir" })).toBeVisible();
  await watchAndAssertFrames(b);
  await resizeAndAssertVideoFits(b);
  await expect(b.getByRole("button", { name: "Transmitir também" })).toBeVisible();
  await expect(b.getByRole("button", { name: "Parar de assistir" })).toBeVisible();
  await expect(b.getByRole("button", { name: "Sair da sala" })).toBeVisible();
  await startSyntheticShare(b);
  await expect(b.getByRole("button", { name: "Parar minha transmissão" })).toBeVisible();

  await expect(
    (await people(c)).getByRole("button", { name: "Assistir" }),
  ).toHaveCount(2);
  await c.getByRole("button", { name: "Ver lado a lado" }).click();
  await expect(c.locator(".watch-video video")).toHaveCount(2);
  await expect(c.locator(".screen.watch.is-mosaic")).toBeVisible();
  await expect(c.getByRole("button", { name: "Ver lado a lado" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // Clicar numa live a deixa em foco, ocupando tudo; clicar de novo volta ao lado a lado.
  await c.getByRole("button", { name: "Focar na tela de Ana" }).click();
  await expect(c.locator(".watch-video[data-focused='true']")).toHaveCount(1);
  await expect(c.locator(".watch-pane:not(.is-hidden)")).toHaveCount(1);
  // As lives continuam montadas: o vídeo (e o som) da outra não é interrompido.
  await expect(c.locator(".watch-video video")).toHaveCount(2);
  await c.getByRole("button", { name: "Voltar ao lado a lado (Ana)" }).click();
  await expect(c.locator(".watch-video[data-focused='true']")).toHaveCount(0);
  await expect(c.locator(".watch-pane:not(.is-hidden)")).toHaveCount(2);

  await expect((await people(a)).filter({ hasText: "Bia" }).getByRole("button", { name: "Assistir" })).toBeVisible();
  await (await people(a)).filter({ hasText: "Bia" }).getByRole("button", { name: "Assistir" }).click();
  await expect(a.getByRole("button", { name: "Parar minha transmissão" })).toBeVisible();
  await a.getByRole("button", { name: "Parar de assistir" }).click();
  await expect(a.getByRole("button", { name: "Parar transmissão" })).toBeVisible();

  // Parado por alguns segundos, o painel da live se esconde; mexer o mouse o traz de volta.
  for (const viewer of [c, b]) {
    await viewer.mouse.move(200, 200);
    await viewer.mouse.move(210, 210);
    await viewer.getByRole("button", { name: "Parar de assistir" }).click();
  }
  await b.getByRole("button", { name: "Parar transmissão" }).click();
  await a.getByRole("button", { name: "Parar transmissão" }).click();

  await expect(b.locator(":is(.camera-tile, .camera-cell) video")).toHaveCount(1);
  await a.getByRole("button", { name: "Desligar câmera", exact: true }).click();
  await expect(a.locator(":is(.camera-tile, .camera-cell)")).toHaveCount(0);
  await expect(b.locator(":is(.camera-tile, .camera-cell)")).toHaveCount(0);
  await expect(c.locator(":is(.camera-tile, .camera-cell)")).toHaveCount(0);

  await b.getByRole("button", { name: "Sair da sala" }).click();
  await expect(b.getByRole("button", { name: "Entrar na sala" })).toBeVisible();
  await b.getByRole("textbox", { name: "Código ou link do convite" }).fill(code!);
  await b.getByRole("button", { name: "Entrar na sala" }).click();
  await expect((await people(a)).filter({ hasText: "Bia" })).toHaveCount(1);
  await expect((await people(a)).filter({ hasText: "Reconectando" })).toHaveCount(0);

  await contextA.close();
  await contextB.close();
  await contextC.close();
});
