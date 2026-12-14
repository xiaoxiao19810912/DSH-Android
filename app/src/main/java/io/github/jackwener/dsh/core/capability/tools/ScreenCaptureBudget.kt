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
