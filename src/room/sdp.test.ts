import { describe, expect, it } from "vitest";
import { withStartBitrate, withStereoAudio } from "./sdp";

const SDP = [
  "v=0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "a=rtpmap:111 opus/48000/2",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "m=video 9 UDP/TLS/RTP/SAVPF 96 97 102",
  "a=rtpmap:96 VP8/90000",
  "a=rtpmap:97 rtx/90000",
  "a=fmtp:97 apt=96",
  "a=rtpmap:102 H264/90000",
  "a=fmtp:102 packetization-mode=1",
  "",
].join("\r\n");

describe("sdp", () => {
  it("põe a taxa inicial em cada codec de vídeo, e não na retransmissão", () => {
    const lines = withStartBitrate(SDP, 4000).split("\r\n");
    expect(lines).toContain("a=fmtp:96 x-google-start-bitrate=4000");
    expect(lines).toContain("a=fmtp:102 packetization-mode=1;x-google-start-bitrate=4000");
    expect(lines).toContain("a=fmtp:97 apt=96");
    expect(lines).toContain("a=fmtp:111 minptime=10;useinbandfec=1");
  });

  it("pede estéreo só no Opus", () => {
    const lines = withStereoAudio(SDP).split("\r\n");
    expect(lines.filter((line) => line.includes("stereo=1"))).toEqual([
      "a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000",
    ]);
  });

  it("aplicar duas vezes não repete nada", () => {
    const once = withStereoAudio(withStartBitrate(SDP, 4000));
    expect(withStereoAudio(withStartBitrate(once, 4000))).toBe(once);
  });
});
