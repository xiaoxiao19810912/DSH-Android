package io.github.jackwener.dsh.feature.settings

import android.app.Application
import android.provider.Settings
import androidx.test.core.app.ApplicationProvider
import io.github.jackwener.dsh.service.DshAccessibilityService
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.SQLiteMode

/** The Settings app stores the short component form; a11y gating must still see DSH as enabled. */
@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [36])
@GraphicsMode(GraphicsMode.Mode.LEGACY)
@Suppress("DEPRECATION") @SQLiteMode(SQLiteMode.Mode.LEGACY)
class PermissionCatalogTest {
    private val app: Application = ApplicationProvider.getApplicationContext()

    private fun setList(value: String?) {
        Settings.Secure.putString(app.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, value)
    }

    @Test fun `enabled list matches short and full component forms`() {
        val pkg = app.packageName
        val cls = DshAccessibilityService::class.java.name
        val shortCls = cls.removePrefix(pkg)
        setList("com.wangzan101.mika/.a11y.MikaAccessibilityService:$pkg/$shortCls")
        assertTrue(PermissionCatalog.a11yEnabled(app))
        setList("com.wangzan101.mika/.a11y.MikaAccessibilityService:$pkg/$cls")
        assertTrue(PermissionCatalog.a11yEnabled(app))
    }

    @Test fun `enabled list rejects other services, prefixes and missing values`() {
        setList("com.wangzan101.mika/.a11y.MikaAccessibilityService")
        assertFalse(PermissionCatalog.a11yEnabled(app))
        setList("io.github.jackwener.dsh.other/.service.DshAccessibilityService")
        assertFalse(PermissionCatalog.a11yEnabled(app))
        setList(null)
        assertFalse(PermissionCatalog.a11yEnabled(app))
    }
}
