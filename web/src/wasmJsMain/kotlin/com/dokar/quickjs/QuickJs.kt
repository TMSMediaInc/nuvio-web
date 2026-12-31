package com.dokar.quickjs

import kotlin.coroutines.coroutineContext
import kotlin.js.JsAny
import kotlin.js.JsArray
import kotlin.js.Promise
import kotlin.js.toJsString
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.await
import kotlinx.coroutines.cancel
import kotlinx.coroutines.job
import kotlinx.coroutines.launch

/**
 * The part of quickjs-kt the plugin runtime uses, for the browser, where that library has no build. The
 * engine is the same QuickJS compiled to WebAssembly (web/vendor/quickjs.js).
 */
internal external interface JsEngine : JsAny {
    fun defineObject(name: String)
    fun evaluate(code: String, filename: String)
    fun close()
}

private fun newEngine(): Promise<JsEngine> = js("globalThis.nuvioQuickJs()")
private fun defineSync(engine: JsEngine, owner: String?, name: String, body: (JsArray<JsAny?>) -> JsAny?): Unit =
    js("engine.defineFunction(owner, name, body)")
private fun defineLater(engine: JsEngine, name: String, body: (JsArray<JsAny?>, JsAny) -> Unit): Unit =
    js("engine.defineAsync(name, body)")
private fun settle(callback: JsAny, value: JsAny?): Unit = js("{ callback(value); }")
private fun jsError(message: String): JsAny = js("new Error(message)")
private fun length(args: JsArray<JsAny?>): Int = js("args.length")
private fun item(args: JsArray<JsAny?>, index: Int): JsAny? = js("args[index]")
private fun typeOf(value: JsAny): String = js("typeof value")
private fun asString(value: JsAny): String = js("value")
private fun asNumber(value: JsAny): Double = js("value")
private fun asBoolean(value: JsAny): Boolean = js("value")
private fun fromNumber(value: Double): JsAny = js("value")
private fun fromBoolean(value: Boolean): JsAny = js("value")

private fun toKotlin(args: JsArray<JsAny?>): Array<Any?> = Array(length(args)) { index ->
    val value = item(args, index)
    when (value?.let(::typeOf)) {
        null -> null
        "boolean" -> asBoolean(value)
        // Whole numbers arrive as Long, as they do from quickjs-kt, so they print without ".0".
        "number" -> asNumber(value).let { if (it % 1.0 == 0.0 && it in -9e15..9e15) it.toLong() else it }
        else -> asString(value)
    }
}

private fun toJs(value: Any?): JsAny? = when (value) {
    null, Unit -> null
    is Boolean -> fromBoolean(value)
    is Number -> fromNumber(value.toDouble())
    else -> value.toString().toJsString()
}

internal class QuickJs(private val engine: JsEngine, private val scope: CoroutineScope) {
    fun compile(code: String, filename: String, asModule: Boolean): ByteArray = code.encodeToByteArray()

    @Suppress("UNCHECKED_CAST", "RedundantSuspendModifier")
    suspend fun <T> evaluate(code: String, filename: String = "main.js", asModule: Boolean = false): T {
        engine.evaluate(code, filename)
        return null as T
    }

    suspend fun <T> evaluate(bytecode: ByteArray): T = evaluate(bytecode.decodeToString())

    fun defineObject(name: String) = engine.defineObject(name)

    fun define(owner: String?, name: String, block: (Array<Any?>) -> Any?) {
        defineSync(engine, owner, name) { args ->
            try { toJs(block(toKotlin(args))) } catch (error: Throwable) { jsError(error.message ?: "$name failed") }
        }
    }

    fun defineSuspending(name: String, block: suspend (Array<Any?>) -> Any?) {
        defineLater(engine, name) { args, callback ->
            val values = toKotlin(args)
            scope.launch {
                val answer = try {
                    toJs(block(values))
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Throwable) {
                    jsError(error.message ?: "$name failed")
                }
                settle(callback, answer)
            }
        }
    }
}

internal suspend fun <T> quickJs(dispatcher: CoroutineDispatcher, block: suspend QuickJs.() -> T): T {
    val engine = newEngine().await<JsEngine>()
    val scope = CoroutineScope(dispatcher + SupervisorJob(coroutineContext.job))
    try {
        return QuickJs(engine, scope).block()
    } finally {
        scope.cancel()
        engine.close()
    }
}
