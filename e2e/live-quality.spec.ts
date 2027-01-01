import { expect, test, type Page } from "@playwright/test";
import { enterName, joinRoom, people } from "./helpers";

interface Probe {
  __pcs: RTCPeerConnection[];
  __drop: boolean;
}

/** Guarda as conexões e deixa jogar fora as imagens recebidas, como um decodificador travado. */
const PROBE = () => {
  const w = window as unknown as Probe;
  w.__pcs = [];
  w.__drop = false;
  const Native = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Native {
    constructor(configuration?: RTCConfiguration) {
      super({ ...configuration, encodedInsertableStreams: true } as RTCConfiguration);
      w.__pcs.push(this);
      const pipe = (target: unknown, droppable: boolean) => {
        const { readable, writable } = (
          target as { createEncodedStreams: () => { readable: ReadableStream; writable: WritableStream } }
        ).createEncodedStreams();
        void readable
          .pipeThrough(
            new TransformStream({
              transform(frame, controller) {
                if (!(droppable && w.__drop)) controller.enqueue(frame);
              },
            }),
          )
          .pipeTo(writable)
          .catch(() => undefined);
      };
      this.addEventListener("track", (event) => pipe(event.receiver, event.track.kind === "video"));
      const addTrack = this.addTrack.bind(this);
      this.addTrack = (...args: Parameters<RTCPeerConnection["addTrack"]>) => {
        const sender = addTrack(...args);
        pipe(sender, false);
        return sender;
      };
    }
  } as typeof RTCPeerConnection;
};

const degradation = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as Probe).__pcs
      .flatMap((pc) => pc.getSenders())
      .filter((sender) => sender.track?.kind === "video")
      .map((sender) => [sender.track?.contentHint, sender.getParameters().degradationPreference]),
  );

test("tela parada preserva a nitidez sozinha e a imagem travada se recupera sozinha", async ({ browser }) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
  const [a, b] = (await Promise.all(contexts.map((context) => context.newPage()))) as [Page, Page];
  await Promise.all([a, b].map((page) => page.addInitScript(PROBE)));
  await Promise.all([a.goto("/"), b.goto("/")]);

  await enterName(a, "Ana");
  await a.getByRole("button", { name: "Criar sala" }).click();
  const code = (await a.getByTestId("room-code").textContent())?.trim();
  await joinRoom(b, code!, "Bia", a);

  await a.getByRole("button", { name: /Compartilhar tela/ }).click();
  await a.getByRole("button", { name: "Escolher janela" }).click();
  await expect(a.getByRole("button", { name: /Parar transmissão/ })).toBeVisible();

  await (await people(b)).filter({ hasText: "Ana" }).getByRole("button", { name: "Assistir" }).click();
  const video = b.locator(".watch-pane video").first();
  const time = () => video.evaluate((element: HTMLVideoElement) => element.currentTime);
  await expect.poll(time).toBeGreaterThan(0);
  // Em movimento a preferência depende da banda medida; o que se confere aqui é o reconhecimento.
  const hints = async () => (await degradation(a)).map(([hint]) => hint);
  await expect.poll(hints).toEqual(["motion"]);
  const still = (on: boolean) =>
    a.evaluate((value) => void (document.documentElement.dataset.e2eStill = value), on ? "1" : "0");
  await still(true);
  await expect
    .poll(() => degradation(a), { timeout: 12_000 })
    .toEqual([["detail", "maintain-resolution"]]);
  await still(false);
  await expect
    .poll(hints, { timeout: 12_000 })
    .toEqual(["motion"]);

  // O decodificador trava: os dados continuam chegando, a imagem não anda.
  await b.evaluate(() => void ((window as unknown as Probe).__drop = true));
  await expect(b.getByText("A imagem travou. Tentando recuperar...")).toBeVisible();

  await b.evaluate(() => void ((window as unknown as Probe).__drop = false));
  await expect(b.getByText("A imagem travou. Tentando recuperar...")).toHaveCount(0);
  const resumed = await time();
  await expect.poll(time).toBeGreaterThan(resumed);

  await Promise.all(contexts.map((context) => context.close()));
});
