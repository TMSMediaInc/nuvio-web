package com.nuvio.app.web

import kotlin.js.JsString

internal fun nowMs(): Long = dateNow().toLong()
private fun dateNow(): Double = js("Date.now()")

/** A phone-sized touch screen: decides between the touch and the desktop variants of the shared UI. */
internal val isPhone: Boolean = detectPhone()
private fun detectPhone(): Boolean =
    js("(matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) <= 700)")

internal val userAgent: String = navigatorUserAgent()
private fun navigatorUserAgent(): String = js("navigator.userAgent")

internal fun deviceLanguage(): String = js("(navigator.language || 'en')")
private fun runtimeConfig(key: String): String? = js("((globalThis.__NUVIO_CONFIG || {})[key] || null)")
actual fun webConfig(key: String): String? = runtimeConfig(key)

/** The local calendar date as yyyy-MM-dd. */
internal fun localIsoDate(epochMs: Double): String =
    js("(() => { const d = new Date(epochMs), p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); })()")

/** NaN when the text is not a date; a date-time without a zone is read as local time. */
internal fun parseDateMs(value: String): Double = js("Date.parse(value)")
internal fun timezoneOffsetMs(epochMs: Double): Double = js("(-new Date(epochMs).getTimezoneOffset() * 60000)")

internal fun formatIntl(epochMs: Double, locale: String, options: String): String =
    js("(() => { const o = JSON.parse(options), d = new Date(epochMs); try { return new Intl.DateTimeFormat(locale || undefined, o).format(d); } catch (e) { return new Intl.DateTimeFormat(undefined, o).format(d); } })()")

internal fun weekStart(locale: String): Int =
    js("(() => { try { const l = new Intl.Locale(locale); return ((l.getWeekInfo ? l.getWeekInfo() : l.weekInfo) || { firstDay: 1 }).firstDay; } catch (e) { return 1; } })()")

internal fun decimalSeparator(locale: String): String =
    js("(() => { try { return (1.5).toLocaleString(locale).charAt(1) || '.'; } catch (e) { return '.'; } })()")

internal fun normalizeText(value: String, form: String): String = js("value.normalize(form)")
internal fun isLatin(value: String): Boolean = js("/\\p{Script=Latin}/u.test(value)")
internal fun hardwareThreads(): Int = js("(navigator.hardwareConcurrency || 4)")
internal fun randomByte(): Int = js("crypto.getRandomValues(new Uint8Array(1))[0]")
internal fun reloadPage(): Unit = js("location.reload()")
internal fun openTab(url: String): Unit = js("{ window.open(url, '_blank', 'noopener'); }")

/** The language is fixed when the page loads (index.html applies it), so a change reloads the page. */
internal fun setAppLanguage(tag: String?): Unit =
    js("{ const old = localStorage.getItem('nuvio.language'); if ((old || '') !== (tag || '')) { if (tag) localStorage.setItem('nuvio.language', tag); else localStorage.removeItem('nuvio.language'); if (globalThis.__nuvioStarted) location.reload(); } }")

internal fun devicePixelRatio(): Double = js("(globalThis.devicePixelRatio || 1)")
