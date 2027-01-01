package com.telinha.android

/** O Opus sai em mono se a oferta não pedir estéreo (a mesma regra do app de Windows). */
fun withStereoAudio(sdp: String): String {
    val payload = Regex("a=rtpmap:(\\d+) opus/48000", RegexOption.IGNORE_CASE).find(sdp)?.groupValues?.get(1)
        ?: return sdp
    return Regex("a=fmtp:$payload [^\\r\\n]*").replace(sdp) { line ->
        if ("stereo=1" in line.value) line.value
        else "${line.value};stereo=1;sprop-stereo=1;maxaveragebitrate=192000"
    }
}
