# Certificates, other proxies and native clients

What to do when an app pins its certificates or has its own, when you need another proxy behind this one, and when requests go around the proxy.

**On this page**

- [At a glance](#at-a-glance)
- [Let pinned hosts through without decryption](#let-pinned-hosts-through-without-decryption)
- [Apps with their own certificate (mTLS)](#apps-with-their-own-certificate-mtls)
- [Chain to Charles, Burp or a corporate proxy](#chain-to-charles-burp-or-a-corporate-proxy)
- [See requests from native clients and background isolates](#see-requests-from-native-clients-and-background-isolates)
- [Route native clients on an Android emulator](#route-native-clients-on-an-android-emulator)
- [Find requests that bypass the proxy](#find-requests-that-bypass-the-proxy)

## At a glance

**Pinned hosts, client certificates and native clients**
- **TLS passthrough** lets hosts your app pins itself through without decryption, so pinning keeps working.
- **Client certificates** (mTLS): the proxy presents your certificate to servers that require one.
- Native clients (`cronet_http`, `ok_http`) can be routed through the proxy on Android emulators.
- A warning names hosts whose requests bypass the proxy (an `HttpOverrides` zone or a custom `connectionFactory`).
- `flutterIntercept.upstreamProxy` chains Flutter Intercept to Charles, Burp or a corporate proxy.

## Let pinned hosts through without decryption

You'll keep certificate pinning working for a few hosts while the rest of the traffic is intercepted.

1. Open your settings and add the hosts to `flutterIntercept.tlsPassthrough`, for example
   `["api.mybank.example", "*.payments.example"]`.
2. Run the app.

**You should see:** connections to those hosts listed as tunnels (a lock, "TLS passthrough — not decrypted") with
the bytes sent and received, and your pinning checks passing.

**Tip:** use it for Dio `validateCertificate` or native pinning. Nothing inside a tunnel can be read, mocked or
paused; a block rule still cuts the connection. `*` in a pattern also matches dots (`*.example` matches
`a.b.example`). A host in both this setting and `flutterIntercept.grpc.decryptHosts` is passed through.

## Apps with their own certificate (mTLS)

You'll keep an app working when its server asks for the app's own certificate (mutual TLS), and then see those
requests too.

1. Run the app as usual. Nothing to set up.
2. The first request to such a server may fail once. Its details say "This server needs the app's own client
   certificate…": from then on Flutter Intercept passes that server through **without decryption**, so the app talks
   to it directly with its own certificate. The app's next requests work, and show as "not decrypted" rows.
3. To see these requests, click **Add client certificate…** on that request (the server is filled in), choose the
   certificate file (a PKCS#12 file, `.p12` / `.pfx`, or a PEM certificate and its private key) and type its
   passphrase if it has one. Save.

**You should see:** the next requests to that server decrypted like any other, with a "client certificate" badge in
the details.

**Tip:** the certificate stays where it is on your computer. Flutter Intercept only remembers its location (in your
**user** settings, `flutterIntercept.clientCertificates`) and presents it to that server during the connection, the
way your app does; it is never uploaded anywhere. The passphrase is kept in VS Code's secret storage. The **Client
certificates** item in the status line lists what you added (Remove) and the servers passed through automatically
(**Try decrypting again**). Agents can't add, read or remove certificates. The same works from the palette:
**Flutter Intercept: Add Client Certificate…**.

**What the server sees:** nothing that names Flutter Intercept (its internal headers are removed before a request
leaves). Two things can show up in the server's logs, though:
- The first request to such a server is tried without the app's certificate, so the server may log one refused
  connection from your computer. When the refusal is unclear, Flutter Intercept makes at most one short check that
  sends no certificate and no data.
- After you add the certificate, the server gets the same certificate, but the connection comes from Flutter
  Intercept instead of your app and looks a little different. Most servers don't notice; some security systems do.
  Use a certificate you're allowed to use for testing, ideally with a development or staging server.

To stop Flutter Intercept from trying such servers on its own, turn off `flutterIntercept.autoPassthrough`: those
requests then keep failing (with the reason) until you add the certificate.

**Good to know:**
- A server stays passed through until the proxy stops, you choose **Try decrypting again**, or you add its
  certificate.
- If one of your rules targets that server (a mock, for example), it is never passed through automatically, so your
  rules keep working: add the certificate instead.
- Apps that pin their own certificate are handled the same way: after the app rejects the Flutter Intercept
  certificate, that server is passed through for 10 minutes. Pinning that checks after the response (Dio's
  `validateCertificate`) can't be detected: add the host to `flutterIntercept.tlsPassthrough`.

## Chain to Charles, Burp or a corporate proxy

You'll send Flutter Intercept's outgoing traffic through another proxy.

1. Open your **user** settings (not workspace settings) and set `flutterIntercept.upstreamProxy`, for example
   `http://127.0.0.1:8888`.
2. If that proxy decrypts HTTPS itself (Charles, Burp), also turn on
   `flutterIntercept.upstreamProxyIgnoreCertErrors`.

**You should see:** "via upstream proxy 127.0.0.1:8888" in the panel. With certificate checks off, it adds
"certificate checks OFF".

**Tip:** when this setting is empty, VS Code's own `http.proxy` (and `http.noProxy`) from your user settings is
used; the panel then says "via VS Code proxy". Only user settings count, so a cloned repo can't reroute your
traffic. Requests to `localhost` and the
emulator aliases go direct. Turn certificate checks off only for a proxy you run yourself.

## See requests from native clients and background isolates

You'll see requests made outside your app's main isolate, and find the ones Flutter Intercept can't intercept.

1. Run an app in a debug session that makes requests in `compute`, `Isolate.run` or `Isolate.spawn`.
2. Those requests appear in the list like any other; rules, breakpoints and mocks apply to them.
3. Run an app that uses `cupertino_http`, `cronet_http` or another native client: its requests appear marked
   **native**, read from the app's HTTP profile in debug and profile mode.
4. A warning names what isn't intercepted (a native client, or a background isolate in profile mode or one started
   with `Isolate.spawnUri`); close it with **Dismiss this warning**.

**You should see:** background-isolate requests in the list. Native requests show what the HTTP profile recorded,
with **Mock this**, **Block this**, **Break on this** and resend disabled: they never went through the proxy.

**Tip:** Flutter Intercept sets up each new isolate as it starts, in debug sessions only. Set
`flutterIntercept.backgroundIsolates` to `warn` to leave isolates alone and only be told about them. Filter native
requests with `captured:native`; turn that listing off with `flutterIntercept.nativeClients`.

## Route native clients on an Android emulator

You'll mock and pause requests from `cronet_http` or `ok_http`, not only list them.

1. In your **user** settings, set `flutterIntercept.nativeClients` to `proxy` (a workspace setting can't turn this on).
2. For HTTPS, run **Flutter Intercept: Save CA Certificate…** and save it as
   `android/app/src/debug/res/raw/flutter_intercept_ca.pem` (the debug source set, so release builds never include
   it). Then trust it in a **debug-only** network security config:

   ```xml
   <!-- android/app/src/debug/res/xml/network_security_config.xml -->
   <network-security-config>
     <debug-overrides>
       <trust-anchors><certificates src="@raw/flutter_intercept_ca" /></trust-anchors>
     </debug-overrides>
   </network-security-config>
   ```

   and point the debug manifest at it (`android/app/src/debug/AndroidManifest.xml`:
   `<application android:networkSecurityConfig="@xml/network_security_config" />`).
3. Run a debug session on an Android emulator.

**You should see:** native requests as normal rows, with rules, mocks and breakpoints working on them.

**Tip:** Flutter Intercept sets the emulator's proxy only while the session runs and restores the previous value when
the session ends or VS Code closes. After a VS Code crash it's restored the next time Flutter Intercept starts while
that emulator runs; by hand: `adb -s <emulator> shell settings put global http_proxy :0`, then
`adb -s <emulator> shell settings delete global http_proxy`. Another window's session is never touched. If HTTPS fails because the app doesn't trust the certificate, routing turns itself off for that session and tells you.
Physical phones and iOS simulators can't be routed this way; their native requests stay read-only.

## Find requests that bypass the proxy

You'll find app code that sends requests around Flutter Intercept.

1. Run a debug session and use the app.
2. If a warning above the list says requests to a host bypass the proxy, the app uses its own `HttpOverrides` zone
   (`HttpOverrides.runWithHttpOverrides` or `runZoned`) or a custom `connectionFactory` for them.

**You should see:** one warning per host, naming it and the likely cause (**Show all** when there are several).

**Tip:** checking runs for the first minute after the app starts or hot-restarts (all session long for apps that
use native clients). Remove the app's own override in debug builds to intercept those requests.

[Back to the guide](README.md)
