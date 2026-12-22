package expo.modules.kotlin.modules

import android.app.Activity
import android.content.Intent
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.functions.AsyncFunctionComponent

data class OnActivityResultPayload(val requestCode: Int, val resultCode: Int, val data: Intent?)

class ModuleDefinitionData

class ModuleDefinitionBuilder {
  fun Name(name: String) = Unit
  fun Events(vararg names: String) = Unit
  fun OnCreate(body: () -> Unit) = Unit
  fun OnDestroy(body: () -> Unit) = Unit
  fun OnActivityEntersForeground(body: () -> Unit) = Unit
  fun OnActivityEntersBackground(body: () -> Unit) = Unit
  fun OnActivityResult(body: (Activity, OnActivityResultPayload) -> Unit) = Unit

  @JvmName("FunctionWithoutArgs")
  inline fun Function(name: String, crossinline body: () -> Any?) = Unit
  inline fun <reified R, reified P0> Function(name: String, crossinline body: (P0) -> R) = Unit
  inline fun <reified R, reified P0, reified P1> Function(name: String, crossinline body: (P0, P1) -> R) = Unit

  @JvmName("AsyncFunctionWithoutArgs")
  inline fun AsyncFunction(name: String, crossinline body: () -> Any?): AsyncFunctionComponent = AsyncFunctionComponent()
  inline fun <reified R, reified P0> AsyncFunction(name: String, crossinline body: (P0) -> R): AsyncFunctionComponent = AsyncFunctionComponent()
  inline fun <reified R, reified P0, reified P1> AsyncFunction(name: String, crossinline body: (P0, P1) -> R): AsyncFunctionComponent = AsyncFunctionComponent()
  inline fun <reified R, reified P0, reified P1, reified P2> AsyncFunction(name: String, crossinline body: (P0, P1, P2) -> R): AsyncFunctionComponent = AsyncFunctionComponent()
  inline fun <reified R, reified P0, reified P1, reified P2, reified P3> AsyncFunction(name: String, crossinline body: (P0, P1, P2, P3) -> R): AsyncFunctionComponent = AsyncFunctionComponent()
  inline fun <reified R, reified P0, reified P1, reified P2, reified P3, reified P4> AsyncFunction(name: String, crossinline body: (P0, P1, P2, P3, P4) -> R): AsyncFunctionComponent = AsyncFunctionComponent()
}

abstract class Module {
  open val appContext: AppContext = AppContext()
  open fun sendEvent(name: String, body: Map<String, Any?> = emptyMap()) = Unit
  abstract fun definition(): ModuleDefinitionData
}

fun Module.ModuleDefinition(block: ModuleDefinitionBuilder.() -> Unit): ModuleDefinitionData {
  ModuleDefinitionBuilder().apply(block)
  return ModuleDefinitionData()
}
