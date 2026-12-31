@file:Suppress("PackageDirectoryMismatch", "INVISIBLE_MEMBER", "INVISIBLE_REFERENCE")

package kotlinx.coroutines

import kotlin.coroutines.CoroutineContext

/** Browser stand-ins for the JVM/native-only coroutine names the shared code uses. */
val Dispatchers.IO: CoroutineDispatcher get() = Default

private class LocalLoop : CoroutineDispatcher() {
    val queue = ArrayDeque<Runnable>()
    override fun dispatch(context: CoroutineContext, block: Runnable) { queue.addLast(block) }
}

/**
 * A browser cannot block. The shared code only blocks to read UI strings, which are all loaded before
 * the app starts (see Main.kt), so the block finishes on this local loop. Anything else is an error.
 */
@OptIn(ExperimentalCoroutinesApi::class)
fun <T> runBlocking(context: CoroutineContext = kotlin.coroutines.EmptyCoroutineContext, block: suspend CoroutineScope.() -> T): T {
    val loop = LocalLoop()
    val result = CoroutineScope(context + loop + SupervisorJob()).async(start = CoroutineStart.UNDISPATCHED, block = block)
    while (!result.isCompleted) {
        val next = loop.queue.removeFirstOrNull() ?: run {
            result.cancel()
            throw IllegalStateException("runBlocking would block the browser")
        }
        next.run()
    }
    return result.getCompleted()
}
