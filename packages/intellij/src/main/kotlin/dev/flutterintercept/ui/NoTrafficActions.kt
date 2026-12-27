// CONTRACTS §28.1: the buttons under "Why is there no traffic?" that only the IDE can do (types.ts `noTrafficAction`).
package dev.flutterintercept.ui

import com.intellij.execution.executors.DefaultRunExecutor
import com.intellij.ide.BrowserUtil
import com.intellij.openapi.application.PathManager
import com.intellij.openapi.project.Project
import dev.flutterintercept.run.InterceptLaunchAction
import dev.flutterintercept.sidecar.RpcException
import io.flutter.run.daemon.DeviceService
import java.io.File
import java.io.RandomAccessFile

object NoTrafficActions {
    const val TURN_ON_WEB = "turn-on-web"
    /** `init.capabilities.noTrafficActions`. `turn-on-web` comes as `settingsChanged`, which InterceptSettings keeps. */
    val ALL = listOf(TURN_ON_WEB, "start-app", "restart-app", "show-log", "guide")

    /** Ours alone: the sidecar can't name a page to open. */
    const val GUIDE_URL = "https://github.com/abdelrahman-abied/flutter-intercept/blob/main/docs/guide/limitations.md#requests-and-certificates"

    fun openGuide(browse: (String) -> Unit = { BrowserUtil.browse(it) }) = browse(GUIDE_URL)

    /** Runs the selected Flutter configuration, or the only one there is. EDT. */
    fun startApp(project: Project?) {
        if (project == null) throw RpcException("Open the project of the app first.", "state")
        val settings = InterceptLaunchAction.selectedFlutterSettings(project) ?: InterceptLaunchAction.onlyFlutterSettings(project)
            ?: throw RpcException("Choose a Flutter run configuration in the toolbar first, then press Run.", "state")
        if (DeviceService.getInstance(project).selectedDevice == null) throw RpcException("Choose a device in the toolbar first, then press Run.", "state")
        InterceptLaunchAction.launch(project, settings, DefaultRunExecutor.EXECUTOR_ID)
    }

    // ── show-log ─────────────────────────────────────────────────────────────────────────────────────────────────

    const val LOG_NAME = "flutter-intercept.log"
    private const val MAX_BYTES = 8 shl 20
    private const val MAX_LINES = 3_000
    private const val MAX_LINE = 2_000
    /** `2026-12-26 12:31:08,801 [  24412]   INFO - #dev.flutterintercept…`; what follows without one belongs to it (a stack trace). */
    private val ENTRY = Regex("""^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3} \[""")
    private val OURS = Regex("""^.{0,60} - #dev\.flutterintercept\.""")

    /** Our lines at the end of `idea.log`, which has everybody's. Reads a file: never on the UI thread. */
    fun log(file: File = File(PathManager.getLogPath(), "idea.log")): String {
        if (!file.isFile) throw RpcException("The log of the IDE was not found.", "not_found")
        val bytes = RandomAccessFile(file, "r").use { f ->
            val from = (f.length() - MAX_BYTES).coerceAtLeast(0)
            f.seek(from)
            ByteArray((f.length() - from).toInt()).also(f::readFully)
        }
        val ours = ArrayDeque<String>()
        var mine = false
        for (line in String(bytes, Charsets.UTF_8).lineSequence()) {
            if (ENTRY.containsMatchIn(line)) mine = OURS.containsMatchIn(line)
            if (!mine || line.isEmpty()) continue
            ours.addLast(line.take(MAX_LINE))
            if (ours.size > MAX_LINES) ours.removeFirst()
        }
        if (ours.isEmpty()) throw RpcException("Flutter Intercept has written nothing to the log yet.", "not_found")
        return ours.joinToString("\n", postfix = "\n")
    }
}
