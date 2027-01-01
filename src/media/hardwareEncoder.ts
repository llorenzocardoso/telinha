/** O navegador codifica H.264 na placa de vídeo? Sem isso, o VP8 por software é mais garantido. */
export async function encodesH264InHardware(): Promise<boolean> {
  try {
    const info = await navigator.mediaCapabilities.encodingInfo({
      type: "webrtc",
      video: {
        contentType: "video/H264",
        width: 1920,
        height: 1080,
        bitrate: 10_000_000,
        framerate: 60,
      },
    });
    return info.supported && info.powerEfficient;
  } catch {
    return false;
  }
}
