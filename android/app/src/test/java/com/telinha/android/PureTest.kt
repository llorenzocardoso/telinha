package com.telinha.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PureTest {
    @Test
    fun limitAppliesToTheShortSide() {
        assertEquals(CaptureSize(1080, 2400), captureSize(1440, 3200, 1080))
        assertEquals(CaptureSize(2400, 1080), captureSize(3200, 1440, 1080))
    }

    @Test
    fun neverUpscalesAndKeepsEvenSizes() {
        assertEquals(CaptureSize(1080, 2400), captureSize(1080, 2400, 1440))
        assertEquals(CaptureSize(1080, 2340), captureSize(1081, 2341, 0))
    }

    @Test
    fun opusBecomesStereoOnce() {
        val sdp = "a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10\r\na=rtpmap:96 VP8/90000\r\n"
        val stereo = withStereoAudio(sdp)
        assertTrue(stereo.contains("a=fmtp:111 minptime=10;stereo=1;sprop-stereo=1;maxaveragebitrate=192000\r\n"))
        assertEquals(stereo, withStereoAudio(stereo))
    }
}
