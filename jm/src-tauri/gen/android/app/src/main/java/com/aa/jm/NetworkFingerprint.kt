package com.aa.jm

internal data class NetworkFingerprint(
  val handle: Long,
  val internet: Boolean,
  val validated: Boolean,
  val transports: Set<Int>,
) {
  // true = replace connections, false = retry failed work only, null = no event.
  fun changeFrom(previous: NetworkFingerprint?): Boolean? = when {
    previous == null || handle != previous.handle || transports != previous.transports -> true
    validated && !previous.validated -> false
    else -> null
  }
}
