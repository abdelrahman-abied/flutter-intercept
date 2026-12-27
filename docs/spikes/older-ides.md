# One plugin zip for Android Studio 2025.3 and newer (v0.20.0)

Date: 2026-12-26. CONTRACTS §28.6. macOS arm64, Flutter plugin 99.0.0 and Dart plugin 512.0.0 (both take builds from 253 on), desktop app
on macOS. Result: `pluginSinceBuild = 253`; the zip is built against Android Studio 2026.2 and is the same for all.

## What had to change

- Bytecode for Java 21 (`jvmTarget`, `-Xjdk-release=21`): builds 253 and 261 run on Java 21, 262 on 25. Set on the Kotlin tasks: the
  IntelliJ Platform Gradle plugin sets those to the Java of the IDE we build against, after the `kotlin` extension.
- `apiVersion` 2.2, the Kotlin library of build 253.
- `ReadAction.computeBlocking` isn't in 253 (the verifier found it: `NoSuchMethodError` at runtime). `Application.runReadAction` is in all.

Nothing else: no reflection, no second source set. `./gradlew verifyPlugin -PolderIdePaths=<IDE>,<IDE>` checks the same zip against more IDEs;
do it before each release, as a build against 262 compiles with calls that older IDEs don't have.

## Evidence

| IDE | build | verifier | plugin tests | started, app run in it |
|---|---|---|---|---|
| Android Studio 2025.3 | 253.29346 | compatible | 157 of 157 | yes |
| IntelliJ IDEA 2025.3 | 253.28294 | compatible | 157 of 157 | **no** |
| Android Studio 2026.1 | 261.23567 | compatible | 157 of 157 | yes |
| Android Studio 2026.2 | 262.10968 | compatible | 157 of 157 | yes |

The tests were compiled against each IDE and run without a window; also with the Flutter plugins of the time (88.2.0 for 253, 90.0.0 for 261).

"Started" is the unpacked zip in a real Android Studio with a config of its own, driven by a small test plugin and a script in the panel
instead of a mouse. In all three: the traffic view opens in the Flutter plugin's embedded browser; Debug, the first request arrives; hot
restart; the resilience check with stops at the errors; Rerun (new process, one session); Stop (no session left). And of 0.20.0: sample
traffic, the report's text, "Why is there no traffic?" and its button **start**, "stop and start again", and the log.

- The same series with Run, and the resilience check with restarts: only in 2025.3. In the other two, Run only started and stopped the app.
- The answers with interception off, on again, and after the sidecar was restarted under a running app: only in 2026.1 and 2026.2.
- A new profile of 2026.2 first shows Google's sign-in dialog. Until it is closed, the IDE stays in indexing mode, the Flutter plugin
  doesn't look for devices, and nothing can be started, from our button either. Marked as shown in the test profile.

## Not tried

- IntelliJ IDEA 2025.3 with a window (its panel uses JCEF, not the Flutter plugin's browser); any of these on Windows or Linux.
- Phones, emulators and simulators in the older IDEs: only the macOS desktop. The launch goes through the same Flutter plugin.
- Installing with **Install Plugin from Disk…** (the zip was unpacked into the plugins folder), and the report's **Save…** dialog.
- Android Studio 2025.2 and older (builds up to 252): the Flutter and Dart plugins of today don't support them.
- Android Studio 2025.3 itself says that Google's cloud services no longer support it. That has nothing to do with this plugin.
