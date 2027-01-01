package com.telinha.android

data class CaptureSize(val width: Int, val height: Int)

/**
 * Tamanho enviado. O limite vale para o lado menor: "1080p" num celular em pé é 1080 de largura,
 * e não uma faixa de 486 x 1080. Os encoders pedem medidas pares. `limit` 0 mantém o original.
 */
fun captureSize(width: Int, height: Int, limit: Int): CaptureSize {
    val short = minOf(width, height)
    val scale = if (limit in 1 until short) limit.toDouble() / short else 1.0
    fun even(value: Int) = ((value * scale).toInt() / 2 * 2).coerceAtLeast(2)
    return CaptureSize(even(width), even(height))
}
