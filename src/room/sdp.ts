const MEDIA_CODEC = /^(?!rtx|red|ulpfec|flexfec)[a-z0-9-]+\/90000/i;

/** Acrescenta parâmetros à linha `fmtp` de cada codec escolhido, criando a linha se faltar. */
function extendFmtp(sdp: string, codec: RegExp, parameters: string, present: RegExp): string {
  const newline = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(newline);
  const wanted = new Set<string>();
  const described = new Set<string>();
  for (const line of lines) {
    const map = /^a=rtpmap:(\d+) (.+)$/.exec(line);
    if (map && codec.test(map[2]!)) wanted.add(map[1]!);
    const fmtp = /^a=fmtp:(\d+) /.exec(line);
    if (fmtp) described.add(fmtp[1]!);
  }
  return lines
    .flatMap((line) => {
      const fmtp = /^a=fmtp:(\d+) /.exec(line);
      if (fmtp && wanted.has(fmtp[1]!)) return present.test(line) ? [line] : [`${line};${parameters}`];
      const map = /^a=rtpmap:(\d+) /.exec(line);
      if (map && wanted.has(map[1]!) && !described.has(map[1]!)) {
        return [line, `a=fmtp:${map[1]} ${parameters}`];
      }
      return [line];
    })
    .join(newline);
}

/**
 * Sem isto o Chromium começa em 300 kbit/s: a live abre em 360p ou 540p e leva muito tempo para
 * subir. Vai na descrição remota de quem transmite; a estimativa de banda ajusta a partir daí.
 */
export function withStartBitrate(sdp: string, kbps: number): string {
  return extendFmtp(sdp, MEDIA_CODEC, `x-google-start-bitrate=${kbps}`, /x-google-start-bitrate/);
}

/** O Opus sai em mono se quem recebe não pedir estéreo, e o som do computador é estéreo. */
export function withStereoAudio(sdp: string): string {
  return extendFmtp(sdp, /^opus\/48000/i, "stereo=1;sprop-stereo=1;maxaveragebitrate=192000", /stereo=1/);
}
