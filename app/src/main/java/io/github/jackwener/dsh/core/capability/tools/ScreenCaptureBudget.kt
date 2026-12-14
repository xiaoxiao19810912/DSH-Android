package io.github.jackwener.dsh.core.capability.tools

import java.security.MessageDigest

/** What a screen_capture request should do after the image was taken and hashed. */
internal enum class CaptureDecision { Send, Duplicate, LimitReached }

/**
 * Per-conversation/display screenshot budget. In the 2026-12-15 斗地主 run the model sent 14
 * screen_capture images in 2.87 minutes (plus OCR frames) while a turn timer ran out; long
 * screenshot chains are expensive and slow. This caps images per turn and suppresses an identical
 * image repeated inside the same turn (a new turn resets both).
 *
 * The turn key is SessionLive.runStartedAt; null (a rule/step call without a turn) is treated as
 * one continuous turn. Not thread-safe; ScreenTools owns one instance per conversation/display.
 */
internal class ScreenCaptureBudget(private val maxPerTurn: Int = 3) {
    private var turn: Long? = null
    private var count = 0
    private var lastHash: String? = null

    fun decide(turnKey: Long?, imageHash: String): CaptureDecision {
        if (turnKey != null && turnKey != turn) {
            turn = turnKey
            count = 0
            lastHash = null
        }
        if (imageHash == lastHash) return CaptureDecision.Duplicate
        if (count >= maxPerTurn) return CaptureDecision.LimitReached
        count += 1
        lastHash = imageHash
        return CaptureDecision.Send
    }
}

/** SHA-256 of the encoded image, used only to recognise an identical repeated capture. */
internal fun captureHash(bytes: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

/** A screen-pixel crop for screen_capture; null means the whole screen. */
internal data class CaptureCrop(val x: Int, val y: Int, val width: Int, val height: Int)

/**
 * Resolves optional x/y/width/height for screen_capture, clamping to the screen. Any omitted size
 * runs to the screen edge; omitted x/y start at 0. Null = no crop. Keeps game-board captures small
 * (2026-12-15 斗地主: full-screen images were mostly empty margins).
 */
internal fun captureCrop(screenWidth: Int, screenHeight: Int, x: Int?, y: Int?, width: Int?, height: Int?): CaptureCrop? {
    if (x == null && y == null && width == null && height == null) return null
    if (screenWidth <= 0 || screenHeight <= 0) return null
    val cx = (x ?: 0).coerceIn(0, screenWidth - 1)
    val cy = (y ?: 0).coerceIn(0, screenHeight - 1)
    val cw = (width ?: (screenWidth - cx)).coerceIn(1, screenWidth - cx)
    val ch = (height ?: (screenHeight - cy)).coerceIn(1, screenHeight - cy)
    return CaptureCrop(cx, cy, cw, ch)
}
