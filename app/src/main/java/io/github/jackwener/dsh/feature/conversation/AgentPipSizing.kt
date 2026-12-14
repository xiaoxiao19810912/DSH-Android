package io.github.jackwener.dsh.feature.conversation

import kotlin.math.min

/**
 * Pure size/layout rules for the conversation's virtual-screen PiP ([AgentPip]).
 *
 * Width is the user's handle: the preview height follows the live frame's aspect ratio (a portrait
 * virtual screen is ~0.46), and the whole window is fitted into the conversation area. Keeping the
 * arithmetic free of Compose and Android lets the boundaries be unit-tested directly.
 */
object AgentPipSizing {
    const val DEFAULT_ASPECT = 0.46f
    const val MIN_ASPECT = 0.25f
    const val MAX_ASPECT = 4f

    /** The historical fixed width; also what the reset actions restore. */
    const val DEFAULT_WIDTH_DP = 156f
    const val MIN_WIDTH_DP = 104f
    const val MAX_WIDTH_DP = 300f

    /** Horizontal breathing room from the conversation edges when fitting a size. */
    const val EDGE_MARGIN_DP = 8f

    /**
     * Non-preview chrome: drag header (40 dp), status row, resize handle (24 dp) and, in Manual
     * mode, the input/action block. The UI measures the real heights; these values are only the
     * first-frame fallbacks and the lower-bound estimates used before a measurement exists.
     */
    const val HEADER_HEIGHT_DP = 40f
    const val STATUS_HEIGHT_DP = 40f
    const val HANDLE_HEIGHT_DP = 24f
    const val MANUAL_EXTRA_HEIGHT_DP = 96f

    /**
     * Fixed part of the Manual action row when it shows labels: column padding (12) + 输入 pill
     * chrome (27) + gaps (12) + mic (28) + 返回 pill chrome (27). The two label text widths are
     * measured at runtime, so the labelled row fits in every shipped language and font scale.
     */
    const val ACTIONS_CHROME_DP = 106f

    data class Size(val widthDp: Float, val previewHeightDp: Float, val maxWidthDp: Float)

    data class Position(val x: Float, val y: Float)

    /** Valid width range; non-finite / out-of-range stored values fall back or clamp. */
    fun sanitizeWidth(widthDp: Float): Float =
        if (widthDp.isFinite()) widthDp.coerceIn(MIN_WIDTH_DP, MAX_WIDTH_DP) else DEFAULT_WIDTH_DP

    /** Frame aspect (width / height); falls back to [DEFAULT_ASPECT] until the first frame arrives. */
    fun aspectOf(frameWidth: Int, frameHeight: Int): Float =
        if (frameWidth > 0 && frameHeight > 0) clampAspect(frameWidth.toFloat() / frameHeight.toFloat()) else DEFAULT_ASPECT

    fun clampAspect(aspect: Float): Float =
        if (aspect.isFinite() && aspect > 0f) aspect.coerceIn(MIN_ASPECT, MAX_ASPECT) else DEFAULT_ASPECT

    /** Header + status + handle + (when manual) composer/actions, using estimates until measured. */
    fun chromeHeight(headerDp: Float, statusDp: Float, handleDp: Float, manualExtraDp: Float, manual: Boolean): Float =
        (if (headerDp > 0f) headerDp else HEADER_HEIGHT_DP) +
            (if (statusDp > 0f) statusDp else STATUS_HEIGHT_DP) +
            (if (handleDp > 0f) handleDp else HANDLE_HEIGHT_DP) +
            if (manual) (if (manualExtraDp > 0f) manualExtraDp else MANUAL_EXTRA_HEIGHT_DP) else 0f

    /**
     * Largest width the window may take in [availableWidthDp] × [availableHeightDp] while keeping
     * the frame aspect and leaving room for [chromeDp]. Horizontal fitting keeps [edgeMarginDp] on
     * both sides so the window never touches the conversation edges.
     *
     * In a container too short to hold even [MIN_WIDTH_DP] (e.g. landscape, where the conversation
     * area is far shorter than the phone is wide), the width floors at the minimum usable window
     * instead of shrinking into an unclickable strip: the controls stay reachable and the window
     * may then be taller than the area. Every normal/portrait area is fitted exactly.
     */
    fun maxWidth(
        aspect: Float,
        availableWidthDp: Float,
        availableHeightDp: Float,
        chromeDp: Float,
        edgeMarginDp: Float = EDGE_MARGIN_DP,
    ): Float {
        val ratio = clampAspect(aspect)
        val usableWidth = (availableWidthDp - 2f * edgeMarginDp.coerceAtLeast(0f)).coerceAtLeast(1f)
        val byWidth = min(MAX_WIDTH_DP, usableWidth)
        val roomForPreview = (availableHeightDp - chromeDp.coerceAtLeast(0f)).coerceAtLeast(0f)
        val byHeight = roomForPreview * ratio
        return if (byHeight >= MIN_WIDTH_DP) min(byWidth, byHeight) else min(byWidth, MIN_WIDTH_DP)
    }

    /**
     * Resolve the width shown on screen. [maximized] asks for the largest width that fits;
     * otherwise [widthDp] is the user's preferred width, fitted into the current area.
     */
    fun layout(
        widthDp: Float,
        maximized: Boolean,
        aspect: Float,
        availableWidthDp: Float,
        availableHeightDp: Float,
        chromeDp: Float,
        edgeMarginDp: Float = EDGE_MARGIN_DP,
    ): Size {
        val ratio = clampAspect(aspect)
        val maxW = maxWidth(ratio, availableWidthDp, availableHeightDp, chromeDp, edgeMarginDp)
        val floor = min(MIN_WIDTH_DP, maxW)
        val wanted = if (maximized) maxW else sanitizeWidth(widthDp)
        val width = wanted.coerceIn(floor, maxW)
        return Size(
            widthDp = width,
            previewHeightDp = width / ratio,
            maxWidthDp = maxW,
        )
    }

    /**
     * Whether the Manual action row (输入 / mic / 返回) still fits with its text labels at
     * [widthDp]. When it does not, the row switches to icon-only buttons so nothing is clipped or
     * unclickable. Label widths come from measuring the localized strings, so English/Russian and
     * large font scales switch earlier than Chinese.
     */
    fun actionsFitLabelled(widthDp: Float, typeLabelWidthDp: Float, backLabelWidthDp: Float): Boolean =
        widthDp >= ACTIONS_CHROME_DP + typeLabelWidthDp.coerceAtLeast(0f) + backLabelWidthDp.coerceAtLeast(0f)

    /**
     * Restoring from the maximized state returns to the user's preferred width, except when that
     * preference was already (at least) the largest card this screen allows: then "restore" means
     * the default width, so the toggle can always shrink a maxed-out window.
     */
    fun atMaxWidth(widthDp: Float, maxWidthDp: Float): Boolean = sanitizeWidth(widthDp) >= maxWidthDp - 0.5f

    fun restoredWidth(preferredWidthDp: Float, currentMaxWidthDp: Float): Float {
        val preferred = sanitizeWidth(preferredWidthDp)
        return if (atMaxWidth(preferred, currentMaxWidthDp)) DEFAULT_WIDTH_DP else preferred
    }

    /** Keep the window inside its parent: x ∈ [-(parent-width), 0], y ∈ [0, parent-height]. */
    fun clampPosition(position: Position, windowWidth: Float, windowHeight: Float, parentWidth: Float, parentHeight: Float): Position {
        val minX = (windowWidth - parentWidth).coerceAtMost(0f)
        val maxY = (parentHeight - windowHeight).coerceAtLeast(0f)
        return Position(position.x.coerceIn(minX, 0f), position.y.coerceIn(0f, maxY))
    }

    /**
     * Width after dragging the bottom resize grip by ([dxPx], [dyPx]) pixels.
     *
     * The window is anchored at the top-right corner of the conversation area, so the grip pulls
     * the window's movable edges: dragging left grows (the left edge follows the finger 1:1),
     * dragging down grows (the bottom edge follows the finger 1:1, height = width / aspect), and
     * dragging right/up shrinks. The result is clamped to [MIN_WIDTH_DP]..[MAX_WIDTH_DP].
     */
    fun resizedWidth(startWidthDp: Float, dxPx: Float, dyPx: Float, aspect: Float, density: Float = 1f): Float {
        val ratio = clampAspect(aspect)
        val deltaDp = (-dxPx + dyPx * ratio) / density.coerceAtLeast(0.01f)
        return sanitizeWidth(startWidthDp + deltaDp)
    }

    /**
     * Width to store after an explicit resize: fitted into the area currently on screen, so the
     * persisted preference is what the user actually saw. A preference that conflicts with a later
     * (smaller/landscape) area is fitted when displayed without destroying the preference.
     */
    fun resizedToFit(
        startWidthDp: Float,
        dxPx: Float,
        dyPx: Float,
        aspect: Float,
        density: Float,
        availableWidthDp: Float,
        availableHeightDp: Float,
        chromeDp: Float,
        edgeMarginDp: Float = EDGE_MARGIN_DP,
    ): Float {
        val ratio = clampAspect(aspect)
        val maxW = maxWidth(ratio, availableWidthDp, availableHeightDp, chromeDp, edgeMarginDp)
        val floor = min(MIN_WIDTH_DP, maxW)
        return resizedWidth(startWidthDp, dxPx, dyPx, ratio, density).coerceIn(floor, maxW)
    }
}
