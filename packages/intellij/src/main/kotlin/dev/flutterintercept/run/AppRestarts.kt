// CONTRACTS §27.3: hot restart of an app we launched, for the resilience check and the agent tool `hot_restart`, with the Flutter
// plugin's own class for a running app. That isn't a public API: what is used of it is looked at before the sidecar is told that
// this plugin can restart apps.
package dev.flutterintercept.run

import com.intellij.execution.process.ProcessHandler
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.util.concurrency.AppExecutorUtil
import dev.flutterintercept.sidecar.RpcException
import dev.flutterintercept.sidecar.redactSecrets
import io.flutter.run.daemon.DaemonApi
import io.flutter.run.daemon.FlutterApp
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.Future
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

/** A running app, as far as a restart needs it. [FlutterPluginApp] is the real one. */
interface RestartableApp {
    enum class State { STARTING, RUNNING, STOPPING }

    val state: State
    /** Never completes when the app's process ends meanwhile (the Flutter plugin forgets its open calls then). */
    fun hotRestart(): CompletableFuture<Answer>

    /** [message]: the Flutter tool's, for the log only: it may hold a stack trace, paths and addresses. */
    data class Answer(val ok: Boolean, val message: String?)
}

/** The Flutter plugin's app of [handler]; null when it knows none. */
class FlutterPluginApp private constructor(private val app: FlutterApp, private val handler: ProcessHandler) : RestartableApp {
    override val state: RestartableApp.State
        get() = when {
            handler.isProcessTerminating || handler.isProcessTerminated -> RestartableApp.State.STOPPING
            // STARTED, RELOADING, RESTARTING: `flutter run` does one after the other. RESTARTING also stays after a restart that failed badly.
            else -> when (app.state) {
                FlutterApp.State.STARTING -> RestartableApp.State.STARTING
                FlutterApp.State.TERMINATING, FlutterApp.State.TERMINATED -> RestartableApp.State.STOPPING
                else -> RestartableApp.State.RUNNING
            }
        }

    // The same call as the IDE's Hot Restart button, without its "save all files" and without bringing the device to the front.
    // An app the debugger has stopped restarts too: the Flutter tool lets it run first.
    override fun hotRestart(): CompletableFuture<RestartableApp.Answer> =
        app.performRestartApp(REASON).thenApply { RestartableApp.Answer(it.ok(), it.message) }

    companion object {
        /** One of the reasons `flutter run` knows (its own statistics). */
        private const val REASON = "manual"

        fun of(handler: ProcessHandler): RestartableApp? = FlutterApp.fromProcess(handler)?.let { FlutterPluginApp(it, handler) }
    }
}

/** The sessions the sidecar knows, by its session ids, and their restarts. One per IDE, like the sidecar. */
@Service(Service.Level.APP)
class AppRestarts(
    private val background: Executor,
    private val later: (ms: Long, block: () -> Unit) -> Future<*>,
    private val log: (String) -> Unit,
) {
    @Suppress("unused") // the platform's
    constructor() : this(
        AppExecutorUtil.getAppExecutorService(),
        { ms, block -> AppExecutorUtil.getAppScheduledExecutorService().schedule(block, ms, TimeUnit.MILLISECONDS) },
        { LOG.info("Flutter Intercept: $it") },
    )

    private class Session(val name: String, val flutterMode: String, val app: () -> RestartableApp?) {
        val open: MutableSet<CompletableFuture<Any?>> = ConcurrentHashMap.newKeySet()
        @Volatile var ended = false
    }

    private val sessions = ConcurrentHashMap<String, Session>()

    /** Before the sidecar hears of the session. [name]: the run configuration's, for the log. */
    fun started(sessionId: String, name: String, flutterMode: String, app: () -> RestartableApp?) {
        sessions[sessionId] = Session(name, flutterMode, app)
    }

    /** The app's process has ended, and so have its restarts. */
    fun ended(sessionId: String) {
        val session = sessions.remove(sessionId) ?: return
        session.ended = true
        session.open.forEach { it.completeExceptionally(failure(CLOSED)) }
    }

    /**
     * Hot restarts the app of [sessionId]. Completes when it has restarted, or with an [RpcException] whose message is one sentence
     * for the user, after [LIMIT_MS] at the latest. Never blocks.
     */
    fun restart(sessionId: String): CompletableFuture<Any?> {
        val session = sessions[sessionId] ?: return CompletableFuture.failedFuture(RpcException("This app isn't running any more.", "not_found"))
        if (session.flutterMode != "debug") {
            return CompletableFuture.failedFuture(failure("An app in ${session.flutterMode} mode can't be hot restarted: run it in debug mode."))
        }
        if (session.open.size >= MAX_OPEN) return CompletableFuture.failedFuture(failure("The app is already restarting."))
        val done = CompletableFuture<Any?>()
        session.open.add(done)
        val limit = later(LIMIT_MS) {
            done.completeExceptionally(RpcException("The app did not start again within ${LIMIT_MS / 1000} seconds.", "timeout"))
        }
        done.whenComplete { _, _ ->
            limit.cancel(false)
            session.open.remove(done)
        }
        if (session.ended) done.completeExceptionally(failure(CLOSED)) // it ended while we got here
        try {
            // The Flutter plugin writes to the app's process and to the local history: it may take its time, and never on the UI thread.
            background.execute { ask(session, done) }
        } catch (_: RejectedExecutionException) {
            done.completeExceptionally(failure("The IDE is closing."))
        }
        return done
    }

    private fun ask(session: Session, done: CompletableFuture<Any?>) {
        if (done.isDone) return
        try {
            val app = session.app()
            when (app?.state) {
                null -> done.completeExceptionally(failure("The Flutter plugin doesn't know this app, so it can't be restarted from here."))
                RestartableApp.State.STARTING -> done.completeExceptionally(failure("The app is still starting: try again in a moment."))
                RestartableApp.State.STOPPING -> done.completeExceptionally(failure("The app is stopping."))
                RestartableApp.State.RUNNING -> app.hotRestart().whenComplete { answer, e ->
                    when {
                        e != null -> refused(session, done, FAILED, e.message ?: e.javaClass.simpleName)
                        answer == null || !answer.ok -> refused(session, done, if (isBuildError(answer?.message)) BUILD else FAILED, answer?.message)
                        else -> done.complete(null)
                    }
                }
            }
        } catch (e: Throwable) { // a LinkageError too: another version of the Flutter plugin
            refused(session, done, FAILED, "${e.javaClass.simpleName}: ${e.message}")
            if (e is ProcessCanceledException) throw e
        }
    }

    private fun refused(session: Session, done: CompletableFuture<Any?>, sentence: String, why: String?) {
        if (done.completeExceptionally(failure(sentence))) log("${session.name} was not hot restarted: ${forLog(why)}")
    }

    companion object {
        private val LOG = Logger.getInstance(AppRestarts::class.java)
        const val LIMIT_MS = 90_000L
        /** The Flutter tool does one after the other; the check asks for one at a time, agents may ask meanwhile. */
        const val MAX_OPEN = 3
        const val CLOSED = "The app was closed while it restarted."
        const val BUILD = "The app was not restarted, most likely because its code doesn't compile: its console in the IDE says where."
        const val FAILED = "The app could not be restarted: its console in the IDE may say why."

        fun getInstance(): AppRestarts = ApplicationManager.getApplication().getService(AppRestarts::class.java)

        private fun failure(sentence: String) = RpcException(sentence, "state")

        /** What `flutter run` answers when the new code didn't compile: on devices, and in the browser. */
        fun isBuildError(message: String?): Boolean =
            message != null && (message.startsWith("DevFS synchronization failed") || message.startsWith("Failed to recompile"))

        /** The first line, without addresses (a VM service's holds its token). */
        fun forLog(why: String?): String {
            val line = why?.lineSequence()?.firstOrNull { it.isNotBlank() }?.trim()?.take(500) ?: return "no reason given"
            return redactSecrets(line.replace(Regex("""\b[a-z]+://\S+"""), "<address>")).take(200)
        }

        /** `init.capabilities.restart`. Looked at once per IDE run, with one line in the log when something is missing. */
        val available: Boolean by lazy {
            val problem = try {
                problemWith(FlutterApp::class.java, DaemonApi.RestartResult::class.java)
            } catch (e: LinkageError) {
                e.javaClass.simpleName + ": " + e.message
            }
            if (problem != null) LOG.info("Flutter Intercept can't restart apps with this version of the Flutter plugin ($problem); the resilience check runs without restarts")
            problem == null
        }

        /** What [FlutterPluginApp] calls, compared with what is there; null = all of it. */
        fun problemWith(app: Class<*>, result: Class<*>): String? {
            fun missing(owner: Class<*>, name: String, returns: Class<*>, vararg params: Class<*>): String? {
                val method = try {
                    owner.getMethod(name, *params)
                } catch (_: NoSuchMethodException) {
                    return "no ${owner.simpleName}.$name"
                }
                return if (method.returnType == returns) null else "${owner.simpleName}.$name returns ${method.returnType.simpleName}"
            }
            return missing(app, "performRestartApp", CompletableFuture::class.java, String::class.java)
                ?: missing(app, "getState", FlutterApp.State::class.java)
                ?: missing(result, "ok", java.lang.Boolean.TYPE)
                ?: missing(result, "getMessage", String::class.java)
        }
    }
}
