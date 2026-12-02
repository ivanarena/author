package com.author.ui.theme

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.TweenSpec
import androidx.compose.animation.core.tween
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import com.author.R

internal object AppMotion {
  const val Fast = 360
  const val Medium = 560
  const val Slow = 760
  val Smooth = CubicBezierEasing(0.2f, 0f, 0f, 1f)
}

internal fun <T> appTween(durationMillis: Int): TweenSpec<T> =
  tween(durationMillis = durationMillis, easing = AppMotion.Smooth)

@OptIn(ExperimentalTextApi::class)
private fun variableFontFamily(resId: Int): FontFamily =
  FontFamily(
    Font(
      resId = resId,
      weight = FontWeight.Normal,
      variationSettings = FontVariation.Settings(FontVariation.weight(400)),
    ),
    Font(
      resId = resId,
      weight = FontWeight.Medium,
      variationSettings = FontVariation.Settings(FontVariation.weight(500)),
    ),
    Font(
      resId = resId,
      weight = FontWeight.SemiBold,
      variationSettings = FontVariation.Settings(FontVariation.weight(600)),
    ),
    Font(
      resId = resId,
      weight = FontWeight.Bold,
      variationSettings = FontVariation.Settings(FontVariation.weight(700)),
    ),
    Font(
      resId = resId,
      weight = FontWeight.ExtraBold,
      variationSettings = FontVariation.Settings(FontVariation.weight(800)),
    ),
  )

internal val DmSansFontFamily = variableFontFamily(R.font.dm_sans_variable)
internal val NewsreaderFontFamily = variableFontFamily(R.font.newsreader_variable)
internal val AppFontFamily = DmSansFontFamily

internal val LocalAppFontFamily = staticCompositionLocalOf { AppFontFamily }

internal data class FontChoice(val value: String, val label: String)

internal val FontChoices =
  listOf(
    FontChoice("dm-sans", "DM Sans"),
    FontChoice("newsreader", "Newsreader"),
    FontChoice("system-sans", "System Sans"),
    FontChoice("system-serif", "System Serif"),
    FontChoice("mono", "Mono"),
  )

internal data class ThemeChoice(val value: String, val label: String)

internal val ThemeChoices =
  listOf(
    ThemeChoice("system", "Auto"),
    ThemeChoice("light", "Light"),
    ThemeChoice("light-mint", "Light mint"),
    ThemeChoice("light-rose", "Light rose"),
    ThemeChoice("light-lavender", "Light lavender"),
    ThemeChoice("dark", "Dark"),
    ThemeChoice("dark-mint", "Dark mint"),
    ThemeChoice("dark-rose", "Dark rose"),
    ThemeChoice("dark-lavender", "Dark lavender"),
  )

private val BaseTypography = Typography()
private val SquareCornerShape = RoundedCornerShape(0.dp)
private val AppShapes =
  Shapes(
    extraSmall = SquareCornerShape,
    small = SquareCornerShape,
    medium = SquareCornerShape,
    large = SquareCornerShape,
    extraLarge = SquareCornerShape,
  )

private fun typography(fontFamily: FontFamily) =
  Typography(
    displayLarge = BaseTypography.displayLarge.copy(fontFamily = fontFamily),
    displayMedium = BaseTypography.displayMedium.copy(fontFamily = fontFamily),
    displaySmall = BaseTypography.displaySmall.copy(fontFamily = fontFamily),
    headlineLarge = BaseTypography.headlineLarge.copy(fontFamily = fontFamily),
    headlineMedium = BaseTypography.headlineMedium.copy(fontFamily = fontFamily),
    headlineSmall = BaseTypography.headlineSmall.copy(fontFamily = fontFamily),
    titleLarge =
      BaseTypography.titleLarge.copy(
        fontFamily = fontFamily,
        fontSize = 20.sp,
        lineHeight = 26.sp,
        fontWeight = FontWeight.SemiBold,
      ),
    titleMedium =
      BaseTypography.titleMedium.copy(
        fontFamily = fontFamily,
        fontSize = 16.sp,
        lineHeight = 22.sp,
        fontWeight = FontWeight.SemiBold,
      ),
    titleSmall =
      BaseTypography.titleSmall.copy(
        fontFamily = fontFamily,
        fontSize = 14.sp,
        lineHeight = 20.sp,
        fontWeight = FontWeight.SemiBold,
      ),
    bodyLarge =
      BaseTypography.bodyLarge.copy(
        fontFamily = fontFamily,
        fontSize = 16.sp,
        fontWeight = FontWeight.Normal,
      ),
    bodyMedium =
      BaseTypography.bodyMedium.copy(
        fontFamily = fontFamily,
        fontSize = 14.sp,
        fontWeight = FontWeight.Normal,
      ),
    bodySmall =
      BaseTypography.bodySmall.copy(
        fontFamily = fontFamily,
        fontSize = 12.sp,
        fontWeight = FontWeight.Normal,
      ),
    labelLarge =
      BaseTypography.labelLarge.copy(
        fontFamily = fontFamily,
        fontSize = 14.sp,
        fontWeight = FontWeight.Medium,
      ),
    labelMedium =
      BaseTypography.labelMedium.copy(
        fontFamily = fontFamily,
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
      ),
    labelSmall = BaseTypography.labelSmall.copy(fontFamily = fontFamily, fontSize = 11.sp),
  )

private fun fontFamily(font: String): FontFamily =
  when (font) {
    "dm-sans" -> DmSansFontFamily
    "newsreader" -> NewsreaderFontFamily
    "system-sans" -> FontFamily.SansSerif
    "system-serif" -> FontFamily.Serif
    "mono" -> FontFamily.Monospace
    else -> AppFontFamily
  }

internal fun resolveThemeChoice(theme: String, systemDark: Boolean): String =
  if (theme == "system") {
    if (systemDark) "dark" else "light"
  } else {
    theme
  }

internal fun themeChoiceLabel(theme: String): String =
  ThemeChoices.find { it.value == theme }?.label ?: theme

@Composable
internal fun AppTheme(theme: String, font: String, content: @Composable () -> Unit) {
  val resolvedTheme = resolveThemeChoice(theme, isSystemInDarkTheme())
  val colors =
    if (resolvedTheme.startsWith("dark")) {
      darkColorScheme(
        primary =
          when (resolvedTheme) {
            "dark-mint" -> Color(0xFFA7D7B4)
            "dark-rose" -> Color(0xFFE7B1BC)
            "dark-lavender" -> Color(0xFFC8BEEF)
            else -> Color(0xFFF4F4F2)
          },
        onPrimary = Color(0xFF121212),
        primaryContainer = Color(0xFF303030),
        onPrimaryContainer = Color(0xFFF4F4F2),
        secondary = Color(0xFFBDBDB8),
        tertiary = Color(0xFFD0D0CB),
        outline = Color(0xFF4A4A4A),
        outlineVariant = Color(0xFF33363A),
        background =
          when (resolvedTheme) {
            "dark-mint" -> Color(0xFF111512)
            "dark-rose" -> Color(0xFF171213)
            "dark-lavender" -> Color(0xFF14131A)
            else -> Color(0xFF111111)
          },
        surface =
          when (resolvedTheme) {
            "dark-mint" -> Color(0xFF121814)
            "dark-rose" -> Color(0xFF1A1415)
            "dark-lavender" -> Color(0xFF171620)
            else -> Color(0xFF151515)
          },
        surfaceVariant =
          when (resolvedTheme) {
            "dark-mint" -> Color(0xFF141D17)
            "dark-rose" -> Color(0xFF211719)
            "dark-lavender" -> Color(0xFF1C1A28)
            else -> Color(0xFF202124)
          },
        onSurface = Color(0xFFF2F2F2),
        onSurfaceVariant = Color(0xFFC7C7C2),
      )
    } else {
      lightColorScheme(
        primary =
          when (resolvedTheme) {
            "light-mint" -> Color(0xFF527E5F)
            "light-rose" -> Color(0xFF985966)
            "light-lavender" -> Color(0xFF655B91)
            else -> Color(0xFF202020)
          },
        onPrimary = Color.White,
        primaryContainer =
          when (resolvedTheme) {
            "light-mint" -> Color(0xFFE3F0E6)
            "light-rose" -> Color(0xFFF6E4E8)
            "light-lavender" -> Color(0xFFECE8FA)
            else -> Color(0xFFE9E9E6)
          },
        onPrimaryContainer = Color(0xFF202020),
        secondary = Color(0xFF5F625E),
        tertiary = Color(0xFF4F4F4C),
        outline = Color(0xFFD9DAD7),
        outlineVariant = Color(0xFFE7E8E4),
        background =
          when (resolvedTheme) {
            "light-mint" -> Color(0xFFFBFDFB)
            "light-rose" -> Color(0xFFFFFAFA)
            "light-lavender" -> Color(0xFFFCFBFF)
            else -> Color(0xFFFCFCFA)
          },
        surface = Color.White,
        surfaceVariant =
          when (resolvedTheme) {
            "light-mint" -> Color(0xFFF6FBF7)
            "light-rose" -> Color(0xFFFFF6F7)
            "light-lavender" -> Color(0xFFF8F6FF)
            else -> Color(0xFFF1F2EE)
          },
        onSurface = Color(0xFF202020),
        onSurfaceVariant = Color(0xFF5E625C),
      )
    }

  val family = fontFamily(font)
  SystemBarAppearance(lightBars = !resolvedTheme.startsWith("dark"))
  CompositionLocalProvider(LocalAppFontFamily provides family) {
    MaterialTheme(
      colorScheme = colors,
      typography = typography(family),
      shapes = AppShapes,
      content = content,
    )
  }
}

/**
 * Edge-to-edge bars are transparent, so their icon colour must follow the app theme rather than the
 * device's light/dark setting; otherwise a dark app theme on a light device hides the clock.
 */
@Composable
private fun SystemBarAppearance(lightBars: Boolean) {
  val view = LocalView.current
  if (view.isInEditMode) return
  SideEffect {
    val window = view.context.findActivity()?.window ?: return@SideEffect
    WindowCompat.getInsetsController(window, view).apply {
      isAppearanceLightStatusBars = lightBars
      isAppearanceLightNavigationBars = lightBars
    }
  }
}

private tailrec fun Context.findActivity(): Activity? =
  when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
  }
