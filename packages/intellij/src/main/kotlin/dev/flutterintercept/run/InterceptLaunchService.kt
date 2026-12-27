// CONTRACTS §15.1 "Run integration": prepares one Flutter launch through the sidecar and runs a patched copy of
// the run configuration. The user's saved configuration is never modified (docs/spikes/intellij-run.md).
package dev.flutterintercept.run

import com.intellij.execution.ExecutionException
import com.intellij.execution.ExecutionListener
import com.intellij.execution.ExecutionManager
import com.intellij.execution.process.ProcessEvent
import com.intellij.execution.process.ProcessHandler
import com.intellij.execution.process.ProcessListener
import com.intellij.execution.process.ProcessOutputType
import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.execution.runners.ExecutionEnvironmentBuilder
import com.intellij.execution.runners.ExecutionUtil
import com.intellij.execution.runners.ProgramRunner
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Key
import com.intellij.util.concurrency.AppExecutorUtil
import dev.flutterintercept.api.InterceptSidecar
import dev.flutterintercept.api.LaunchCode
import dev.flutterintercept.api.LaunchPlan
import dev.flutterintercept.api.LaunchRequest
import dev.flutterintercept.core.Notifications
import dev.flutterintercept.settings.InterceptSettings
import io.flutter.run.FlutterDevice
import io.flutter.run.FlutterLaunchMode
import io.flutter.run.SdkAttachConfig
import io.flutter.run.SdkFields
import io.flutter.run.SdkRunConfig
import io.flutter.run.common.RunMode
import io.flutter.run.daemon.DeviceService
import io.flutter.run.daemon.FlutterApp
import java.lang.ref.WeakReference
import java.nio.file.Files
import java.nio.file.Path
import java.util.Collections
import java.util.UUID
import java.util.WeakHashMap
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean

/** A launch we patched: carried on the patched [ExecutionEnvironment] so the process can be tied to the sidecar. */
data class PreparedLaunch(
    val launchId: String, val deviceId: String?, val configName: String, val flutterMode: String,
    /** What the sidecar is told when it was restarted meanwhile, and how to start the app again (CONTRACTS §28.1). */
    val outlived: SkippedLaunch? = null,
)

/** What [InterceptLaunchService.describe] decided before asking the sidecar. */
sealed class LaunchInput {
    data class Ready(val request: LaunchRequest, val appDir: Path, val original: SdkRunConfig) : LaunchInput()
    /** [code]: one of [LaunchCode]'s. */
    data class Unchanged(val reason: String, val code: String = LaunchCode.SKIPPED) : LaunchInput()
}

@Service(Service.Level.PROJECT)
class InterceptLaunchService(private val project: Project) : Disposable {
    /** original → our long-lived copy (one per configuration, so Flutter's "same config again → hot restart" still works). */
    private val clones = Collections.synchronizedMap(WeakHashMap<SdkRunConfig, SdkRunConfig>())
    private val preparing = ConcurrentHashMap.newKeySet<Any>()
    private val lastReason = ConcurrentHashMap<String, String>()

    init {
        project.messageBus.connect(this).subscribe(ExecutionManager.EXECUTION_TOPIC, object : ExecutionListener {
            override fun processStarted(executorId: String, env: ExecutionEnvironment, handler: ProcessHandler) {
                val prepared = env.getUserData(PREPARED) ?: return
                try {
                    SessionWatcher(project, prepared, handler, IdeApp(env, handler)).attach()
                } catch (e: Throwable) {
                    if (e is ProcessCanceledException) throw e
                    LOG.warn("Flutter Intercept: could not watch the session of ${prepared.configName}: ${e.javaClass.simpleName}")
                }
            }
        })
    }

    /** The copy we launch for [config], if any (for `canRun` so the Flutter runner sees the running app). */
    fun cloneFor(config: SdkRunConfig): SdkRunConfig? = clones[config]

    /** The user's configuration behind [env]: our copy maps back to its original. */
    fun originalOf(env: ExecutionEnvironment): SdkRunConfig? = (env.runProfile as? SdkRunConfig)?.let(::originalOf)

    /** [config] itself, or the user's configuration when [config] is our copy. */
    fun originalOf(config: SdkRunConfig): SdkRunConfig = config.getUserData(ORIGINAL)?.get() ?: config

    /**
     * Whether the Flutter runner takes [config]. It looks up the running app by configuration identity, so it is shown
     * the copy we launched. When it refuses only because of that running app, we still take the launch ([launch] then
     * says why nothing starts): passed on, the Flutter runner would get the user's configuration, not recognize the
     * running app and start a second, unintercepted one next to it.
     */
    fun canRun(executorId: String, config: SdkRunConfig, delegate: ProgramRunner<*>): Boolean =
        delegate.canRun(executorId, cloneFor(originalOf(config)) ?: config) || isRunningAlready(executorId, config, delegate)

    /** The app we launched for [config] still starts, or runs in another mode (Run / Debug), on the selected device. */
    private fun isRunningAlready(executorId: String, config: SdkRunConfig, delegate: ProgramRunner<*>): Boolean {
        val original = originalOf(config)
        val clone = cloneFor(original) ?: return false
        return !delegate.canRun(executorId, clone) && delegate.canRun(executorId, original)
    }

    /**
     * Entry point (EDT): decide, prepare in the background (bounded), then run the patched copy — or the configuration
     * unchanged when anything says no or goes wrong (one log line says why).
     */
    fun launch(env: ExecutionEnvironment, delegate: ProgramRunner<*>) {
        env.putUserData(PREPARED, null) // a rerun copies user data: never reuse an old launch id
        env.putUserData(RunningApps.SKIPPED, null)
        val config = originalOf(env)
        if (config != null && isRunningAlready(env.executor.id, config, delegate)) {
            LOG.info("Flutter Intercept: ${config.name} is already starting or running in another mode; not starting it again")
            Notifications.notify(
                project, NotificationType.INFORMATION,
                "${config.name} is already starting or running on this device. Stop it before you start it in another mode.",
            )
            return
        }
        val input = try {
            describe(env, DeviceService.getInstance(project).selectedDevice)
        } catch (e: Throwable) {
            if (e is ProcessCanceledException) throw e
            LaunchInput.Unchanged("could not read the run configuration (${e.javaClass.simpleName}: ${e.message})", LaunchCode.FAILED)
        }
        if (input !is LaunchInput.Ready) {
            input as LaunchInput.Unchanged
            runUnchanged(env, delegate, input.reason, input.code)
            return
        }
        val key: Any = env.runnerAndConfigurationSettings ?: input.original
        if (!preparing.add(key)) {
            LOG.info("Flutter Intercept: a launch of ${input.original.name} is already being prepared; ignoring the repeated start")
            return
        }
        object : Task.Backgroundable(project, "Flutter Intercept: preparing launch", true) {
            @Volatile private var plan: LaunchPlan = LaunchPlan.Skip("not prepared")
            override fun run(indicator: ProgressIndicator) { plan = prepare(input.request, indicator) }
            override fun onSuccess() { preparing.remove(key); applyAndRun(env, delegate, input, plan) }
            override fun onCancel() { preparing.remove(key); runUnchanged(env, delegate, "launch preparation was cancelled", LaunchCode.SKIPPED, input.request) }
            override fun onThrowable(error: Throwable) {
                preparing.remove(key)
                runUnchanged(env, delegate, "preparing the launch failed (${error.javaClass.simpleName}: ${error.message})", LaunchCode.FAILED, input.request)
            }
        }.queue()
    }

    /**
     * Everything we can decide on the EDT without the sidecar (cheap: no I/O beyond a pubspec lookup). [device] is the
     * Flutter plugin's selected device, which `LaunchState.launch` launches on.
     */
    fun describe(env: ExecutionEnvironment, device: FlutterDevice?): LaunchInput {
        val original = originalOf(env) ?: return LaunchInput.Unchanged("not a Flutter run configuration")
        if (original is SdkAttachConfig) return LaunchInput.Unchanged("attach configuration", LaunchCode.ATTACHED)
        val fields = original.fields
        val userArgs = RunArgs.parse(fields.additionalArgs)
        val profiling = try { RunMode.fromEnv(env).isProfiling } catch (_: ExecutionException) { false }
        val mode = RunArgs.flutterMode(FlutterLaunchMode.fromEnv(env).name, profiling, userArgs)
        if (mode == "release") return LaunchInput.Unchanged("release build: never intercepted", LaunchCode.RELEASE)
        val filePath = fields.filePath?.takeIf { it.isNotBlank() } ?: return LaunchInput.Unchanged("no Dart entrypoint set (Flutter will report it)")
        val entry = Path.of(filePath)
        val appDir = RunArgs.findPubspecRoot(entry) ?: return LaunchInput.Unchanged("the entrypoint is not inside a pub package")
        val program = RunArgs.targetOf(userArgs)?.let { appDir.resolve(it).normalize() } ?: entry.toAbsolutePath().normalize()
        if (device == null) return LaunchInput.Unchanged("no Flutter device selected (Flutter will report it)")
        val kind = RunArgs.deviceKind(device.deviceId(), device.platform(), device.platformType(), device.emulator())
        val request = LaunchRequest(
            launchId = UUID.randomUUID().toString(),
            projectRoot = appDir.toString(),
            program = program.toString(),
            deviceId = device.deviceId(),
            deviceKind = kind,
            flutterMode = mode,
            additionalArgs = userArgs,
            deviceName = device.deviceName(),
        )
        return LaunchInput.Ready(request, appDir, original)
    }

    /** Background: the sidecar's plan within [PREPARE_BUDGET_MS], else Skip. Never throws. */
    fun prepare(request: LaunchRequest, indicator: ProgressIndicator?): LaunchPlan {
        val future: Future<LaunchPlan> = AppExecutorUtil.getAppExecutorService().submit<LaunchPlan> {
            // prepareLaunch checks the on/off setting and starts the sidecar itself, all within its own ≤ 10 s.
            InterceptSidecar.getInstance(project).prepareLaunch(request)
        }
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(PREPARE_BUDGET_MS)
        while (true) {
            if (indicator?.isCanceled == true) { future.cancel(true); return LaunchPlan.Skip("launch preparation was cancelled", LaunchCode.SKIPPED) }
            val left = deadline - System.nanoTime()
            if (left <= 0) { future.cancel(true); return LaunchPlan.Skip("the sidecar did not answer within ${PREPARE_BUDGET_MS / 1000} s") }
            try {
                return future.get(minOf(left, TimeUnit.MILLISECONDS.toNanos(100)), TimeUnit.NANOSECONDS)
            } catch (_: TimeoutException) {
                // poll again (cancellation / deadline)
            } catch (e: java.util.concurrent.ExecutionException) {
                val cause = e.cause ?: e
                return LaunchPlan.Skip("prepareLaunch failed (${cause.javaClass.simpleName}: ${cause.message})")
            } catch (e: InterruptedException) {
                future.cancel(true)
                Thread.currentThread().interrupt()
                return LaunchPlan.Skip("launch preparation was interrupted")
            }
        }
    }

    /** EDT: run the patched copy for a Rewrite plan; Skip or any failure runs the configuration unchanged. */
    fun applyAndRun(env: ExecutionEnvironment, delegate: ProgramRunner<*>, input: LaunchInput.Ready, plan: LaunchPlan) {
        if (project.isDisposed) return
        val rewrite = when (plan) {
            is LaunchPlan.Skip -> { runUnchanged(env, delegate, plan.reason, plan.code, input.request); return }
            is LaunchPlan.Rewrite -> plan
        }
        val patchedEnv = try {
            patchedEnvironment(env, input, rewrite)
        } catch (e: Throwable) {
            if (e is ProcessCanceledException) throw e
            runUnchanged(env, delegate, "could not patch the launch (${e.javaClass.simpleName}: ${e.message})", LaunchCode.FAILED, input.request)
            return
        }
        try {
            delegate.execute(patchedEnv)
            lastReason.remove(input.original.name)
            // Never log the args: on physical iPhones the proxy define carries the LAN token.
            LOG.info(
                "Flutter Intercept: ${input.original.name} on ${input.request.deviceId ?: "?"} (${input.request.deviceKind.wire}, " +
                    "${input.request.flutterMode}) runs ${rewrite.program}" + (rewrite.note?.let { " — $it" } ?: ""),
            )
        } catch (e: Throwable) {
            if (e is ProcessCanceledException) throw e
            runUnchanged(env, delegate, "the patched launch failed to start (${e.javaClass.simpleName}: ${e.message})", LaunchCode.FAILED, input.request)
        }
    }

    /** The environment for the patched copy: same settings, executor, target and runner (ours, so a rerun prepares again). */
    fun patchedEnvironment(env: ExecutionEnvironment, input: LaunchInput.Ready, rewrite: LaunchPlan.Rewrite): ExecutionEnvironment {
        val program = Path.of(rewrite.program)
        if (!Files.isRegularFile(program)) error("the generated entry does not exist: $program")
        val args = RunArgs.patchedArgs(rewrite.additionalArgs, program, Path.of(input.request.program), input.appDir)
        val clone = patchedClone(input.original, args)
        val patched = environmentFor(env, clone)
        patched.putUserData(PREPARED, PreparedLaunch(
            input.request.launchId, input.request.deviceId, input.original.name, input.request.flutterMode,
            SkippedLaunch.of(input.request, LaunchCode.STARTED_BEFORE, "the app was started before Flutter Intercept was restarted"),
        ))
        return patched
    }

    /** [env] with [config] as its profile: same settings, executor, target and runner. */
    private fun environmentFor(env: ExecutionEnvironment, config: SdkRunConfig): ExecutionEnvironment =
        ExecutionEnvironmentBuilder(env)
            .runProfile(config)
            .executionId(env.executionId)
            .apply { env.dataContext?.let { dataContext(it) } }
            .build(env.callback) // public `build(Callback)`: keeps a caller's callback (`setCallback` is internal API)

    /** Our copy of [original] with [args] as its additional args. [original] itself is only read. */
    fun patchedClone(original: SdkRunConfig, args: List<String>): SdkRunConfig = launchCopy(original, RunArgs.join(args))

    /**
     * The one copy we launch for [original], intercepted or not. The Flutter plugin recognizes its running app by
     * configuration identity, then compares the commands: the same → hot restart, another → it stops the app and starts
     * the new command. With two identities, turning interception on or off started a second app next to the first.
     */
    private fun launchCopy(original: SdkRunConfig, additionalArgs: String?): SdkRunConfig {
        val clone = synchronized(clones) {
            clones.getOrPut(original) {
                (original.clone() as SdkRunConfig).also { it.putUserData(ORIGINAL, WeakReference(original)) }
            }
        }
        clone.name = original.name
        clone.fields = copyFields(original.fields).also { it.additionalArgs = additionalArgs }
        return clone
    }

    /** EDT: what the user's configuration says, exactly as saved, with the reason logged once per change. */
    fun runUnchanged(env: ExecutionEnvironment, delegate: ProgramRunner<*>, reason: String, code: String, request: LaunchRequest? = null) {
        if (project.isDisposed) return
        val original = originalOf(env)
        val name = original?.name ?: env.runProfile.name
        if (lastReason.put(name, reason) != reason) LOG.info("Flutter Intercept: not intercepting $name: $reason")
        else LOG.debug("Flutter Intercept: not intercepting $name: $reason")
        val target = if (original == null) env else try {
            environmentFor(env, launchCopy(original, original.fields.additionalArgs))
        } catch (e: Throwable) {
            if (e is ProcessCanceledException) throw e
            LOG.warn("Flutter Intercept: could not copy $name (${e.javaClass.simpleName}); launching the configuration itself")
            if (original === env.runProfile) env else environmentFor(env, original)
        }
        target.putUserData(PREPARED, null)
        val skipped = if (request != null) SkippedLaunch.of(request, code, reason)
        else SkippedLaunch.of(original, try { DeviceService.getInstance(project).selectedDevice } catch (_: Exception) { null }, code, reason)
        target.putUserData(RunningApps.SKIPPED, skipped)
        RunningApps.getInstance().skipped(skipped)
        try {
            delegate.execute(target)
        } catch (e: ExecutionException) {
            ExecutionUtil.handleExecutionError(target, e)
        }
    }

    override fun dispose() {
        clones.clear()
    }

    companion object {
        private val LOG = Logger.getInstance(InterceptLaunchService::class.java)
        const val PREPARE_BUDGET_MS = 12_000L
        val PREPARED: Key<PreparedLaunch> = Key.create("flutterIntercept.preparedLaunch")
        val ORIGINAL: Key<WeakReference<SdkRunConfig>> = Key.create("flutterIntercept.originalConfiguration")

        fun getInstance(project: Project): InterceptLaunchService = project.getService(InterceptLaunchService::class.java)

        fun copyFields(source: SdkFields): SdkFields = SdkFields().also {
            it.filePath = source.filePath
            it.buildFlavor = source.buildFlavor
            it.additionalArgs = source.additionalArgs
            it.attachArgs = source.attachArgs
            it.envs = LinkedHashMap(source.envs)
        }
    }
}

/** Ties a patched launch's process to the sidecar: `sessionStarted` when the app runs, `sessionEnded` when it ends. */
class SessionWatcher(
    private val project: Project,
    private val prepared: PreparedLaunch,
    private val handler: ProcessHandler,
    private val app: StartedApp? = null,
) : ProcessListener {
    private val events = DaemonEvents()
    private val sessionId = UUID.randomUUID().toString()
    private val started = AtomicBoolean(false)
    private val ended = AtomicBoolean(false)
    private val restarts = AppRestarts.getInstance()
    /** The sidecar has to hear of the session, its output and its end in this order. */
    private val calls = AppExecutorUtil.createBoundedApplicationPoolExecutor("Flutter Intercept session", 1)
    private val output = SessionOutput(
        later = { ms, block -> AppExecutorUtil.getAppScheduledExecutorService().schedule({ calls.execute(block) }, ms, TimeUnit.MILLISECONDS) },
        send = { text -> if (project.isDisposed) CompletableFuture.completedFuture(null) else InterceptSidecar.getInstance(project).sessionOutput(sessionId, text) },
        enabled = { InterceptSettings.getInstance().state.appErrors },
        log = { LOG.info("Flutter Intercept: ${prepared.configName} $it") },
    )

    fun attach() {
        handler.addProcessListener(this)
        // Second trigger in case stdout is not seen: the Flutter plugin's own app state.
        FlutterApp.fromProcess(handler)?.let { app ->
            app.addStateListener(object : FlutterApp.FlutterAppListener {
                override fun stateChanged(newState: FlutterApp.State?) {
                    if (newState == FlutterApp.State.STARTED) start(app)
                }
            })
            if (app.isStarted) start(app)
        }
        if (handler.isProcessTerminated) end()
    }

    override fun onTextAvailable(event: ProcessEvent, outputType: Key<*>) {
        val text = event.text ?: return
        val isError = ProcessOutputType.isStderr(outputType)
        if (!isError && !ProcessOutputType.isStdout(outputType)) return // not the IDE's own lines (the command)
        output.feed(text, isError)
        if (!isError && events.feed(text)) start(FlutterApp.fromProcess(handler))
    }

    override fun processTerminated(event: ProcessEvent) = end()

    private fun start(app: FlutterApp?) {
        if (!started.compareAndSet(false, true)) return
        val uri = events.vmServiceUri ?: try { app?.connector?.webSocketUrl } catch (_: Throwable) { null }
        val web = events.webLaunchUrl
        restarts.started(sessionId, prepared.configName, prepared.flutterMode) { FlutterPluginApp.of(handler) }
        if (this.app != null && prepared.outlived != null) RunningApps.getInstance().intercepted(sessionId, prepared.outlived, this.app)
        if (ended.get()) forget() // the process ended meanwhile
        call {
            it.sessionStarted(prepared.launchId, sessionId, prepared.deviceId, uri, web)
            output.open()
        }
    }

    private fun end() {
        if (!started.get() || !ended.compareAndSet(false, true)) return
        forget()
        call {
            output.close()
            it.sessionEnded(sessionId)
        }
    }

    private fun forget() {
        restarts.ended(sessionId)
        RunningApps.getInstance().ended(sessionId)
    }

    /** Off the process reader thread; failures are logged without URIs or tokens. */
    private fun call(block: (InterceptSidecar) -> Unit) {
        calls.execute {
            if (project.isDisposed) return@execute
            try {
                block(InterceptSidecar.getInstance(project))
            } catch (e: Throwable) {
                if (e is ProcessCanceledException) return@execute
                LOG.info("Flutter Intercept: session update for ${prepared.configName} failed (${e.javaClass.simpleName})")
            }
        }
    }

    private companion object {
        val LOG = Logger.getInstance(SessionWatcher::class.java)
    }
}
