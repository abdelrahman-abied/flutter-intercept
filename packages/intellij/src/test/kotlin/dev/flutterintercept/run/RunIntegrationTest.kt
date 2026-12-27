package dev.flutterintercept.run

import com.intellij.execution.executors.DefaultRunExecutor
import com.intellij.execution.process.NopProcessHandler
import com.intellij.execution.process.OSProcessHandler
import com.intellij.execution.process.ProcessOutputTypes
import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.execution.runners.ExecutionEnvironmentBuilder
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import com.intellij.testFramework.replaceService
import dev.flutterintercept.api.DeviceKind
import dev.flutterintercept.api.InterceptSidecar
import dev.flutterintercept.api.LaunchPlan
import dev.flutterintercept.api.LaunchRequest
import dev.flutterintercept.sidecar.RpcException
import dev.flutterintercept.sidecar.SidecarProcess
import dev.flutterintercept.settings.InterceptSettingsState
import dev.flutterintercept.ui.UiRequestHandler
import io.flutter.pub.PubRoot
import io.flutter.run.FlutterDevice
import io.flutter.run.FlutterLaunchMode
import io.flutter.run.FlutterRunConfigurationType
import io.flutter.run.SdkRunConfig
import io.flutter.run.common.RunMode
import io.flutter.sdk.FlutterSdk
import java.io.File
import java.net.URI
import java.net.http.HttpClient
import java.net.http.WebSocket
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionStage
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit

/**
 * CONTRACTS §15.1 run integration against the real Flutter plugin classes (docs/spikes/intellij-run.md).
 *
 * The device test runs only with `FI_RUN_DEVICE=<flutter device id>` and `FI_RUN_APP=<pub-get'd Flutter app dir that
 * contains .dart_tool/flutter_intercept/entry_lib__main.dart>`; the Flutter SDK comes from `FLUTTER_ROOT` or PATH.
 */
class RunIntegrationTest : BasePlatformTestCase() {
    private lateinit var app: Path
    private val emulator = FlutterDevice("emulator-5554", "sdk gphone64 arm64", "android-arm64", true, "mobile", "android", true)

    override fun setUp() {
        super.setUp()
        app = Files.createTempDirectory("fi-run-app")
        Files.writeString(app.resolve("pubspec.yaml"), "name: fi_run_app\ndependencies:\n  flutter:\n    sdk: flutter\n")
        Files.writeString(Files.createDirectories(app.resolve("lib")).resolve("main.dart"), "void main() {}\n")
        Files.writeString(
            Files.createDirectories(app.resolve(".dart_tool/flutter_intercept")).resolve("entry_lib__main.dart"),
            "import 'package:fi_run_app/main.dart' as target;\nvoid main() => target.main();\n",
        )
    }

    override fun tearDown() {
        try { app.toFile().deleteRecursively() } finally { super.tearDown() }
    }

    private fun config(dir: Path = app, args: String? = "--dart-define=USER=1 \"--dart-define=SPACED=a b\""): SdkRunConfig {
        val config = FlutterRunConfigurationType.getInstance().factory.createTemplateConfiguration(project) as SdkRunConfig
        config.name = "main.dart"
        config.fields = InterceptLaunchService.copyFields(config.fields).also {
            it.filePath = dir.resolve("lib/main.dart").toString()
            it.additionalArgs = args
        }
        return config
    }

    private fun env(config: SdkRunConfig): ExecutionEnvironment =
        ExecutionEnvironmentBuilder(project, DefaultRunExecutor.getRunExecutorInstance())
            .runProfile(config).runner(InterceptFlutterRunner()).build()

    private fun service() = InterceptLaunchService.getInstance(project)

    fun testRunnerIsRegisteredBeforeFlutters() {
        val ids = com.intellij.execution.runners.ProgramRunner.PROGRAM_RUNNER_EP.extensionList.map { it.runnerId }
        assertTrue(ids.toString(), ids.indexOf(InterceptFlutterRunner.ID) in 0 until ids.indexOf(InterceptFlutterRunner.FLUTTER_RUNNER_ID))
        assertNotNull(InterceptFlutterRunner.flutterRunner())
        // ProgramRunner.getRunner takes the first runner whose canRun is true; ours mirrors Flutter's (which also needs a
        // configured Flutter SDK, absent in a light test project) for the executors it supports, and never takes attach.
        val config = config()
        val ours = InterceptFlutterRunner()
        val flutter = InterceptFlutterRunner.flutterRunner()!!
        for (executor in listOf(DefaultRunExecutor.EXECUTOR_ID, com.intellij.execution.executors.DefaultDebugExecutor.EXECUTOR_ID)) {
            assertEquals(flutter.canRun(executor, config), ours.canRun(executor, config))
        }
        assertFalse(ours.canRun("Coverage", config))
        assertFalse(ours.canRun(DefaultRunExecutor.EXECUTOR_ID, io.flutter.run.SdkAttachConfig(config)))
    }

    fun testDescribeBuildsTheLaunchRequest() {
        val input = service().describe(env(config()), emulator)
        input as LaunchInput.Ready
        assertEquals(app.resolve("lib/main.dart").toString(), input.request.program)
        assertEquals(app.toString(), input.request.projectRoot)
        assertEquals("emulator-5554", input.request.deviceId)
        assertEquals(DeviceKind.ANDROID_EMULATOR, input.request.deviceKind)
        assertEquals("debug", input.request.flutterMode)
        assertEquals(emulator.deviceName(), input.request.deviceName)
        assertEquals(listOf("--dart-define=USER=1", "--dart-define=SPACED=a b"), input.request.additionalArgs)
    }

    fun testUserTargetIsTheProgram() {
        val input = service().describe(env(config(args = "-t lib/main_dev.dart")), emulator) as LaunchInput.Ready
        assertEquals(app.resolve("lib/main_dev.dart").toString(), input.request.program)
    }

    fun testReleaseAndMissingDeviceAreNeverIntercepted() {
        val release = env(config())
        FlutterLaunchMode.addToEnvironment(release, FlutterLaunchMode.RELEASE)
        assertEquals(LaunchInput.Unchanged("release build: never intercepted", "release"), service().describe(release, emulator))
        assertEquals(LaunchInput.Unchanged("release build: never intercepted", "release"), service().describe(env(config(args = "--release")), emulator))
        assertTrue(service().describe(env(config()), null) is LaunchInput.Unchanged)
    }

    fun testPatchedEnvironmentNeverTouchesTheSavedConfiguration() {
        val original = config()
        val before = original.fields.additionalArgs
        val env = env(original)
        val input = service().describe(env, emulator) as LaunchInput.Ready
        val entry = app.resolve(".dart_tool/flutter_intercept/entry_lib__main.dart").toString()
        val sidecarArgs = input.request.additionalArgs + "--dart-define=FLUTTER_INTERCEPT_PROXY=10.0.2.2:8899"
        val patched = service().patchedEnvironment(env, input, LaunchPlan.Rewrite(entry, sidecarArgs, null))

        val clone = patched.runProfile as SdkRunConfig
        assertNotSame(original, clone)
        assertEquals(before, original.fields.additionalArgs)
        assertEquals(app.resolve("lib/main.dart").toString(), clone.fields.filePath)
        assertEquals(sidecarArgs + "--target=.dart_tool/flutter_intercept/entry_lib__main.dart", RunArgs.parse(clone.fields.additionalArgs))
        assertSame(original, service().originalOf(patched))
        assertEquals(InterceptFlutterRunner.ID, patched.runner.runnerId)
        assertEquals(input.request.launchId, patched.getUserData(InterceptLaunchService.PREPARED)?.launchId)
        // One copy per configuration: Flutter's "run the same config again → hot restart" finds the running app.
        val again = service().patchedEnvironment(env(original), input, LaunchPlan.Rewrite(entry, sidecarArgs, null))
        assertSame(clone, again.runProfile)
        assertSame(clone, service().cloneFor(original))
        // A caller's ProgramRunner.Callback survives the swap.
        val callback = com.intellij.execution.runners.ProgramRunner.Callback { }
        val withCallback = ExecutionEnvironmentBuilder(project, DefaultRunExecutor.getRunExecutorInstance())
            .runProfile(original).runner(InterceptFlutterRunner()).build(callback)
        assertSame(callback, service().patchedEnvironment(withCallback, input, LaunchPlan.Rewrite(entry, sidecarArgs, null)).callback)
    }

    fun testFlutterPluginBuildsThePatchedCommandLine() {
        val sdk = flutterSdk() ?: return println("SKIP: no Flutter SDK (FLUTTER_ROOT / PATH)")
        val original = config()
        val env = env(original)
        val input = service().describe(env, emulator) as LaunchInput.Ready
        val entry = app.resolve(".dart_tool/flutter_intercept/entry_lib__main.dart").toString()
        val sidecarArgs = input.request.additionalArgs + "--dart-define=FLUTTER_INTERCEPT_PROXY=10.0.2.2:8899"
        val clone = service().patchedEnvironment(env, input, LaunchPlan.Rewrite(entry, sidecarArgs, null)).runProfile as SdkRunConfig

        val line = commandLine(sdk, app, clone, emulator)
        val params = line.parametersList.list
        println("flutter " + params.joinToString(" "))
        assertEquals(app.toFile().canonicalFile, line.workDirectory.canonicalFile)
        assertEquals(
            listOf(
                // --start-paused in Run mode too: the Flutter plugin resumes the isolate itself.
                "run", "--machine", "--track-widget-creation", "--device-id=emulator-5554", "--start-paused",
                "--dart-define=USER=1", "--dart-define=SPACED=a b", "--dart-define=FLUTTER_INTERCEPT_PROXY=10.0.2.2:8899",
                "--target=.dart_tool/flutter_intercept/entry_lib__main.dart", "lib/main.dart",
            ),
            params.dropWhile { it != "run" },
        )
    }

    /** The app we launched still starts, or runs in the other mode: Flutter's runner refuses our copy but not the original. */
    fun testARunningAppIsNeverStartedASecondTimeUnintercepted() {
        val original = config()
        val executor = DefaultRunExecutor.EXECUTOR_ID
        val delegate = FakeFlutterRunner()
        assertTrue(service().canRun(executor, original, delegate))
        val input = service().describe(env(original), emulator) as LaunchInput.Ready
        val clone = service().patchedEnvironment(env(original), input, LaunchPlan.Rewrite(input.request.program, emptyList(), null)).runProfile
        assertTrue(service().canRun(executor, original, delegate))

        delegate.refuse = { it === clone }
        // Ours takes the launch: the next runner in line is Flutter's, which would start the original next to the app.
        assertTrue(service().canRun(executor, original, delegate))
        assertTrue(service().canRun(executor, clone as SdkRunConfig, delegate))
        val shown = CopyOnWriteArrayList<String>()
        project.messageBus.connect(testRootDisposable).subscribe(
            com.intellij.notification.Notifications.TOPIC,
            object : com.intellij.notification.Notifications {
                override fun notify(notification: com.intellij.notification.Notification) { shown.add(notification.content) }
            },
        )
        service().launch(env(original), delegate)
        com.intellij.testFramework.PlatformTestUtil.dispatchAllInvocationEventsInIdeEventQueue()
        assertEquals(emptyList<Any>(), delegate.executed)
        assertEquals(listOf("main.dart is already starting or running on this device. Stop it before you start it in another mode."), shown.toList())

        // Refused for every configuration (no Dart SDK, …): not ours either.
        delegate.refuse = { true }
        assertFalse(service().canRun(executor, original, delegate))
    }

    /**
     * The Flutter runner recognizes a running app by configuration identity, then compares the commands (same → hot
     * restart, other → stops it and starts the new one). With and without interception must therefore be one identity.
     */
    fun testTurningInterceptionOnOrOffKeepsTheIdentityOfTheRunningApp() {
        val original = config()
        val saved = original.fields.additionalArgs
        val delegate = FakeFlutterRunner()
        val input = service().describe(env(original), emulator) as LaunchInput.Ready
        val entry = app.resolve(".dart_tool/flutter_intercept/entry_lib__main.dart").toString()
        val on = LaunchPlan.Rewrite(entry, input.request.additionalArgs + "--dart-define=FLUTTER_INTERCEPT_PROXY=10.0.2.2:8899", null)
        val off = LaunchPlan.Skip("Flutter Intercept is off")

        service().applyAndRun(env(original), delegate, input, off)
        val plain = delegate.executed.last() as SdkRunConfig
        // Exactly what is saved, but a copy: the user's configuration itself is never handed out or changed.
        assertNotSame(original, plain)
        assertEquals(saved, plain.fields.additionalArgs)
        assertEquals(original.fields.filePath, plain.fields.filePath)
        assertEquals(original.name, plain.name)
        assertNull(delegate.environments.last().getUserData(InterceptLaunchService.PREPARED))

        service().applyAndRun(env(original), delegate, input, on)
        assertSame(plain, delegate.executed.last())
        assertTrue(plain.fields.additionalArgs!!.contains("FLUTTER_INTERCEPT_PROXY"))
        assertNotNull(delegate.environments.last().getUserData(InterceptLaunchService.PREPARED))

        // Off again, from a rerun of our copy (the tool window's Rerun): nothing of ours is left in the arguments.
        service().applyAndRun(delegate.environments.last(), delegate, input, off)
        assertSame(plain, delegate.executed.last())
        assertEquals(saved, plain.fields.additionalArgs)
        assertNull(delegate.environments.last().getUserData(InterceptLaunchService.PREPARED))
        assertEquals(saved, original.fields.additionalArgs)
        assertEquals(3, delegate.executed.size)
    }

    private class FakeFlutterRunner : com.intellij.execution.runners.ProgramRunner<com.intellij.execution.configurations.RunnerSettings> {
        var refuse: (com.intellij.execution.configurations.RunProfile) -> Boolean = { false }
        val executed = CopyOnWriteArrayList<com.intellij.execution.configurations.RunProfile>()
        val environments = CopyOnWriteArrayList<ExecutionEnvironment>()
        override fun getRunnerId() = "FakeFlutterRunner"
        override fun canRun(executorId: String, profile: com.intellij.execution.configurations.RunProfile) = !refuse(profile)
        override fun execute(environment: ExecutionEnvironment) { executed.add(environment.runProfile); environments.add(environment) }
    }

    fun testSessionWatcherReportsStartAndEnd() {
        val calls = CopyOnWriteArrayList<String>()
        project.replaceService(InterceptSidecar::class.java, recordingSidecar(calls), testRootDisposable)
        val handler = NopProcessHandler()
        SessionWatcher(project, PreparedLaunch("L1", "chrome", "main.dart", "debug"), handler).attach()
        handler.startNotify()
        handler.notifyTextAvailable("[{\"event\":\"app.webLaunchUrl\",\"params\":{\"url\":\"http://localhost:5/\",\"launched\":true}}]\n", ProcessOutputTypes.STDOUT)
        handler.notifyTextAvailable("[{\"event\":\"app.debugPort\",\"params\":{\"wsUri\":\"ws://127.0.0.1:9/t=/ws\"}}]\n", ProcessOutputTypes.STDOUT)
        handler.notifyTextAvailable("[{\"event\":\"app.started\",\"params\":{}}]\n", ProcessOutputTypes.STDOUT)
        handler.destroyProcess()
        waitFor { calls.size >= 2 }
        assertEquals("started L1 chrome ws://127.0.0.1:9/t=/ws http://localhost:5/", calls[0].replace(Regex(" [0-9a-f-]{36}"), ""))
        assertTrue(calls[1].startsWith("ended "))
        assertEquals(calls[0].split(" ")[2], calls[1].split(" ")[1]) // same session id
    }

    /** CONTRACTS §26.2: what the app prints, stdout and stderr, from before the session is known to the last line. */
    fun testSessionWatcherSendsTheOutputBetweenStartAndEnd() {
        val calls = CopyOnWriteArrayList<String>()
        project.replaceService(InterceptSidecar::class.java, recordingSidecar(calls), testRootDisposable)
        val handler = NopProcessHandler()
        SessionWatcher(project, PreparedLaunch("L1", "macos", "main.dart", "debug"), handler).attach()
        handler.startNotify()
        handler.notifyTextAvailable("flutter run --machine --dart-define=SECRET\n", ProcessOutputTypes.SYSTEM)
        handler.notifyTextAvailable("[{\"event\":\"app.debugPort\",\"params\":{\"wsUri\":\"ws://127.0.0.1:9/t=/ws\"}}]\n", ProcessOutputTypes.STDOUT)
        handler.notifyTextAvailable("flutter: failed in ma", ProcessOutputTypes.STDOUT)
        handler.notifyTextAvailable("tool says\n", ProcessOutputTypes.STDERR)
        handler.notifyTextAvailable("in()\n", ProcessOutputTypes.STDOUT)
        handler.notifyTextAvailable("[{\"event\":\"app.started\",\"params\":{}}]\n", ProcessOutputTypes.STDOUT)
        waitFor { calls.size >= 2 }
        handler.notifyTextAvailable("flutter: later\n", ProcessOutputTypes.STDOUT)
        waitFor { calls.size >= 3 }
        handler.notifyTextAvailable("the last words", ProcessOutputTypes.STDOUT)
        handler.destroyProcess()
        waitFor { calls.size >= 5 }
        val id = calls[0].split(" ")[2]
        assertEquals(
            listOf("output $id tool says\nflutter: failed in main()\n", "output $id flutter: later\n", "output $id the last words\n", "ended $id"),
            calls.drop(1),
        )
    }

    /**
     * CONTRACTS §27.3, with the Flutter plugin's own class for a running app: the sidecar's `restartApp` becomes the Flutter tool's
     * `app.restart`, off the UI thread, and is answered with the tool's answer.
     */
    fun testRestartAppRestartsTheFlutterAppOfTheSession() {
        val calls = CopyOnWriteArrayList<String>()
        project.replaceService(InterceptSidecar::class.java, recordingSidecar(calls), testRootDisposable)
        val sent = CopyOnWriteArrayList<com.google.gson.JsonObject>()
        val threads = CopyOnWriteArrayList<Boolean>()
        val handler = NopProcessHandler()
        val app = runningFlutterApp(handler) { line ->
            threads.add(com.intellij.openapi.application.ApplicationManager.getApplication().isDispatchThread)
            sent.add(com.google.gson.JsonParser.parseString(line).asJsonObject)
        }
        SessionWatcher(project, PreparedLaunch("L1", "macos", "main.dart", "debug"), handler).attach() // STARTED already
        handler.startNotify()
        waitFor { calls.isNotEmpty() }
        val id = calls[0].split(" ")[2]
        fun ask(sessionId: String) = UiRequestHandler.handle("restartApp", com.google.gson.JsonObject().apply { addProperty("sessionId", sessionId) })
        fun problem(f: CompletableFuture<Any?>): RpcException {
            waitFor { f.isDone }
            return try { f.get(); null } catch (e: java.util.concurrent.ExecutionException) { e.cause as RpcException }!!
        }

        val restarted = ask(id)
        waitFor { sent.isNotEmpty() }
        assertEquals("app.restart", sent[0].get("method").asString)
        val params = sent[0].getAsJsonObject("params")
        assertEquals("app-1", params.get("appId").asString)
        assertTrue(params.get("fullRestart").asBoolean)
        assertEquals(listOf(false), threads.toList())
        assertFalse(restarted.isDone)
        app.answer(sent[0], "\"result\":{\"code\":0,\"message\":\"\"}")
        waitFor { restarted.isDone }
        assertNull(restarted.get())

        // The code doesn't compile, then the tool throws: a sentence each, nothing of the tool's own text.
        val broken = ask(id)
        waitFor { sent.size == 2 }
        app.answer(sent[1], "\"result\":{\"code\":1,\"message\":\"DevFS synchronization failed\"}")
        assertEquals(AppRestarts.BUILD, problem(broken).message)
        val failed = ask(id)
        waitFor { sent.size == 3 }
        app.answer(sent[2], "\"error\":\"app 'app-1' not found\"")
        assertEquals(AppRestarts.FAILED, problem(failed).message)
        // The Flutter plugin leaves such an app in the state RESTARTING: the next one still goes through.
        val again = ask(id)
        waitFor { sent.size == 4 }
        assertFalse(again.isDone)

        // The process ends: the Flutter plugin never answers what it had open, we do. Nothing is left of the session.
        handler.destroyProcess()
        assertEquals(AppRestarts.CLOSED, problem(again).message)
        assertEquals("not_found", problem(ask(id)).code)
        assertEquals("not_found", problem(ask("nope")).code)
        assertEquals("invalid", try { UiRequestHandler.handle("restartApp", null); null } catch (e: RpcException) { e.code })
        assertEquals(4, sent.size)
    }

    fun testTheSidecarIsToldThatThisPluginCanRestart() {
        val params = SidecarProcess.initParams(app.toFile(), listOf(app.toString()), InterceptSettingsState())
        assertEquals(
            mapOf("restart" to true, "allSessions" to true, "noTrafficActions" to listOf("turn-on-web", "start-app", "restart-app", "show-log", "guide")),
            params["capabilities"],
        )
        assertEquals(setOf("dataDir", "workspaceFolders", "settings", "theme", "ide", "capabilities"), params.keys)
    }

    // ── CONTRACTS §28.1: "Why is there no traffic?" ──────────────────────────────────────────────────────────────

    /** Collects what the sidecar would be told. */
    private fun recordingApps(told: MutableList<String>): RunningApps = RunningApps(
        { method, params -> told.add("$method $params") }, { "sidecar" }, { it.run() }, { it.run() },
        { _, _ -> CompletableFuture<Unit>() },
    ).also { com.intellij.openapi.application.ApplicationManager.getApplication().replaceService(RunningApps::class.java, it, testRootDisposable) }

    /** A launch left alone says why, also when no app comes of it; its app is the same launch. A rerun starts afresh. */
    fun testALaunchWithoutUsIsReportedWithItsReason() {
        val told = CopyOnWriteArrayList<String>()
        recordingApps(told)
        val delegate = FakeFlutterRunner()
        val original = config()
        val release = env(original).also { FlutterLaunchMode.addToEnvironment(it, FlutterLaunchMode.RELEASE) }
        service().launch(release, delegate)
        assertEquals(1, told.size)
        assertTrue(told[0], told[0].startsWith("launchSkipped ") && told[0].contains("code=release") && told[0].contains("program=${app.resolve("lib/main.dart")}"))
        val launched = delegate.environments.single()
        val id = launched.getUserData(RunningApps.SKIPPED)!!.launchId

        val handler = NopProcessHandler()
        SkippedRunListener(project).processStarted(DefaultRunExecutor.EXECUTOR_ID, launched, handler)
        handler.startNotify()
        assertTrue(told.last(), told.last().startsWith("sessionStarted {launchId=$id, sessionId="))
        handler.destroyProcess()
        waitFor { told.last().startsWith("sessionEnded ") }
        assertTrue(told.last(), told.last().startsWith("sessionEnded "))

        // no device: the Flutter plugin says so itself, and nothing starts
        told.clear()
        service().launch(env(original), delegate)
        assertTrue(told.single(), told.single().contains("code=launch-skipped") && told.single().contains("no Flutter device selected"))
        // the sidecar's own words and code, and its launch id
        told.clear()
        val input = service().describe(env(original), emulator) as LaunchInput.Ready
        service().applyAndRun(env(original), delegate, input, LaunchPlan.Skip("Flutter Intercept is off", "off"))
        assertTrue(told.single(), told.single().contains("launchId=${input.request.launchId}, code=off") && told.single().contains("deviceKind=android-emulator"))
        // intercepted: SessionWatcher's
        told.clear()
        val entry = app.resolve(".dart_tool/flutter_intercept/entry_lib__main.dart").toString()
        val ours = service().patchedEnvironment(delegate.environments.last(), input, LaunchPlan.Rewrite(entry, emptyList(), null))
        SkippedRunListener(project).processStarted(DefaultRunExecutor.EXECUTOR_ID, ours, NopProcessHandler())
        assertEquals(emptyList<String>(), told.toList())
    }

    /** Launches that never come to our runner, by the real classes of the Flutter and Dart plugins. */
    fun testLaunchesOfOthersAreKnownByTheirClass() {
        fun code(profile: Class<*>) = SkippedRunListener.reasonFor(profile)?.first
        assertEquals("attached", code(io.flutter.run.SdkAttachConfig::class.java))
        assertEquals("launch-skipped", code(SdkRunConfig::class.java))
        assertEquals("test", code(io.flutter.run.test.TestConfig::class.java))
        assertEquals("test", code(Class.forName("com.jetbrains.lang.dart.ide.runner.test.DartTestRunConfiguration", false, SdkRunConfig::class.java.classLoader)))
        assertEquals("launch-skipped", code(Class.forName("com.jetbrains.lang.dart.ide.runner.server.DartCommandLineRunConfiguration", false, SdkRunConfig::class.java.classLoader)))
        assertNull(code(FakeFlutterRunner::class.java))
    }

    /** An app of ours: "stop and start again" waits for the end of its process. */
    fun testAnInterceptedAppCanBeStoppedAndStartedAgain() {
        val told = CopyOnWriteArrayList<String>()
        val apps = recordingApps(told)
        val calls = CopyOnWriteArrayList<String>()
        project.replaceService(InterceptSidecar::class.java, recordingSidecar(calls), testRootDisposable)
        val handler = NopProcessHandler()
        val outlived = SkippedLaunch("L1", "started-before", "r")
        var starts = 0
        val started = object : StartedApp {
            private val real = IdeApp(env(config()), handler)
            override fun stop() = real.stop()
            override fun start() { starts++ }
        }
        SessionWatcher(project, PreparedLaunch("L1", "macos", "main.dart", "debug", outlived), handler, started).attach()
        handler.startNotify()
        handler.notifyTextAvailable("[{\"event\":\"app.started\",\"params\":{}}]\n", ProcessOutputTypes.STDOUT)
        waitFor { calls.isNotEmpty() }
        val id = calls[0].split(" ")[2]
        assertEquals("told by the watcher", emptyList<String>(), told.toList())
        val f = UiRequestHandler.handle("noTrafficAction", com.google.gson.JsonParser.parseString("""{"action":"restart-app","sessionId":"$id"}"""))
        waitFor { f.isDone }
        assertNull(f.get())
        assertTrue(handler.isProcessTerminated)
        assertEquals(1, starts)
        waitFor { calls.last().startsWith("ended") }
        assertTrue(apps.startAgain(id).isCompletedExceptionally)
    }

    fun testStartAppNeedsAConfigurationAndADevice() {
        fun problem(json: String): String? {
            val f = try { UiRequestHandler.handle("noTrafficAction", com.google.gson.JsonParser.parseString(json)) } catch (e: RpcException) { return e.message }
            waitFor { f.isDone }
            return try { f.get(); null } catch (e: java.util.concurrent.ExecutionException) { (e.cause as RpcException).message }
        }
        val start = """{"action":"start-app"}"""
        assertEquals("Choose a Flutter run configuration in the toolbar first, then press Run.", problem(start))
        val manager = com.intellij.execution.RunManager.getInstance(project)
        val settings = manager.createConfiguration(config(), FlutterRunConfigurationType.getInstance().factory)
        manager.addConfiguration(settings)
        try {
            assertEquals("Choose a device in the toolbar first, then press Run.", problem(start))
        } finally {
            manager.removeConfiguration(settings)
        }
        assertEquals("Unknown action format-disk", problem("""{"action":"format-disk"}"""))
        assertEquals("action is required", problem("{}"))
        assertEquals("sessionId is required", problem("""{"action":"restart-app"}"""))
    }

    /** Real device: the Flutter plugin's own command line for the patched copy, run with flutter, root library checked. */
    fun testPatchedLaunchRunsTheEntryOnADevice() {
        val deviceId = System.getenv("FI_RUN_DEVICE") ?: return println("SKIP: set FI_RUN_DEVICE and FI_RUN_APP")
        val appDir = Path.of(System.getenv("FI_RUN_APP") ?: return println("SKIP: set FI_RUN_APP")).toAbsolutePath()
        val sdk = flutterSdk() ?: return println("SKIP: no Flutter SDK")
        com.intellij.openapi.vfs.newvfs.impl.VfsRootAccess.allowRootAccess(testRootDisposable, appDir.toString(), appDir.toRealPath().toString())
        val device = when {
            deviceId.startsWith("emulator-") -> emulator
            deviceId == "macos" -> FlutterDevice("macos", "macOS", "darwin", false, "desktop", "macos", false)
            else -> FlutterDevice(deviceId, deviceId, "android-arm64", false, "mobile", "android", true)
        }
        val calls = CopyOnWriteArrayList<String>()
        project.replaceService(InterceptSidecar::class.java, recordingSidecar(calls), testRootDisposable)

        val original = config(appDir, args = null)
        val env = env(original)
        val input = service().describe(env, device) as LaunchInput.Ready
        assertEquals(RunArgs.deviceKind(device.deviceId(), device.platform(), device.platformType(), device.emulator()), input.request.deviceKind)
        val entry = appDir.resolve(".dart_tool/flutter_intercept/entry_lib__main.dart")
        val host = if (input.request.deviceKind == DeviceKind.ANDROID_EMULATOR) "10.0.2.2" else "localhost"
        val clone = service().patchedEnvironment(
            env, input, LaunchPlan.Rewrite(entry.toString(), listOf("--dart-define=FLUTTER_INTERCEPT_PROXY=$host:9"), null),
        ).runProfile as SdkRunConfig

        val line = commandLine(sdk, appDir, clone, device)
        val handler = OSProcessHandler(line)
        val events = DaemonEvents()
        handler.addProcessListener(object : com.intellij.execution.process.ProcessListener {
            override fun onTextAvailable(event: com.intellij.execution.process.ProcessEvent, outputType: com.intellij.openapi.util.Key<*>) {
                if (outputType == ProcessOutputTypes.STDOUT) events.feed(event.text)
            }
        })
        SessionWatcher(project, PreparedLaunch(input.request.launchId, deviceId, original.name, input.request.flutterMode), handler).attach()
        handler.startNotify()
        try {
            // The plugin's command has --start-paused: the VM service comes first, the app starts once resumed.
            waitFor(TimeUnit.MINUTES.toMillis(10)) { events.vmServiceUri != null || handler.isProcessTerminated }
            assertNotNull("app.debugPort not seen", events.vmServiceUri)
            val rootLibs = vmService(events.vmServiceUri!!, resume = true)
            println("root libraries: " + rootLibs.joinToString { ".../" + it.substringAfterLast("/demo_app/") })
            assertTrue(rootLibs.toString(), rootLibs.any { it.endsWith(".dart_tool/flutter_intercept/entry_lib__main.dart") })
            waitFor(TimeUnit.MINUTES.toMillis(2)) { events.started || handler.isProcessTerminated }
            assertTrue("app.started not seen", events.started)
            waitFor { calls.isNotEmpty() }
            assertTrue(calls[0].startsWith("started ${input.request.launchId} ") && calls[0].contains(" ws://"))
        } finally {
            handler.processInput.let { it.write("[{\"id\":1,\"method\":\"app.stop\",\"params\":{}}]\n".toByteArray()); it.flush() }
            handler.destroyProcess()
            handler.waitFor(60_000)
        }
        waitFor { calls.last().startsWith("ended ") }
        assertTrue(calls.last().startsWith("ended "))
    }

    // ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

    private fun flutterSdk(): FlutterSdk? {
        val root = System.getenv("FLUTTER_ROOT")?.let(::File)
            ?: System.getenv("PATH").orEmpty().split(File.pathSeparator).map { File(it, "flutter") }
                .firstOrNull { it.canExecute() }?.canonicalFile?.parentFile?.parentFile
            ?: return null
        return FlutterSdk.forPath(root.path)
    }

    /** What `SdkFields.createFlutterSdkRunCommand` builds, minus its DevTools / analytics side effects. */
    private fun commandLine(sdk: FlutterSdk, dir: Path, config: SdkRunConfig, device: FlutterDevice) =
        com.intellij.openapi.application.ReadAction.compute<com.intellij.execution.configurations.GeneralCommandLine, Throwable> {
            val root = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(dir)!!
            val main = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(Path.of(config.fields.filePath))!!
            sdk.flutterRun(PubRoot.forDirectory(root)!!, main, device, RunMode.RUN, FlutterLaunchMode.DEBUG, project, *config.fields.additionalArgsParsed)
                .createGeneralCommandLine(project)
        }

    /** The Flutter tool behind a [runningFlutterApp]. */
    private class FlutterTool(private val daemon: io.flutter.run.daemon.DaemonApi) {
        fun answer(request: com.google.gson.JsonObject, body: String) {
            val dispatch = daemon.javaClass.getDeclaredMethod("dispatch", com.google.gson.JsonObject::class.java, Class.forName("io.flutter.run.daemon.DaemonEvent\$Listener"))
            dispatch.isAccessible = true
            dispatch.invoke(daemon, com.google.gson.JsonParser.parseString("{\"id\":${request.get("id")},$body}").asJsonObject, null)
        }
    }

    /** The Flutter plugin's `FlutterApp`, started, as [handler]'s app; [send] gets what it says to `flutter run`. Nothing of this is public. */
    private fun runningFlutterApp(handler: com.intellij.execution.process.ProcessHandler, send: (String) -> Unit): FlutterTool {
        val daemon = io.flutter.run.daemon.DaemonApi::class.java.getDeclaredConstructor(java.util.function.Consumer::class.java)
            .apply { isAccessible = true }.newInstance(java.util.function.Consumer<String> { send(it) })
        val type = io.flutter.run.daemon.FlutterApp::class.java
        val flutterApp = type.declaredConstructors.single().apply { isAccessible = true }
            .newInstance(project, RunMode.DEBUG, emulator, handler, env(config()), daemon, com.intellij.execution.configurations.GeneralCommandLine("flutter"))
        fun call(name: String, param: Class<*>, value: Any) = type.getDeclaredMethod(name, param).apply { isAccessible = true }.invoke(flutterApp, value)
        call("setAppId", String::class.java, "app-1")
        call("changeState", io.flutter.run.daemon.FlutterApp.State::class.java, io.flutter.run.daemon.FlutterApp.State.STARTED)
        @Suppress("UNCHECKED_CAST")
        val key = type.getDeclaredField("FLUTTER_APP_KEY").apply { isAccessible = true }.get(null) as com.intellij.openapi.util.Key<Any>
        handler.putUserData(key, flutterApp)
        com.intellij.openapi.util.Disposer.register(testRootDisposable, flutterApp as com.intellij.openapi.Disposable)
        return FlutterTool(daemon)
    }

    private fun recordingSidecar(calls: MutableList<String>) = object : InterceptSidecar {
        override fun isEnabled() = true
        override fun prepareLaunch(request: LaunchRequest): LaunchPlan = LaunchPlan.Skip("test")
        override fun sessionStarted(launchId: String, sessionId: String, deviceId: String?, vmServiceUri: String?, webLaunchUrl: String?) {
            calls.add("started $launchId $sessionId $deviceId $vmServiceUri $webLaunchUrl")
        }
        override fun sessionOutput(sessionId: String, text: String): CompletableFuture<*> {
            calls.add("output $sessionId $text")
            return CompletableFuture.completedFuture(null)
        }
        override fun sessionEnded(sessionId: String) { calls.add("ended $sessionId") }
    }

    private fun waitFor(timeoutMs: Long = 10_000, condition: () -> Boolean) {
        val end = System.currentTimeMillis() + timeoutMs
        while (!condition() && System.currentTimeMillis() < end) {
            com.intellij.util.ui.UIUtil.dispatchAllInvocationEvents()
            Thread.sleep(50)
        }
    }

    /** Root library URI of every isolate (Dart VM service JSON-RPC over java.net.http); [resume] resumes them after. */
    private fun vmService(wsUri: String, resume: Boolean): List<String> {
        val replies = java.util.concurrent.LinkedBlockingQueue<String>()
        val ws = HttpClient.newHttpClient().newWebSocketBuilder().buildAsync(URI(wsUri), object : WebSocket.Listener {
            private val buf = StringBuilder()
            override fun onText(webSocket: WebSocket, data: CharSequence, last: Boolean): CompletionStage<*>? {
                buf.append(data)
                if (last) { replies.add(buf.toString()); buf.setLength(0) }
                webSocket.request(1)
                return CompletableFuture.completedFuture(null)
            }
        }).get(15, TimeUnit.SECONDS)
        fun call(id: Int, method: String, params: String = "{}"): com.google.gson.JsonObject {
            ws.sendText("{\"jsonrpc\":\"2.0\",\"id\":\"$id\",\"method\":\"$method\",\"params\":$params}", true).get(5, TimeUnit.SECONDS)
            while (true) {
                val msg = com.google.gson.JsonParser.parseString(replies.poll(15, TimeUnit.SECONDS) ?: error("VM service timeout")).asJsonObject
                if (msg.get("id")?.asString == "$id") return msg.getAsJsonObject("result")
            }
        }
        val isolates = call(1, "getVM").getAsJsonArray("isolates")
        return isolates.mapIndexed { i, iso ->
            val id = iso.asJsonObject.get("id").asString
            var rootLib: String? = null
            for (attempt in 0 until 100) { // the root library is set once the kernel is loaded
                rootLib = call(100 * i + attempt + 10, "getIsolate", "{\"isolateId\":\"$id\"}").getAsJsonObject("rootLib")?.get("uri")?.asString
                if (rootLib != null) break
                Thread.sleep(100)
            }
            if (resume) runCatching { call(100 * i + 5, "resume", "{\"isolateId\":\"$id\"}") }
            rootLib ?: "?"
        }.also { ws.sendClose(WebSocket.NORMAL_CLOSURE, "") }
    }
}
