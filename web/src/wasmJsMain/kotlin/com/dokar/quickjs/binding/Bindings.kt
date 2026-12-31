package com.dokar.quickjs.binding

import com.dokar.quickjs.QuickJs

internal fun <R> QuickJs.function(name: String, block: (args: Array<Any?>) -> R) = define(null, name, block)

internal fun <R> QuickJs.asyncFunction(name: String, block: suspend (args: Array<Any?>) -> R) = defineSuspending(name, block)

internal class ObjectScope(private val runtime: QuickJs, private val owner: String) {
    fun function(name: String, block: (args: Array<Any?>) -> Any?) = runtime.define(owner, name, block)
}

internal fun QuickJs.define(name: String, block: ObjectScope.() -> Unit) {
    defineObject(name)
    ObjectScope(this, name).block()
}
