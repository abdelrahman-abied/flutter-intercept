package dev.flutterintercept.run

import dev.flutterintercept.sidecar.RpcException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executor

/** CONTRACTS §28.1 with made-up apps; RunIntegrationTest has the IDE's own classes. */
class RunningAppsTest {
    private class FakeApp : StartedApp {
        val over = CompletableFuture<Any?>()
        var stops = 0
        var starts = 0
        override fun stop() = over.also { stops++ }
        override fun start() { starts++ }
    }
    private class Limit(val ms: Long, val fire: () -> Unit) : CompletableFuture<Unit>()

    private val sent = mutableListOf<String>()
    private val limits = mutableListOf<Limit>()
    private var sidecar: Any? = "one"
    private val now = Executor { it.run() }
    private val apps = RunningApps(
        { method, params -> sent += "$method ${(params as Map<*, *>).entries.joinToString(" ") { "${it.key}=${it.value}" }}" },
        { sidecar }, now, now, { ms, block -> Limit(ms, block).also { limits += it } },
    )
    private fun launch(id: String, code: String = "release") = SkippedLaunch(id, code, "why", "/p/lib/main.dart", "macos", "macos", "macOS")
    private fun told() = sent.toList().also { sent.clear() }
    private fun problem(f: CompletableFuture<Any?>): RpcException = try { f.getNow(null); throw AssertionError("no error") } catch (e: java.util.concurrent.CompletionException) { e.cause as RpcException }

    @Test
    fun theSidecarHearsOfALaunchItsAppAndItsEnd() {
        apps.skipped(launch("L1"))
        assertEquals(listOf("launchSkipped launchId=L1 code=release reason=why program=/p/lib/main.dart deviceId=macos deviceKind=macos deviceName=macOS"), told())
        apps.started("s1", launch("L1"), FakeApp())
        assertEquals("sessionStarted launchId=L1 sessionId=s1", told().last())
        apps.ended("s1")
        apps.ended("s1")
        assertEquals(listOf("sessionEnded sessionId=s1"), told())
        apps.skipped(SkippedLaunch("L2", "launch-skipped", "x".repeat(5_000)))
        assertEquals("nothing unknown, a bounded reason", listOf("launchSkipped launchId=L2 code=launch-skipped reason=${"x".repeat(500)}"), told())
    }

    /** SessionWatcher tells about these itself; only a new sidecar hears of them from here, as apps that ran before it. */
    @Test
    fun aNewSidecarHearsOfWhatStillRuns() {
        apps.started("s1", launch("L1"), FakeApp())
        apps.intercepted("s2", launch("L2", "started-before"), FakeApp())
        apps.started("s3", launch("L3"), FakeApp())
        apps.ended("s3")
        told()
        apps.sidecarReady() // the same one said "ready" again
        assertEquals(emptyList<String>(), told())
        sidecar = "two"
        apps.sidecarReady()
        val again = told()
        assertEquals(4, again.size)
        assertTrue(again.any { it.startsWith("launchSkipped launchId=L2 code=started-before") } && "sessionStarted launchId=L2 sessionId=s2" in again)
        assertTrue("sessionStarted launchId=L1 sessionId=s1" in again)
        apps.ended("s2")
        assertEquals("SessionWatcher does", emptyList<String>(), told())
    }

    @Test
    fun oneThatStartedWithoutASidecarIsToldLater() {
        sidecar = null
        apps.started("s1", launch("L1"), FakeApp())
        assertEquals(emptyList<String>(), told())
        sidecar = "one"
        apps.sidecarReady()
        assertEquals(2, told().size)
    }

    @Test
    fun startsAgainOnlyWhenTheProcessHasEnded() {
        val app = FakeApp()
        apps.intercepted("s1", launch("L1"), app)
        val f = apps.startAgain("s1")
        assertEquals(1 to 0, app.stops to app.starts)
        assertFalse(f.isDone)
        assertEquals("The app is already being stopped.", problem(apps.startAgain("s1")).message)
        apps.ended("s1")
        app.over.complete(null)
        assertNull(f.get())
        assertEquals(1 to 1, app.stops to app.starts)
        assertTrue(limits.single().isCancelled)
        assertEquals("not_found", problem(apps.startAgain("s1")).code)
    }

    @Test
    fun anAppThatDoesNotStopIsNotStartedLater() {
        val app = FakeApp()
        apps.intercepted("s1", launch("L1"), app)
        val f = apps.startAgain("s1")
        assertEquals(30_000L, limits.single().ms)
        limits.single().fire()
        assertEquals("timeout", problem(f).code)
        app.over.complete(null)
        assertEquals("the user was told to do it", 0, app.starts)
    }

    @Test
    fun aFailureIsOneSentence() {
        apps.intercepted("s1", launch("L1"), object : StartedApp {
            override fun stop() = CompletableFuture.completedFuture(null)
            override fun start() = throw IllegalStateException("/home/me/secret")
        })
        repeat(2) { assertEquals("The app could not be started again. Start it with Run or Debug.", problem(apps.startAgain("s1")).message) }
        val e = try { apps.startAgain("nope").get(); null } catch (e: ExecutionException) { e.cause }
        assertEquals("not_found", (e as RpcException).code)
    }
}
