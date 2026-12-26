package dev.flutterintercept.run

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CompletableFuture

/** CONTRACTS §26.2: batches of 100 ms and 64 KB, one at a time, whole lines, nothing of the tool's own protocol. */
class SessionOutputTest {
    private val planned = ArrayDeque<Pair<Long, () -> Unit>>()
    private val sent = mutableListOf<String>()
    private val answers = ArrayDeque<CompletableFuture<Any?>>()
    private val logged = mutableListOf<String>()
    private var enabled = true
    private val output = SessionOutput(
        later = { ms, block -> planned.addLast(ms to block) },
        send = { text -> sent += text; CompletableFuture<Any?>().also(answers::addLast) },
        enabled = { enabled },
        log = { logged += it },
    )

    /** 100 ms pass. */
    private fun tick() {
        val now = planned.toList()
        planned.clear()
        for ((ms, block) in now) {
            assertEquals(100L, ms)
            block()
        }
    }
    private fun answer() = answers.removeFirst().complete(null)

    @Test
    fun batchesLinesAndWaitsForTheSidecar() {
        output.open()
        output.feed("a\nb\n", false)
        output.feed("c\n", false)
        assertEquals(emptyList<String>(), sent)
        assertEquals(1, planned.size)
        tick()
        assertEquals(listOf("a\nb\nc\n"), sent)
        output.feed("d\n", false)
        tick()
        assertEquals("the last batch isn't taken yet", 1, sent.size)
        answer()
        tick()
        assertEquals("d\n", sent[1])
        answer()
        tick()
        assertEquals(2, sent.size)
        output.feed("e\n", false) // and it starts again after a pause
        tick()
        assertEquals("e\n", sent[2])
    }

    @Test
    fun keepsLinesWholeAcrossChunksAndStreams() {
        output.open()
        output.feed("Unhandled Exc", false)
        output.feed("tool\n", true)
        output.feed("eption: x\n#0", false)
        tick()
        assertEquals(listOf("tool\nUnhandled Exception: x\n"), sent)
        output.feed("${"y".repeat(5000)}\nz\n", true)
        answer()
        tick()
        assertEquals("y".repeat(4096) + "\nz\n", sent[1]) // the sidecar reads no more of a line
        output.close()
        assertEquals("#0\n", sent[2]) // the end of the stream ends its last line
    }

    @Test
    fun leavesTheToolsProtocolOut() {
        output.open()
        output.feed("[{\"event\":\"app.debugPort\",\"params\":{\"wsUri\":\"ws://127.0.0.1:9/SECRET=/ws\"}}]\n[{\"id\":3,\"result\":true}]\n[{\"name\":null}]\n", false)
        tick()
        assertEquals(listOf("[{\"name\":null}]\n"), sent) // the app may print JSON
    }

    @Test
    fun dropsWhatIsOver64KilobytesAndSaysSoOnce() {
        output.open()
        val line = "═".repeat(1000) + "\n" // 3001 bytes
        repeat(100) { output.feed(line, false) }
        output.feed("short\n", false) // still fits
        repeat(100) { output.feed(line, false) }
        tick()
        assertEquals(1, sent.size)
        assertTrue("${sent[0].toByteArray().size}", sent[0].toByteArray().size in 60_000..SessionOutput.MAX_BYTES)
        assertTrue(sent[0].endsWith("short\n"))
        assertEquals(1, logged.size)
        answer()
        repeat(100) { output.feed(line, false) }
        tick()
        assertEquals(2, sent.size)
        assertEquals(1, logged.size)
        assertTrue(!logged[0].contains("═"))
    }

    @Test
    fun beforeTheSessionIsKnownOnlyTheLastOutputIsKept() {
        repeat(5000) { output.feed("build output, line $it\n", false) }
        output.feed("flutter: Unhandled Exception: in main\n", false)
        assertEquals(0, planned.size)
        output.open()
        assertEquals(1, sent.size) // at once
        assertTrue(sent[0].endsWith("line 4999\nflutter: Unhandled Exception: in main\n"))
        assertTrue(sent[0].toByteArray().size <= SessionOutput.MAX_BYTES)
        assertTrue(sent[0].startsWith("build output"))
        assertEquals("that isn't what the app floods us with", 0, logged.size)
    }

    @Test
    fun aRunThatNeverStartedOrThatIsOverSendsNothing() {
        output.feed("a\n", false)
        output.close()
        output.open()
        output.feed("b\n", false)
        tick()
        assertEquals(emptyList<String>(), sent)
    }

    @Test
    fun theLastLinesGoOutWithoutWaiting() {
        output.open()
        output.feed("a\n", false)
        tick()
        output.feed("b\nc", false)
        output.close() // the first batch has no answer yet
        assertEquals(listOf("a\n", "b\nc\n"), sent)
        answer()
        tick()
        assertEquals(2, sent.size)
    }

    @Test
    fun switchedOffNothingIsKeptOrSent() {
        output.open()
        output.feed("before\n", false)
        enabled = false
        tick()
        output.feed("while\n", false)
        assertEquals(emptyList<String>(), sent)
        enabled = true
        output.feed("after\n", false)
        tick()
        assertEquals(listOf("after\n"), sent)
    }
}
