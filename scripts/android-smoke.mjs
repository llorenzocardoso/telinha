/* global document, window, navigator */
// Prova de ponta a ponta do app Android: compartilha a tela do emulador e confere, num Chrome do
// computador, que a imagem chega e acompanha o que aparece no celular.
//
//   node scripts/android-smoke.mjs <apk>
//
// Precisa de um emulador ligado (adb) e dos serviços do E2E em 1420 e 3001.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const [apk] = process.argv.slice(2);
const PACKAGE = "com.telinha.android.debug";
const OUT = "test-results/android";
mkdirSync(OUT, { recursive: true });

const adb = (...args) => execFileSync("adb", args, { encoding: "utf8", maxBuffer: 64e6 });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...parts) => console.log("[android]", ...parts);

function phoneShot(name) {
  writeFileSync(`${OUT}/${name}.png`, execFileSync("adb", ["exec-out", "screencap", "-p"], { maxBuffer: 64e6 }));
}

/** Os textos visíveis na tela do celular, com o centro de cada um. */
function screenTexts() {
  try {
    adb("shell", "uiautomator", "dump", "/sdcard/ui.xml");
  } catch {
    return [];
  }
  const xml = adb("shell", "cat", "/sdcard/ui.xml");
  return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
    const value = (name) => new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? "";
    const [x1, y1, x2, y2] = (value("bounds").match(/\d+/g) ?? [0, 0, 0, 0]).map(Number);
    return { text: value("text"), x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) };
  });
}

async function until(label, check, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Tempo esgotado: ${label}`);
    await sleep(500);
  }
}

/** Aceita a permissão de captura; do Android 14 em diante é preciso trocar para "tela inteira". */
async function acceptCapture() {
  const tap = ({ x, y }) => adb("shell", "input", "tap", String(x), String(y));
  await until("permissão de captura", async () => {
    const texts = screenTexts();
    const find = (pattern) => texts.find(({ text }) => pattern.test(text));
    const single = find(/^(A single app|Share one app)$/i);
    const entire = find(/^(Entire screen|Share entire screen)$/i);
    const confirm = find(/^(Start|Start now|Share screen|Next|Continue)$/i);
    if (single && !entire) tap(single);
    else if (single && entire && Math.abs(single.y - entire.y) > 5 && !confirm) tap(entire);
    else if (entire && !confirm) tap(entire);
    else if (confirm) {
      tap(confirm);
      await sleep(1_500);
      return !screenTexts().some(({ text }) => /^(Start|Start now|Share screen|Next)$/i.test(text));
    } else log("na tela:", texts.map(({ text }) => text).filter(Boolean).join(" | ").slice(0, 300));
    await sleep(800);
    return false;
  }, 60_000);
}

/** Cor média do vídeo recebido e as contagens do decodificador. */
const readVideo = (page) =>
  page.evaluate(async () => {
    const video = [...document.querySelectorAll("video")].find((item) => item.videoWidth > 0);
    if (!video) return null;
    const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
    const context = canvas.getContext("2d");
    context.drawImage(video, 0, 0, 1, 1);
    let inbound = {};
    for (const connection of window.__pcs) {
      (await connection.getStats()).forEach((item) => {
        if (item.type === "inbound-rtp" && item.kind === "video") inbound = item;
      });
    }
    return {
      size: `${video.videoWidth}x${video.videoHeight}`,
      color: [...context.getImageData(0, 0, 1, 1).data].slice(0, 3),
      frames: inbound.framesDecoded ?? 0,
      lost: inbound.packetsLost ?? 0,
      stereo: window.__pcs.some((item) => item.remoteDescription?.sdp.includes("stereo=1")),
    };
  });

adb("install", "-r", "-g", apk);
for (const port of [1420, 3001]) adb("reverse", `tcp:${port}`, `tcp:${port}`);
adb("logcat", "-c");
adb("shell", "am", "start", "-W", "-n", `${PACKAGE}/com.telinha.android.MainActivity`);

const browser = await chromium.launch({
  channel: "chrome",
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--disable-features=WebRtcHideLocalIpsWithMdns,LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests",
  ],
});
let phone;
let viewer;
try {
  const socket = await until("WebView do app", () =>
    /@(webview_devtools_remote_\d+)/.exec(adb("shell", "cat", "/proc/net/unix"))?.[1]);
  adb("forward", "tcp:9333", `localabstract:${socket}`);
  phone = await chromium.connectOverCDP("http://127.0.0.1:9333");
  const room = await until("página do app", () => phone.contexts()[0]?.pages()[0]);
  log("WebView", await room.evaluate(() => navigator.userAgent));
  if (!(await room.evaluate(() => "TelinhaAndroid" in window))) throw new Error("A ponte não chegou à página");

  await room.getByPlaceholder("Como você quer aparecer").fill("Celular");
  await room.getByRole("button", { name: "Criar sala" }).click();
  const code = (await room.getByTestId("room-code").textContent()).trim();
  log("sala", code);
  phoneShot("1-sala");

  const start = async () => {
    await room.getByRole("button", { name: "Compartilhar tela" }).click();
    await room.getByRole("button", { name: "Compartilhar", exact: true }).click();
  };
  await room.getByRole("button", { name: "Compartilhar tela" }).click();
  await room.getByRole("button", { name: "Compartilhar", exact: true }).waitFor();
  phoneShot("2-qualidade");
  await room.getByRole("button", { name: "Cancelar" }).click();

  // Recusar a permissão só devolve a pessoa ao diálogo, sem erro.
  await start();
  await sleep(3_000);
  phoneShot("3-permissao");
  adb("shell", "input", "keyevent", "BACK");
  await sleep(1_500);
  if (await room.getByRole("alert").count()) throw new Error("Recusar a permissão mostrou um erro");
  await room.getByRole("button", { name: "Compartilhar", exact: true }).click();
  await acceptCapture();
  await room.getByRole("button", { name: /Parar (minha )?transmissão/ }).waitFor();
  phoneShot("4-no-ar");

  viewer = await browser.newPage();
  await viewer.addInitScript(() => {
    window.__pcs = [];
    const Native = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Native {
      constructor(...args) {
        super(...args);
        window.__pcs.push(this);
      }
    };
  });
  await viewer.goto("http://127.0.0.1:1420");
  await viewer.getByPlaceholder("Como você quer aparecer").fill("Bia");
  await viewer.getByRole("textbox", { name: "Código ou link do convite" }).fill(code);
  await viewer.getByRole("button", { name: "Entrar na sala" }).click();
  const pin = viewer.getByRole("button", { name: "Fixar a lista de pessoas na lateral" });
  await sleep(1_500);
  if (await pin.count()) await pin.click();
  await viewer.getByTestId("participant").filter({ hasText: "Celular" }).getByRole("button", { name: "Assistir" }).click();

  // O Telinha é escuro; as configurações do Android, claras. A cor prova que a live acompanha.
  const inApp = await until("imagem no computador", () => readVideo(viewer));
  log("dentro do app", JSON.stringify(inApp));
  adb("shell", "cmd", "uimode", "night", "no");
  adb("shell", "am", "start", "-W", "-a", "android.settings.SETTINGS");
  await sleep(5_000);
  const outside = await readVideo(viewer);
  log("em outro aplicativo", JSON.stringify(outside));
  phoneShot("5-outro-app");
  await viewer.screenshot({ path: `${OUT}/6-quem-assiste.png` });
  const light = (sample) => sample.color.reduce((total, part) => total + part, 0) / 3;
  if (light(outside) < light(inApp) + 40) throw new Error("A live não acompanhou a troca de aplicativo");

  // Tela parada: os quadros continuam, para quem entrar agora não ver nada preto.
  await sleep(4_000);
  const still = await readVideo(viewer);
  log("tela parada", JSON.stringify(still));
  if (still.frames - outside.frames < 8) throw new Error("A tela parada deixou de mandar quadros");

  adb("shell", "settings", "put", "system", "accelerometer_rotation", "0");
  adb("shell", "settings", "put", "system", "user_rotation", "1");
  const turned = await until("imagem deitada", async () => {
    const sample = await readVideo(viewer);
    const [width, height] = sample.size.split("x").map(Number);
    return width > height && sample;
  });
  log("celular deitado", JSON.stringify(turned));
  await viewer.screenshot({ path: `${OUT}/7-deitado.png` });
  adb("shell", "settings", "put", "system", "user_rotation", "0");

  adb("shell", "am", "start", "-W", "-n", `${PACKAGE}/com.telinha.android.MainActivity`);
  await room.getByRole("button", { name: /Parar (minha )?transmissão/ }).click();
  await room.getByRole("button", { name: "Compartilhar tela" }).waitFor();
  await until("serviço encerrado", () => !adb("shell", "dumpsys", "activity", "services", PACKAGE).includes("ShareService"));
  log("tudo certo");
} catch (error) {
  console.error("[android] FALHOU:", error);
  await viewer?.screenshot({ path: `${OUT}/falha-computador.png` }).catch(() => undefined);
  process.exitCode = 1;
} finally {
  phoneShot("fim");
  writeFileSync(`${OUT}/logcat.txt`, adb("logcat", "-d"));
  await phone?.close().catch(() => undefined);
  await browser.close();
}
process.exit();
