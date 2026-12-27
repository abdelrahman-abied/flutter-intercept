# Getting started

What Flutter Intercept needs, how you run your app with it for the first time, and what to do when no traffic appears.

**On this page**

- [Run your app with interception](#run-your-app-with-interception)
- [Status bar](#status-bar)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Troubleshooting](#troubleshooting)

## Run your app with interception

You'll install the extension and see your app's requests in VS Code.

1. Install **Flutter Intercept** from the Marketplace (in Cursor, Windsurf or VSCodium: from Open VSX). The Dart
   extension it needs is installed with it.
2. Open your Flutter project, pick a device in the status bar, and press **F5**, as you always do.
3. The **Traffic** panel opens at the bottom of VS Code on the first intercepted session.

**You should see:** each request your app makes appear as a row, and `Intercept: on` in the status bar.

**Tip:** click `Intercept: on` (status bar or panel toolbar) to turn interception off; it applies from the next
launch. If F5 isn't picked up, run **Flutter Intercept: Debug with Intercept** from the Command Palette.

The panel has five tabs: **Traffic**, **Rules**, **Collections**, **Recordings** and **Auth**. It follows your VS Code
theme: light, dark and high contrast.

![Traffic panel in a light theme](../../packages/extension/media/screenshots/traffic-light.png)

## Status bar

- `Intercept: on/off` toggles interception for new sessions. It shows `· LAN` while an iPhone session runs.
- A pause counter appears while exchanges are waiting at a breakpoint.

## How it works

1. When you start a Flutter (or Dart) debug session, Flutter Intercept writes a small launcher to
   `.dart_tool/flutter_intercept/entry_<name>.dart` and runs that instead of `lib/main.dart` (or your flavor
   target). Flutter's default `.gitignore` already ignores `.dart_tool/`.
2. The launcher installs `HttpOverrides`, which send every `HttpClient` to a proxy on your machine
   (`PROXY <host>:<port>; DIRECT`), and makes the app trust that proxy's certificate authority. An `IOOverrides`
   hook sends grpc-dart's connections to the same proxy; every other socket is left alone. It then calls your real
   `main()`.
3. A man-in-the-middle proxy inside the extension records each exchange and applies your rules. The panel at the
   bottom of VS Code shows the traffic.
4. If the proxy isn't reachable, requests go `DIRECT` and the app keeps working. Builds made outside VS Code
   (`flutter build`, `flutter run` in a terminal, CI) are untouched.

## Requirements

- VS Code 1.90 or newer.
- The [Dart extension](https://marketplace.visualstudio.com/items?itemName=Dart-Code.dart-code)
  (`Dart-Code.dart-code`). It's installed automatically as a dependency, and it's what F5 runs.
- A Flutter SDK (or Dart SDK for console apps). The generated launcher is tested with Dart 3.0 to 3.13
  (Flutter 3.10 and newer).
- For Android physical devices: `adb` (part of the Android SDK platform-tools).
- For iPhones: Xcode with a signing team (see [iPhone](devices.md#iphone)).

## Troubleshooting

- **No traffic appears.** Click **Why is there no traffic?** in the empty panel, or run **Flutter Intercept: Why Is There No
  Traffic?** from the Command Palette. It looks at your settings, the last launches and the running apps. **Found** means it
  is sure of the reason, **Maybe** means it could be this. If it finds nothing, check that the status bar says
  `Intercept: on`, and that your app doesn't use one of the [native HTTP stacks](limitations.md) that go around the proxy.
- **You have no app at hand.** Click **Try with sample traffic**: made-up requests to look around with. It closes when an app
  starts.
- **F5 isn't intercepted.** Run **Flutter Intercept: Debug with Intercept** from the Command Palette.
- **The port is busy.** Flutter Intercept tries the next free port up to 8999. To choose another, set
  `flutterIntercept.port`.
- **A paused request "gave up".** Your app's own timeout fired while it was paused. Raise the timeout in debug
  builds if you need long pauses.
- **iPhone issues.** Read the [iPhone guide](devices.md#iphone).

Still stuck? [Open an issue](https://github.com/abdelrahman-abied/flutter-intercept/issues/new/choose).

[Back to the guide](README.md)
