package dev.flutterintercept.run

import dev.flutterintercept.sidecar.RpcException
import io.flutter.run.daemon.DaemonApi
import io.flutter.run.daemon.FlutterApp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException

/** CONTRACTS §27.3 `restartApp` with made-up apps; RunIntegrationTest has the Flutter plugin's own class. */
class AppRestartsTest {
    private class FakeApp(@Volatile override var state: RestartableApp.State = RestartableApp.State.RUNNING) : RestartableApp {
        val asked = mutableListOf<CompletableFuture<RestartableApp.Answer>>()
        override fun hotRestart() = CompletableFuture<RestartableApp.Answer>().also { asked += it }
        fun answer(ok: Boolean, message: String? = "") = asked.last().complete(RestartableApp.Answer(ok, message))
    }

    /** What waits: the background thread's work, and the time limits. */
    private val work = ArrayDeque<Runnable>()
    private class Limit(val ms: Long, val fire: () -> Unit) : CompletableFuture<Unit>()
    private val limits = mutableListOf<Limit>()
    private val logged = mutableListOf<String>()
    private val restarts = AppRestarts({ work.add(it) }, { ms, block -> Limit(ms, block).also { limits += it } }, { logged += it })

    private fun background() { while (work.isNotEmpty()) work.removeFirst().run() }
    private fun session(id: String, app: RestartableApp?, mode: String = "debug") = restarts.started(id, "main.dart", mode) { app }
    private fun ask(id: String) = restarts.restart(id).also { background() }
    private fun problem(f: CompletableFuture<Any?>): RpcException {
        assertTrue("not answered", f.isDone)
        return try { f.get(); throw AssertionError("restarted") } catch (e: ExecutionException) { e.cause as RpcException }
    }

    @Test
    fun answersWhenTheAppHasRestarted() {
        val app = FakeApp()
        session("s1", app)
        val f = restarts.restart("s1")
        assertEquals("on the caller's thread, which may be the UI's", 0, app.asked.size)
        background()
        assertEquals(1, app.asked.size)
        assertFalse(f.isDone)
        app.answer(ok = true)
        assertNull(f.get())
        assertEquals(listOf(90_000L to true), limits.map { it.ms to it.isCancelled })
        assertEquals(emptyList<String>(), logged)
    }

    @Test
    fun saysWhyNot() {
        assertEquals("not_found", problem(ask("nope")).code)
        val states = mapOf(RestartableApp.State.STARTING to "The app is still starting: try again in a moment.", RestartableApp.State.STOPPING to "The app is stopping.")
        for ((state, sentence) in states) {
            val app = FakeApp(state)
            session("s1", app)
            val e = problem(ask("s1"))
            assertEquals(sentence to "state", e.message to e.code)
            assertEquals(0, app.asked.size)
        }
        session("s1", null)
        assertEquals("The Flutter plugin doesn't know this app, so it can't be restarted from here.", problem(ask("s1")).message)
        val profile = FakeApp()
        session("s2", profile, mode = "profile")
        assertEquals("An app in profile mode can't be hot restarted: run it in debug mode.", problem(ask("s2")).message)
        assertEquals(0, profile.asked.size)
        assertTrue(limits.all { it.isCancelled })
    }

    /** The tool's text may hold a stack trace, paths and the VM service's address with its token: none of it is passed on. */
    @Test
    fun aFailedRestartIsOneSentenceOfOurOwn() {
        val app = FakeApp()
        session("s1", app)
        for (message in listOf("DevFS synchronization failed", "Failed to recompile application.")) {
            val f = ask("s1")
            app.answer(ok = false, message)
            assertEquals(AppRestarts.BUILD, problem(f).message)
        }
        logged.clear()
        val trace = "hot restart failed to complete: no answer from ws://127.0.0.1:50000/s3cret=/ws ${"x".repeat(5_000)}\n#0 main (file:///home/me/app.dart)"
        val answers: List<() -> Unit> = listOf(
            { app.answer(ok = false, trace) },
            { app.answer(ok = false, null) },
            { app.asked.last().complete(null) },
            { app.asked.last().completeExceptionally(java.io.IOException(trace)) },
        )
        for (answer in answers) {
            val f = ask("s1")
            answer()
            assertEquals(AppRestarts.FAILED to "state", problem(f).let { it.message to it.code })
        }
        assertEquals(4, logged.size)
        assertEquals("main.dart was not hot restarted: no reason given", logged[1])
        for (line in logged) assertTrue(line, line.length < 260 && !line.contains("s3cret") && !line.contains('\n') && !line.contains("/home/me"))
    }

    /** Another version of the Flutter plugin, whose method went away or throws. */
    @Test
    fun aCallThatThrowsIsAnswered() {
        for (thrown in listOf(NoSuchMethodError("performRestartApp"), IllegalStateException("disposed"))) {
            session("s1", object : RestartableApp {
                override val state = RestartableApp.State.RUNNING
                override fun hotRestart() = throw thrown
            })
            assertEquals(AppRestarts.FAILED, problem(ask("s1")).message)
        }
    }

    @Test
    fun givesUpAfterNinetySeconds() {
        val app = FakeApp()
        session("s1", app)
        val f = ask("s1")
        limits.single().fire()
        assertEquals("The app did not start again within 90 seconds." to "timeout", problem(f).let { it.message to it.code })
        app.answer(ok = false, "DevFS synchronization failed") // too late: nobody waits for it
        assertEquals(emptyList<String>(), logged)
        // Also when the Flutter plugin's own call hangs.
        val stuck = restarts.restart("s1")
        limits.last().fire()
        assertEquals("timeout", problem(stuck).code)
        background()
        assertEquals("given up before it was asked", 1, app.asked.size)
    }

    @Test
    fun theAppsEndEndsItsRestartsAndNoOthers() {
        val one = FakeApp()
        val two = FakeApp()
        session("s1", one)
        session("s2", two)
        val f1 = ask("s1")
        val f2 = ask("s2")
        assertEquals(1 to 1, one.asked.size to two.asked.size)
        restarts.ended("s1")
        assertEquals(AppRestarts.CLOSED, problem(f1).message)
        assertEquals("not_found", problem(ask("s1")).code)
        assertFalse(f2.isDone)
        two.answer(ok = true)
        assertNull(f2.get())
        restarts.ended("s1")
        restarts.ended("nope")
    }

    @Test
    fun fewAtOnce() {
        val app = FakeApp()
        session("s1", app)
        val open = List(AppRestarts.MAX_OPEN) { ask("s1") }
        assertEquals("The app is already restarting.", problem(ask("s1")).message)
        assertEquals(AppRestarts.MAX_OPEN, app.asked.size)
        app.asked.first().complete(RestartableApp.Answer(true, ""))
        assertNull(open.first().get())
        assertFalse(ask("s1").isDone)
    }

    // ── init.capabilities.restart ────────────────────────────────────────────────────────────────────────────────

    @Suppress("unused", "UNUSED_PARAMETER") private class Renamed { fun restartApp(reason: String) = CompletableFuture<Any>(); fun getState() = FlutterApp.State.STARTED }
    @Suppress("unused", "UNUSED_PARAMETER") private class MoreParams { fun performRestartApp(reason: String, pause: Boolean) = CompletableFuture<Any>(); fun getState() = FlutterApp.State.STARTED }
    @Suppress("unused", "UNUSED_PARAMETER") private class OtherAnswer { fun performRestartApp(reason: String) = true; fun getState() = FlutterApp.State.STARTED }
    @Suppress("unused", "UNUSED_PARAMETER") private class OtherState { fun performRestartApp(reason: String) = CompletableFuture<Any>(); fun getState() = "STARTED" }
    @Suppress("unused") private class OtherResult { fun ok(): String = "yes"; fun getMessage(): String = "" }

    @Test
    fun offeredOnlyWhenTheFlutterPluginHasWhatWeCall() {
        val result = DaemonApi.RestartResult::class.java
        assertNull(AppRestarts.problemWith(FlutterApp::class.java, result))
        assertTrue(AppRestarts.available)
        assertEquals("no Renamed.performRestartApp", AppRestarts.problemWith(Renamed::class.java, result))
        assertEquals("no MoreParams.performRestartApp", AppRestarts.problemWith(MoreParams::class.java, result))
        assertEquals("OtherAnswer.performRestartApp returns boolean", AppRestarts.problemWith(OtherAnswer::class.java, result))
        assertEquals("OtherState.getState returns String", AppRestarts.problemWith(OtherState::class.java, result))
        assertEquals("OtherResult.ok returns String", AppRestarts.problemWith(FlutterApp::class.java, OtherResult::class.java))
    }
}
