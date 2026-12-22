package expo.modules.kotlin

import android.app.Activity
import android.content.Context
import android.view.View
import expo.modules.interfaces.permissions.Permissions

interface Promise {
  fun resolve(value: Any? = null)
  fun reject(code: String, message: String?, cause: Throwable?)
}

open class AppContext {
  open val reactContext: Context? = null
  open val currentActivity: Activity? = null
  open val throwingActivity: Activity get() = error("stub")
  open val permissions: Permissions? = null
  open fun <T : View> findView(viewTag: Int): T? = null
}
