package expo.modules.interfaces.permissions

enum class PermissionsStatus { GRANTED, UNDETERMINED, DENIED }

data class PermissionsResponse(val status: PermissionsStatus)

fun interface PermissionsResponseListener {
  fun onResult(permissionsResponse: Map<String, PermissionsResponse>)
}

interface Permissions {
  fun askForPermissions(responseListener: PermissionsResponseListener, vararg permissions: String)
}
