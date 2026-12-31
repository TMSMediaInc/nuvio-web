package com.nuvio.app.core.format

import com.nuvio.app.web.deviceLanguage
import com.nuvio.app.web.formatIntl
import com.nuvio.app.web.parseDateMs
import com.nuvio.app.web.weekStart

private fun dayMs(isoDate: String): Double =
    parseDateMs("${isoDate}T12:00:00").also { require(!it.isNaN()) { "Invalid date $isoDate" } }

internal actual fun formatDateSkeleton(isoDate: String, localeTag: String, skeleton: String): String {
    val options = buildList {
        if ('E' in skeleton) add("\"weekday\":\"" + (if (skeleton.count { it == 'E' } >= 4) "long" else "short") + "\"")
        if ('y' in skeleton) add("\"year\":\"numeric\"")
        when (skeleton.count { it == 'M' }) {
            0 -> Unit
            1 -> add("\"month\":\"numeric\"")
            2 -> add("\"month\":\"2-digit\"")
            3 -> add("\"month\":\"short\"")
            else -> add("\"month\":\"long\"")
        }
        if ('d' in skeleton) add("\"day\":\"numeric\"")
    }
    return formatIntl(dayMs(isoDate), localeTag, options.joinToString(",", "{", "}"))
}

internal actual fun firstDayOfWeek(): Int = weekStart(deviceLanguage())

actual fun formatLocalDateTime(epochMs: Long): String =
    formatIntl(epochMs.toDouble(), deviceLanguage(), """{"dateStyle":"short","timeStyle":"short"}""")

actual fun formatLocalTime(epochMs: Long): String =
    formatIntl(epochMs.toDouble(), deviceLanguage(), """{"timeStyle":"short"}""")

internal actual fun formatCalendarDate(
    isoDate: String,
    localeTag: String,
    includeYear: Boolean,
    abbreviatedMonth: Boolean,
): String {
    val ms = dayMs(isoDate)
    val month = formatIntl(ms, localeTag, if (abbreviatedMonth) """{"month":"short"}""" else """{"month":"long"}""")
    val day = isoDate.substring(8, 10).toInt()
    return if (includeYear) "$day $month ${isoDate.substring(0, 4)}" else "$day $month"
}
