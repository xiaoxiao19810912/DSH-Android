package io.github.jackwener.dsh.feature.conversation

import android.content.Context

/**
 * Persisted size preference for the virtual-screen PiP ([AgentPip]).
 *
 * This is a global user preference, not a per-display/session one: the virtual display id changes
 * every time the screen opens, while the user expects their chosen window size to stick across
 * conversations, Activity restarts and process death. Keys are versioned so a later format change
 * can migrate instead of misreading old values.
 */
object AgentPipPrefs {
    const val FILE = "agent_pip"
    const val KEY_WIDTH_V1 = "v1_width_dp"
    const val KEY_MAXIMIZED_V1 = "v1_maximized"

    data class State(
        val widthDp: Float = AgentPipSizing.DEFAULT_WIDTH_DP,
        val maximized: Boolean = false,
    )

    fun read(context: Context): State {
        val prefs = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
        val hasWidth = prefs.contains(KEY_WIDTH_V1)
        val stored = if (hasWidth) prefs.getFloat(KEY_WIDTH_V1, AgentPipSizing.DEFAULT_WIDTH_DP) else AgentPipSizing.DEFAULT_WIDTH_DP
        val width = AgentPipSizing.sanitizeWidth(stored)
        // A corrupt or out-of-range stored value is clamped and written back, so what is stored
        // always agrees with what is shown.
        if (hasWidth && width != stored) prefs.edit().putFloat(KEY_WIDTH_V1, width).apply()
        return State(width, prefs.getBoolean(KEY_MAXIMIZED_V1, false))
    }

    fun write(context: Context, widthDp: Float, maximized: Boolean) {
        context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
            .putFloat(KEY_WIDTH_V1, AgentPipSizing.sanitizeWidth(widthDp))
            .putBoolean(KEY_MAXIMIZED_V1, maximized)
            .apply()
    }
}
