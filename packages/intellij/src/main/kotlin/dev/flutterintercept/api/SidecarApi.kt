// CONTRACTS §15: what the run integration (agent R) needs from the plugin core (agent K). Lead-owned.
package dev.flutterintercept.api

import com.intellij.openapi.project.Project
import java.util.concurrent.CompletableFuture

/** Mirrors packages/sidecar/src/types.ts `DeviceKind`. */
enum class DeviceKind(val wire: String) {
    ANDROID_EMULATOR("android-emulator"), ANDROID_DEVICE("android-device"), IOS_SIMULATOR("ios-simulator"),
    IOS_DEVICE("ios-device"), MACOS("macos"), LINUX("linux"), WINDOWS("windows"), WEB("web"), OTHER("other"),
}

data class LaunchRequest(
    val launchId: String,
    val projectRoot: String,
    val program: String,
    val deviceId: String?,
    val deviceKind: DeviceKind,
    val flutterMode: String,          // debug | profile | release
    val additionalArgs: List<String>,
    /** What the IDE calls the device; the sidecar shows it only when it names a model, not a serial (CONTRACTS §27.2). */
    val deviceName: String? = null,
)

/** Why a launch runs without us (extension/src/doctor/types.ts `NoTrafficReason`); the sidecar adds some of its own. */
object LaunchCode {
    const val OFF = "off"
    const val ATTACHED = "attached"
    const val RELEASE = "release"
    const val TEST = "test"
    const val FAILED = "launch-failed"
    const val SKIPPED = "launch-skipped"
    /** Only for an app of ours that outlived the sidecar. */
    const val STARTED_BEFORE = "started-before"
}

sealed class LaunchPlan {
    data class Rewrite(val program: String, val additionalArgs: List<String>, val note: String?) : LaunchPlan()
    /** [code]: one of [LaunchCode]'s, for "Why is there no traffic?" (CONTRACTS §28.1). */
    data class Skip(val reason: String, val code: String = LaunchCode.FAILED) : LaunchPlan()
}

/** Project service implemented by the core (K); the run integration (R) only uses this. */
interface InterceptSidecar {
    /** True when interception is on and the sidecar runs (starts it lazily). */
    fun isEnabled(): Boolean
    /** Blocking, bounded (≤ 10 s); returns Skip with a reason on any failure — a launch is never blocked by us. */
    fun prepareLaunch(request: LaunchRequest): LaunchPlan
    /** `webLaunchUrl`: Flutter Web app URL when known (screenshots of the right tab). */
    fun sessionStarted(launchId: String, sessionId: String, deviceId: String?, vmServiceUri: String?, webLaunchUrl: String? = null)
    /** CONTRACTS §26.2: what the session's app printed, whole lines, at most 64 KB. Completes when the sidecar has it; never fails. */
    fun sessionOutput(sessionId: String, text: String): CompletableFuture<*>
    fun sessionEnded(sessionId: String)

    companion object {
        fun getInstance(project: Project): InterceptSidecar = project.getService(InterceptSidecar::class.java)
    }
}
