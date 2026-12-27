# Devices

How each device reaches the proxy, and what an iPhone needs before the first run.

**On this page**

- [Run on an Android emulator or phone](#run-on-an-android-emulator-or-phone)
- [Run on the iOS simulator or macOS](#run-on-the-ios-simulator-or-macos)
- [Run on a physical iPhone](#run-on-a-physical-iphone)
- [iPhone](#iphone)
- [Call a server on your Mac from the app](#call-a-server-on-your-mac-from-the-app)

| Target | What happens |
|---|---|
| **Android emulator** | The app reaches the proxy at `10.0.2.2`. No setup. |
| **Android physical device** (via adb) | Flutter Intercept runs `adb reverse` for the proxy port and removes it when the last session ends. adb is found through `ANDROID_HOME`/`ANDROID_SDK_ROOT`, the default SDK location, or `PATH`. |
| **iOS simulator** | Uses `localhost`. No setup. Optional, for TLS gRPC: [trust the CA on the simulator](grpc.md#see-tls-grpc-on-the-ios-simulator) for the session. |
| **macOS desktop** | Uses `localhost`. The app needs the `com.apple.security.network.client` entitlement, which any macOS app that already does networking has. |
| **Windows and Linux desktop** | Uses `localhost`. Tested only on GitHub's test machines so far. |
| **Plain Dart programs** (`bin/main.dart`) | Intercepted the same way (HTTP requests; gRPC calls aren't). |
| **iPhone** (physical) | Supported, after some one-time setup; see [iPhone](#iphone) below. Verified over Wi-Fi. On Apple Silicon Macs, a USB connection also needs Rosetta. |
| **Flutter web** | Chrome launched from VS Code: Chrome gets Flutter Intercept as its proxy (see [Flutter Web](web-and-sockets.md#flutter-web)). The `web-server` device isn't intercepted. |

Hot reload, hot restart, flavors (`lib/main_dev.dart` etc.) and `--profile` keep working through the generated
entry. **Release launches** (`flutterMode: "release"` or `--release`) are never intercepted. They run your
normal entry point.

## Run on an Android emulator or phone

You'll intercept an Android build.

1. **Emulator:** pick it and press **F5**. The app reaches the proxy at `10.0.2.2`; nothing to set up.
2. **Phone:** connect it over USB with USB debugging on, pick it and press **F5**. Flutter Intercept runs
   `adb reverse` for the proxy port and removes it when the last session ends.

**You should see:** traffic in the panel, the same as on any other target.

**Tip:** for phones, `adb` must be found through `ANDROID_HOME` / `ANDROID_SDK_ROOT`, the default SDK location,
or `PATH`. Hot reload, hot restart, flavors and `--profile` keep working; release launches are never
intercepted.

## Run on the iOS simulator or macOS

You'll intercept an Apple build that runs on your Mac.

1. **iOS simulator:** pick it and press **F5**. The app uses `localhost`; nothing to set up.
2. **macOS desktop:** pick **macOS** and press **F5**.

**You should see:** traffic in the panel, including HTTPS, with no certificate installed anywhere.

**Tip:** a macOS app needs the `com.apple.security.network.client` entitlement (in
`macos/Runner/DebugProfile.entitlements`). Any macOS app that already makes network calls has it. For gRPC over TLS
on the simulator, see [See TLS gRPC on the iOS simulator](grpc.md#see-tls-grpc-on-the-ios-simulator) (macOS desktop is
never changed).

## Run on a physical iPhone

You'll intercept an app running on your own iPhone over Wi-Fi.

1. Do the [one-time setup](#iphone): signing team in Xcode, trust the developer certificate on the phone.
2. Put the iPhone on the **same Wi-Fi** as your Mac, unlock it, pick it and press **F5**.
3. When the app starts, allow it to **find and connect to devices on your local network**.
4. On the Mac, allow **Visual Studio Code** to accept incoming connections the first time you're asked.

**You should see:** `Intercept: on · LAN` in the status bar and `LAN open for iPhone · <ip>:<port>` in the
panel's status line. The listener is protected by a per-session token and locks to your phone.

**Tip:** use a trusted Wi-Fi. After a network change the listener closes; relaunch the session. On Apple Silicon,
a USB iPhone needs Rosetta, or pair the phone over Wi-Fi.

## iPhone

A physical iPhone can't reach your Mac's `localhost`. So while an iPhone debug session runs, and only then:
- The proxy also listens on your Mac's Wi-Fi/LAN IPv4 address.
- The status bar shows `Intercept: on · LAN`, and the Traffic panel shows `LAN open for iPhone · <ip>:<port>`.

The LAN listener is protected:
- **Secret token.** Each opening gets a fresh random token, which only the app launched in that session
  receives (as a build define). Requests without it get `407` and the connection is closed. The token never appears in the
  UI or the extension's log.
- **No access to your Mac.** Requests from the phone aimed at the Mac itself (its own addresses,
  `localhost`, link-local) are refused with `403`.
- **Locked to your iPhone.** The listener only accepts the first device that connects with the token, and the
  status tooltip shows `locked to <ip>`.
- **Private networks only.** It only listens on a private (RFC 1918) address: `10.x`, `172.16–31.x` or `192.168.x`.
- **Closes automatically.** The listener closes when the last iPhone session ends, or as soon as your Mac's
  network changes (new address, or a different Wi-Fi/router). After a network change, relaunch the iPhone session.
  Everything else stays on `127.0.0.1`.

Verified on an iPhone 16 Pro Max (iOS 27) over Wi-Fi, in debug and profile mode.

**One-time setup**

1. **Xcode → Settings → Accounts**: add the Apple Account of your signing team, and select that team for the
   app (automatic signing works).
2. **On the iPhone**, the first time you install an app signed by your account: Settings → General → VPN &
   Device Management → your developer certificate → **Trust**.
3. **On the iPhone**, when the app first starts: allow it to **find and connect to devices on your local
   network**.
4. **On the Mac**, the first time the LAN listener opens: allow **Visual Studio Code** to accept incoming
   network connections. Also allow Local Network access for VS Code if macOS asks.

Flutter Intercept reminds you of steps 3 and 4 once.

**Good to know**

- **Network.** The iPhone must be on the **same Wi-Fi** as the Mac, and unlocked while the app installs and
  launches. If your Mac has no private Wi-Fi/Ethernet IPv4 address (none at all, a public address, or carrier-grade
  NAT `100.64.x`), the session runs without interception and you get a warning.
- **Use a trusted Wi-Fi.** The token travels unencrypted inside the proxy request. On shared or public Wi-Fi,
  others on the network may be able to observe it.
- **Apple Silicon Macs and USB.** Flutter's bundled `iproxy`, which a USB iPhone needs, is x86_64-only. So a USB
  iPhone needs **Rosetta**: `sudo softwareupdate --install-rosetta --agree-to-license`.
  - The alternative is to pair the iPhone over Wi-Fi (Xcode → Window → Devices and Simulators → **Connect via
    network**). Wireless runs don't use `iproxy`.
  - Flutter Intercept warns you before launching on a USB iPhone when Rosetta is missing.
- **Stale token.** If a build launched with an old token keeps running after the listener was reopened,
  its HTTPS goes direct (not intercepted) and plain `http://` requests get `407`. Relaunch the session to fix
  it. The extension keeps the token stable while any iPhone session is alive.
- **Free signing teams.** A personal (free) team's provisioning profile expires after **7 days**. Rebuild to
  renew it.
- **Wireless launches are slower.** The first debug launch over Wi-Fi can take around 40 s to install and start.

## Call a server on your Mac from the app

You'll reach a backend running on your Mac, for example `http://localhost:8787`.

1. Start your local server.
2. In the app, use `http://10.0.2.2:8787/...` on the Android emulator, or `http://localhost:8787/...` on the
   iOS simulator, macOS or an Android phone.
3. Press **F5** and trigger the request.

**You should see:** the request in the list, answered by the server on your Mac.

**Tip:** `10.0.2.2` / `10.0.3.2` are sent to your Mac's `localhost` by `flutterIntercept.rewriteLocalhost` (on
by default), for gRPC channels too (`ClientChannel('10.0.2.2', port: 50051, …)`). This never applies to a physical
iPhone: requests aimed at your Mac are refused there.

[Back to the guide](README.md)
