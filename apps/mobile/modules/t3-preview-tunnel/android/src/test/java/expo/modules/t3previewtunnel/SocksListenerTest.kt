package expo.modules.t3previewtunnel

import java.io.DataInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.atomic.AtomicReference
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

class SocksListenerTest {
  private val nextResponse = AtomicReference(PORT_REFUSED_RESPONSE)
  private val nextUrl = AtomicReference<String?>(null)
  private lateinit var httpServer: ServerSocket
  private lateinit var acceptThread: Thread
  private lateinit var listener: SocksListener

  @Before
  fun setUp() {
    httpServer = ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))
    acceptThread = Thread {
      while (!httpServer.isClosed) {
        val socket = runCatching { httpServer.accept() }.getOrNull() ?: break
        runCatching {
          socket.use {
            it.soTimeout = SOCKET_TIMEOUT_MS
            val reader = it.getInputStream().bufferedReader()
            while (reader.readLine().orEmpty().isNotEmpty()) Unit
            it.getOutputStream().write(nextResponse.get().toByteArray())
            it.getOutputStream().flush()
          }
        }
      }
    }.apply { isDaemon = true }
    acceptThread.start()
    nextUrl.set("ws://127.0.0.1:${httpServer.localPort}/api/preview/tunnel")
    listener = SocksListener { nextUrl.get() }
  }

  @After
  fun tearDown() {
    listener.close()
    httpServer.close()
    acceptThread.join(1000)
  }

  @Test
  fun `invalid tunnel url resets stale port failure to environment for socks5`() {
    assertEquals(1, socks5Connect(listener.port, TARGET_PORT))
    assertEquals(TunnelFailure.PORT, listener.lastFailure)

    nextUrl.set("not-a-valid-url")
    assertEquals(1, socks5Connect(listener.port, TARGET_PORT))
    assertEquals(TunnelFailure.ENVIRONMENT, listener.lastFailure)
  }

  @Test
  fun `invalid tunnel url resets stale outdated failure to environment for socks5`() {
    nextResponse.set(NOT_FOUND_RESPONSE)
    assertEquals(1, socks5Connect(listener.port, TARGET_PORT))
    assertEquals(TunnelFailure.OUTDATED, listener.lastFailure)

    nextUrl.set("ws://bad host:abc/tunnel")
    assertEquals(1, socks5Connect(listener.port, TARGET_PORT))
    assertEquals(TunnelFailure.ENVIRONMENT, listener.lastFailure)
  }

  @Test
  fun `invalid tunnel url resets stale port failure to environment for socks4`() {
    assertEquals(1, socks5Connect(listener.port, TARGET_PORT))
    assertEquals(TunnelFailure.PORT, listener.lastFailure)

    nextUrl.set("not-a-valid-url")
    assertEquals(SOCKS4_REFUSED, socks4Connect(listener.port, TARGET_PORT))
    assertEquals(TunnelFailure.ENVIRONMENT, listener.lastFailure)
  }

  private fun socks5Connect(socksPort: Int, targetPort: Int): Int =
    Socket("127.0.0.1", socksPort).use { socket ->
      socket.soTimeout = SOCKET_TIMEOUT_MS
      val out = socket.getOutputStream()
      val input = DataInputStream(socket.getInputStream())
      out.write(byteArrayOf(5, 1, 0))
      out.flush()
      assertEquals(5, input.readUnsignedByte())
      assertEquals(0, input.readUnsignedByte())
      out.write(
        byteArrayOf(
          5,
          1,
          0,
          1,
          127,
          0,
          0,
          1,
          (targetPort shr 8).toByte(),
          (targetPort and BYTE_MASK).toByte()
        )
      )
      out.flush()
      assertEquals(5, input.readUnsignedByte())
      val reply = input.readUnsignedByte()
      input.readFully(ByteArray(SOCKS5_REPLY_TAIL_BYTES))
      reply
    }

  private fun socks4Connect(socksPort: Int, targetPort: Int): Int =
    Socket("127.0.0.1", socksPort).use { socket ->
      socket.soTimeout = SOCKET_TIMEOUT_MS
      val out = socket.getOutputStream()
      val input = DataInputStream(socket.getInputStream())
      out.write(
        byteArrayOf(
          4,
          1,
          (targetPort shr 8).toByte(),
          (targetPort and BYTE_MASK).toByte(),
          127,
          0,
          0,
          1,
          0
        )
      )
      out.flush()
      assertEquals(0, input.readUnsignedByte())
      val reply = input.readUnsignedByte()
      input.readFully(ByteArray(SOCKS4_REPLY_TAIL_BYTES))
      reply
    }

  private companion object {
    const val TARGET_PORT = 3000
    const val SOCKET_TIMEOUT_MS = 5000
    const val BYTE_MASK = 0xff
    const val SOCKS4_REFUSED = 0x5b
    const val SOCKS4_REPLY_TAIL_BYTES = 6
    const val SOCKS5_REPLY_TAIL_BYTES = 8
    const val PORT_REFUSED_RESPONSE =
      "HTTP/1.1 502 Bad Gateway\r\nx-t3-tunnel-port-refused: 1\r\nContent-Length: 0\r\n\r\n"
    const val NOT_FOUND_RESPONSE =
      "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"
  }
}
