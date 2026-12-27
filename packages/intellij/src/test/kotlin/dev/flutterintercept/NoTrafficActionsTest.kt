package dev.flutterintercept

import dev.flutterintercept.sidecar.RpcException
import dev.flutterintercept.ui.NoTrafficActions
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.RandomAccessFile

class NoTrafficActionsTest {
    @get:Rule val tmp = TemporaryFolder()
    private val ours = "2026-12-26 12:31:08,801 [  24412]   INFO - #dev.flutterintercept.sidecar.SidecarProcess - [sidecar] "
    private val theirs = "2026-12-26 12:31:08,801 [  24412]   INFO - io.flutter.run.daemon.FlutterApp - "
    private fun log(text: String): File = tmp.newFile().also { it.writeText(text) }

    /** The log is everybody's: what others wrote (a command line with its defines) isn't shown. */
    @Test
    fun onlyOurLinesWithTheirStackTraces() {
        val text = NoTrafficActions.log(log("${theirs}flutter run --dart-define=FLUTTER_INTERCEPT_PROXY=s3cret\n\tat theirs\n${ours}one\r\n\tat ours\n\n${theirs}Flutter Intercept #dev.flutterintercept.X\n${ours}two\n"))
        assertEquals("${ours}one\n\tat ours\n${ours}two\n", text)
    }

    @Test
    fun boundedAndTheEndCounts() {
        val lines = NoTrafficActions.log(log((1..5_000).joinToString("\n") { "$ours$it" } + "\n$ours${"x".repeat(100_000)}")).trim().lines()
        assertEquals(3_000, lines.size)
        assertEquals("${ours}2002", lines.first())
        assertEquals(2_000, lines.last().length)
        val huge = tmp.newFile()
        RandomAccessFile(huge, "rw").use { it.setLength(3L shl 30); it.seek(it.length()); it.write("\n${ours}last\n".toByteArray()) }
        assertEquals("${ours}last\n", NoTrafficActions.log(huge))
    }

    @Test
    fun nothingOfOurs() {
        for (f in listOf(log(""), log("${theirs}x\n"), File(tmp.root, "none.log"))) {
            assertEquals("not_found", assertThrows(RpcException::class.java) { NoTrafficActions.log(f) }.code)
        }
    }

    @Test
    fun theGuideIsOurs() {
        val opened = mutableListOf<String>()
        NoTrafficActions.openGuide { opened += it }
        assertTrue(opened.single(), opened.single().startsWith("https://github.com/abdelrahman-abied/flutter-intercept/blob/main/docs/guide/"))
        val guide = File("../../docs/guide/limitations.md")
        if (guide.isFile) assertTrue(guide.readText().lines().any { it.startsWith("#") && it.trimStart('#').trim().lowercase().replace(' ', '-') == NoTrafficActions.GUIDE_URL.substringAfter('#') })
    }
}
