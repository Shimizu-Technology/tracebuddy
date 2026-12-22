package expo.modules.kotlin.functions

enum class Queues { MAIN, DEFAULT }

class AsyncFunctionComponent {
  fun runOnQueue(queue: Queues): AsyncFunctionComponent = this
}
