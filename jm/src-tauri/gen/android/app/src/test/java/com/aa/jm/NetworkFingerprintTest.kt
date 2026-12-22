package com.aa.jm

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NetworkFingerprintTest {
  private val wifi = NetworkFingerprint(10L, true, true, setOf(1))

  @Test fun offlineRecoveryAndTransportChangesAreMajor() {
    assertEquals(true, wifi.changeFrom(null))
    assertEquals(true, wifi.copy(handle = 12L).changeFrom(wifi))
    assertEquals(true, wifi.copy(transports = setOf(0)).changeFrom(wifi))
    val vpn = wifi.copy(transports = setOf(1, 4))
    assertEquals(true, vpn.changeFrom(wifi))
    assertEquals(true, wifi.changeFrom(vpn))
    assertNull(vpn.copy(transports = setOf(4, 1)).changeFrom(vpn))
  }

  @Test fun validationDoesNotBreakConnections() {
    val pending = wifi.copy(validated = false)
    assertNull(wifi.changeFrom(wifi))
    assertNull(pending.changeFrom(wifi))
    assertNull(wifi.copy(internet = false).changeFrom(wifi))
    assertEquals(false, wifi.changeFrom(pending))
  }
}
