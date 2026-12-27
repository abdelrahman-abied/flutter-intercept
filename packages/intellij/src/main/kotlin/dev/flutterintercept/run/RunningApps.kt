// CONTRACTS §28.1: what "Why is there no traffic?" has to know from the IDE, and what its buttons do with an app. The sidecar hears of
// every Flutter and Dart app and test that is started here: of the intercepted ones by SessionWatcher, of the others by this, with the
// reason. It hears of all of them again after it was restarted.
package dev.flutterintercept.run

import com.intellij.execution.ExecutionListener
import com.intellij.execution.configurations.RunProfile
import com.intellij.execution.process.ProcessEvent
import com.intellij.execution.process.ProcessHandler
import com.intellij.execution.process.ProcessListener
import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.execution.runners.ExecutionUtil
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Key
import com.intellij.util.concurrency.AppExecutorUtil
import dev.flutterintercept.api.LaunchCode
import dev.flutterintercept.api.LaunchRequest
import dev.flutterintercept.sidecar.InitResult
import dev.flutterintercept.sidecar.RpcException
import dev.flutterintercept.sidecar.SidecarListener
import dev.flutterintercept.sidecar.SidecarProcess
import io.flutter.run.FlutterDevice
import io.flutter.run.SdkAttachConfig
import io.flutter.run.SdkRunConfig
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** types.ts `LaunchSkippedParams`: a launch that runs without us. [deviceKind]: its name in the protocol. */
data class SkippedLaunch(
    val launchId: String,
    val code: String,
    val reason: String,
    val program: String? = null,
    val deviceId: String? = null,
    val deviceKind: String? = null,
    val deviceName: String? = null,
) {
    fun params(): Map<String, Any> = buildMap {
        put("launchId", launchId)
        put("code", code)
        put("reason", reason.take(MAX_REASON))
        program?.let { put("program", it) }
        deviceId?.let { put("deviceId", it) }
        deviceKind?.let { put("deviceKind", it) }
        deviceName?.let { put("deviceName", it) }
    }

    companion object {
        const val MAX_REASON = 500

        fun of(request: LaunchRequest, code: String, reason: String) = SkippedLaunch(
            request.launchId, code, reason, request.program, request.deviceId, request.deviceKind.wire, request.deviceName,
        )

        /** A launch we never described: [config]'s entry on [device], as far as they are known. */
        fun of(config: SdkRunConfig?, device: FlutterDevice?, code: String, reason: String) = SkippedLaunch(
            UUID.randomUUID().toString(), code, reason, config?.fields?.filePath?.takeIf { it.isNotBlank() }, device?.deviceId(),
            device?.let { RunArgs.deviceKind(it.deviceId(), it.platform(), it.platformType(), it.emulator()).wire }, device?.deviceName(),
        )
    }
}

/** A started app, as far as "stop and start again" needs it. [IdeApp] is the real one. */
interface StartedApp {
    /** Asks it to stop; completes when its process has ended. */
    fun stop(): CompletableFuture<*>
    /** Launches the same configuration again, the same way (Run or Debug). On the UI thread. */
    fun start()
}

class IdeApp(private val env: ExecutionEnvironment, private val handler: ProcessHandler) : StartedApp {
    override fun stop(): CompletableFuture<*> {
        val over = CompletableFuture<Any?>()
        handler.addProcessListener(object : ProcessListener {
            override fun processTerminated(event: ProcessEvent) { over.complete(null) }
        })
        if (handler.isProcessTerminated) over.complete(null) else handler.destroyProcess()
        return over
    }

    // What the Rerun button does with an app that has ended: our runner prepares the launch anew.
    override fun start() {
        if (env.project.isDisposed) throw RpcException("The project of this app isn't open any more.", "state")
        ExecutionUtil.restart(env)
    }
}

/** One per IDE, like the sidecar. */
@Service(Service.Level.APP)
class RunningApps(
    /** A request to the sidecar if it runs; called in order, off the UI thread. */
    private val send: (method: String, params: Any) -> Unit,
    /** The running sidecar; null when there is none. */
    private val sidecar: () -> Any?,
    private val background: Executor,
    private val ui: Executor,
    private val later: (ms: Long, block: () -> Unit) -> Future<*>,
) : Disposable {
    @Suppress("unused") // the platform's
    constructor() : this(
        { method, params -> SidecarProcess.getInstance().notifyIfRunning(method, params) },
        { SidecarProcess.getInstance().current },
        AppExecutorUtil.createBoundedApplicationPoolExecutor("Flutter Intercept apps", 1),
        { ApplicationManager.getApplication().invokeLater(it) },
        { ms, block -> AppExecutorUtil.getAppScheduledExecutorService().schedule(block, ms, TimeUnit.MILLISECONDS) },
    ) {
        ApplicationManager.getApplication().messageBus.connect(this).subscribe(SidecarListener.TOPIC, object : SidecarListener {
            override fun ready(init: InitResult) = sidecarReady()
        })
    }

    private class Session(val launch: SkippedLaunch, val intercepted: Boolean, val app: StartedApp) {
        /** The sidecar that knows of it. */
        @Volatile var known: Any? = null
        val restarting = AtomicBoolean(false)
    }

    private val sessions = ConcurrentHashMap<String, Session>()

    /** A launch we leave alone, whether an app comes of it or not. */
    fun skipped(launch: SkippedLaunch) = background.execute { send("launchSkipped", launch.params()) }

    /** An app or a test that runs without us. */
    fun started(sessionId: String, launch: SkippedLaunch, app: StartedApp) {
        sessions[sessionId] = Session(launch, false, app)
        background.execute { tell(sessionId) }
    }

    /** An app of ours: SessionWatcher tells the sidecar about it. */
    fun intercepted(sessionId: String, launch: SkippedLaunch, app: StartedApp) {
        sessions[sessionId] = Session(launch, true, app).also { it.known = sidecar() }
    }

    fun ended(sessionId: String) {
        val session = sessions.remove(sessionId) ?: return
        if (!session.intercepted) background.execute { send("sessionEnded", mapOf("sessionId" to sessionId)) }
    }

    /** A new sidecar knows nothing of what runs, and its proxy has never heard of the apps of the one before. */
    fun sidecarReady() = background.execute { sessions.keys.forEach(::tell) }

    private fun tell(sessionId: String) {
        val session = sessions[sessionId] ?: return
        val now = sidecar() ?: return
        if (session.known === now) return
        session.known = now
        send("launchSkipped", session.launch.params())
        send("sessionStarted", mapOf("launchId" to session.launch.launchId, "sessionId" to sessionId))
    }

    /**
     * Stops the app of [sessionId] and launches it again: a hot restart keeps the entry it was started with. Completes when it is being
     * launched, or with an [RpcException] whose message is for the user. Never blocks.
     */
    fun startAgain(sessionId: String): CompletableFuture<Any?> {
        val session = sessions[sessionId] ?: return CompletableFuture.failedFuture(RpcException("This app isn't running any more. Start it again.", "not_found"))
        if (!session.restarting.compareAndSet(false, true)) return CompletableFuture.failedFuture(RpcException("The app is already being stopped.", "state"))
        val done = CompletableFuture<Any?>()
        val limit = later(STOP_LIMIT_MS) {
            done.completeExceptionally(RpcException("The app did not stop within ${STOP_LIMIT_MS / 1000} seconds. Stop it yourself, then start it again.", "timeout"))
        }
        done.whenComplete { _, _ ->
            limit.cancel(false)
            session.restarting.set(false)
        }
        // Stopping writes to the app's process.
        background.execute {
            try {
                session.app.stop().whenComplete { _, _ ->
                    ui.execute {
                        if (done.isDone) return@execute // too late: the user was told to do it
                        try {
                            session.app.start()
                            done.complete(null)
                        } catch (e: Throwable) {
                            done.completeExceptionally(e as? RpcException ?: failed(e))
                        }
                    }
                }
            } catch (e: Throwable) {
                done.completeExceptionally(failed(e))
            }
        }
        return done
    }

    private fun failed(e: Throwable): RpcException {
        LOG.warn("Flutter Intercept: an app was not started again: ${e.javaClass.simpleName}: ${e.message}")
        return RpcException("The app could not be started again. Start it with Run or Debug.", "state")
    }

    override fun dispose() = sessions.clear()

    companion object {
        private val LOG = Logger.getInstance(RunningApps::class.java)
        const val STOP_LIMIT_MS = 30_000L
        /** On an [ExecutionEnvironment] that is launched without us. */
        val SKIPPED: Key<SkippedLaunch> = Key.create("flutterIntercept.skippedLaunch")

        fun getInstance(): RunningApps = ApplicationManager.getApplication().getService(RunningApps::class.java)
    }
}

/** Apps and tests that are started without us: launches we left alone, and those that never come to our runner. */
class SkippedRunListener(private val project: Project) : ExecutionListener {
    override fun processStarted(executorId: String, env: ExecutionEnvironment, handler: ProcessHandler) {
        if (env.getUserData(InterceptLaunchService.PREPARED) != null) return
        val launch = env.getUserData(RunningApps.SKIPPED) ?: foreign(env.runProfile) ?: return
        val sessionId = UUID.randomUUID().toString()
        val apps = RunningApps.getInstance()
        apps.started(sessionId, launch, IdeApp(env, handler))
        handler.addProcessListener(object : ProcessListener {
            override fun processTerminated(event: ProcessEvent) = apps.ended(sessionId)
        })
        if (handler.isProcessTerminated) apps.ended(sessionId)
    }

    private fun foreign(profile: RunProfile): SkippedLaunch? {
        val (code, reason) = reasonFor(profile.javaClass) ?: return null
        val config = profile as? SdkRunConfig
        val device = if (config == null) null else try {
            io.flutter.run.daemon.DeviceService.getInstance(project).selectedDevice
        } catch (_: Exception) { null }
        return SkippedLaunch.of(config, device, code, reason)
    }

    companion object {
        /** By name, with its superclasses: the Dart plugin's configurations aren't API, and Flutter's come and go. */
        private val BY_NAME = mapOf(
            "io.flutter.run.test.TestConfig" to (LaunchCode.TEST to "a test"),
            "io.flutter.run.bazelTest.BazelTestConfig" to (LaunchCode.TEST to "a test"),
            "com.jetbrains.lang.dart.ide.runner.test.DartTestRunConfiguration" to (LaunchCode.TEST to "a test"),
            "io.flutter.run.bazel.BazelRunConfig" to (LaunchCode.SKIPPED to "Bazel launches aren't intercepted"),
            "com.jetbrains.lang.dart.ide.runner.server.DartCommandLineRunConfiguration" to (LaunchCode.SKIPPED to "a Dart program without Flutter isn't intercepted in this IDE"),
        )

        /** Code and reason for a launch that never came to our runner; null: nothing with Flutter or Dart. */
        fun reasonFor(profile: Class<*>): Pair<String, String>? {
            if (SdkAttachConfig::class.java.isAssignableFrom(profile)) return LaunchCode.ATTACHED to "attached to a running app"
            if (SdkRunConfig::class.java.isAssignableFrom(profile)) return LaunchCode.SKIPPED to "another runner than ours started it"
            return generateSequence(profile) { it.superclass }.firstNotNullOfOrNull { BY_NAME[it.name] }
        }
    }
}
