package dev.flutterintercept

import com.google.gson.JsonParser
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.testFramework.PlatformTestUtil
import com.intellij.testFramework.fixtures.BasePlatformTestCase
import dev.flutterintercept.api.DeviceKind
import dev.flutterintercept.api.InterceptSidecar
import dev.flutterintercept.api.LaunchPlan
import dev.flutterintercept.api.LaunchRequest
import dev.flutterintercept.core.InterceptSidecarImpl
import dev.flutterintercept.settings.InterceptConfigurable
import dev.flutterintercept.settings.InterceptSettings
import dev.flutterintercept.sidecar.RpcException
import dev.flutterintercept.sidecar.SIDECAR_PATH_PROPERTY
import dev.flutterintercept.sidecar.SidecarProcess
import dev.flutterintercept.ui.PickManyDialog
import dev.flutterintercept.ui.PickManyItem
import dev.flutterintercept.ui.PickManyRequest
import dev.flutterintercept.ui.UiRequestHandler
import java.awt.datatransfer.DataFlavor
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException

/** The plugin inside the IDE test environment: services, `ui.*` handlers and the real sidecar through SidecarProcess. */
class PluginPlatformTest : BasePlatformTestCase() {
    private fun <T> await(f: CompletableFuture<T>): T {
        while (!f.isDone) PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
        return f.get()
    }

    private fun handle(method: String, json: String) = await(UiRequestHandler.handle(method, JsonParser.parseString(json)))

    fun testServicesAreRegistered() {
        assertInstanceOf(InterceptSidecar.getInstance(project), InterceptSidecarImpl::class.java)
        assertNotNull(InterceptSettings.getInstance())
        assertNotNull(SidecarProcess.getInstance())
    }

    fun testClipboard() {
        handle("ui.clipboard", """{"text":"curl https://api.example"}""")
        assertEquals("curl https://api.example", CopyPasteManager.getInstance().getContents<String>(DataFlavor.stringFlavor))
    }

    fun testOpenUntitledOpensAnEditor() {
        handle("ui.openUntitled", """{"files":[{"name":"response","content":"{\"a\":1}","language":"json"}]}""")
        val open = FileEditorManager.getInstance(project).openFiles.map { it.name }
        assertTrue(open.toString(), "response.json" in open)
    }

    fun testOpenFileOutsideTheProjectIsRefused() {
        val outside = Files.createTempFile("fi-outside", ".dart").toFile()
        try {
            val e = try { handle("ui.openFile", """{"path":${JsonParser.parseString("\"${outside.path}\"")}}"""); null } catch (e: ExecutionException) { e.cause }
            assertTrue("$e", e is RpcException && e.message!!.startsWith("This file is outside the project"))
        } finally {
            outside.delete()
        }
    }

    /** REVIEW-14 #3: Apply in Settings → Tools → Flutter Intercept keeps a certificate the panel added while it was open. */
    fun testSettingsApplyKeepsACertificateAddedFromThePanel() {
        val settings = InterceptSettings.getInstance()
        val before = settings.snapshot()
        val configurable = InterceptConfigurable()
        try {
            configurable.createComponent()
            configurable.reset()
            handle("settings.writeClientCertificates", """{"entries":[{"host":"panel.example","pfx":"/certs/panel.p12"}]}""")
            assertEquals(listOf("panel.example"), settings.state.clientCertificates.map { it.host })
            configurable.apply() // the user changed something else and pressed OK
            assertEquals(listOf("panel.example"), settings.state.clientCertificates.map { it.host })
            assertEquals("/certs/panel.p12", settings.state.clientCertificates[0].pfx)
        } finally {
            configurable.disposeUIResources()
            settings.update(before)
        }
    }

    fun testClientCertificatePassphraseRequests() {
        handle("secrets.setClientCertPassphrase", """{"host":"API.example.com","passphrase":"platform-test-secret"}""")
        assertEquals("platform-test-secret", handle("secrets.clientCertPassphrase", """{"host":"api.example.com"}"""))
        handle("secrets.setClientCertPassphrase", """{"host":"api.example.com"}""")
        assertNull(handle("secrets.clientCertPassphrase", """{"host":"api.example.com"}"""))
        for ((method, json) in listOf(
            "secrets.setClientCertPassphrase" to """{"host":"a=b","passphrase":"x"}""",
            "secrets.clientCertPassphrase" to """{"host":""}""",
            "ui.confirmRemoveClientCertificate" to """{"host":" "}""",
            "ui.chooseClientCertificateFile" to """{"role":"ca"}""",
            "settings.writeClientCertificates" to """{"entries":[{"host":"x.example","pfx":"relative.p12"}]}""",
            "ui.confirmCopyCollection" to """{"fileName":"a/b.json"}""",
            "ui.askCollectionVariable" to """{"name":"bad name"}""",
            "ui.confirmRemoveCollection" to """{"name":"","file":"a.json"}""",
            "ui.pickMany" to """{}""",
            "ui.pickMany" to """{"items":[]}""",
        )) {
            val e = try { handle(method, json); null } catch (e: ExecutionException) { e.cause }
            assertTrue("$method: $e", e is RpcException && e.code == "invalid")
        }
    }

    fun testUnknownRequestIsAnError() {
        val e = try { handle("ui.nope", "{}"); null } catch (e: ExecutionException) { e.cause }
        assertTrue(e is RpcException)
        assertEquals("unknown_method", (e as RpcException).code)
    }

    fun testPickManyDialogDisablesHtmlAndTracksSelection() {
        val req = PickManyRequest(
            title = "Make a fake backend (1/3)",
            placeholder = "<html><b>Choose servers</b></html>",
            items = listOf(
                PickManyItem("<html>api.shop.example", "5 requests", "https://api.shop.example", picked = true),
                PickManyItem("analytics.google.com", "2 requests", "https://analytics.google.com", picked = false),
            ),
            okButton = "Continue",
        )
        val dialog = PickManyDialog(project, req)
        try {
            assertTrue(dialog.isOKActionEnabled)
            val boxes = dialog.checkBoxes
            assertEquals(2, boxes.size)
            assertEquals(true, boxes[0].getClientProperty("html.disable"))
            assertEquals(true, boxes[1].getClientProperty("html.disable"))
            assertTrue(boxes[0].isSelected)
            assertFalse(boxes[1].isSelected)
            assertEquals(listOf("https://api.shop.example"), dialog.selectedValues())
            // Unchecking all disables OK; checking one re-enables it.
            boxes[0].isSelected = false
            assertFalse(dialog.isOKActionEnabled)
            assertEquals(emptyList<String>(), dialog.selectedValues())
            boxes[1].isSelected = true
            assertTrue(dialog.isOKActionEnabled)
            assertEquals(listOf("https://analytics.google.com"), dialog.selectedValues())
        } finally {
            dialog.close(com.intellij.openapi.ui.DialogWrapper.CANCEL_EXIT_CODE)
        }
    }

    /** CONTRACTS §28.1: "Turn On Flutter Web" in the panel is kept, and the on/off switch stays as it is. */
    fun testFlutterWebTurnedOnInThePanelIsKept() {
        val settings = InterceptSettings.getInstance()
        val before = settings.snapshot()
        try {
            settings.update(settings.snapshot().apply { webEnabled = false; enabled = false })
            settings.recordFromSidecar(null, null, true)
            assertTrue(settings.state.webEnabled)
            assertFalse(settings.state.enabled)
            settings.recordFromSidecar(true, null)
            assertTrue(settings.state.webEnabled)
        } finally {
            settings.update(before)
        }
    }

    /** CONTRACTS §28.3: the report's "Save…" asks with `ui.save`, like the exports. */
    fun testTheFilterOfAReportIsUnderstood() {
        assertEquals(listOf("md"), UiRequestHandler.extensionsOf(JsonParser.parseString("""{"Markdown":["md"]}""").asJsonObject))
    }

    fun testSidecarSecretsRoundTrip() {
        handle("secrets.set", """{"key":"flutterIntercept.testSecret","value":"s3cret"}""")
        assertEquals("s3cret", handle("secrets.get", """{"key":"flutterIntercept.testSecret"}"""))
        handle("secrets.set", """{"key":"flutterIntercept.testSecret"}""")
        assertNull(handle("secrets.get", """{"key":"flutterIntercept.testSecret"}"""))
        val e = try { handle("secrets.get", """{"key":"other.key"}"""); null } catch (e: ExecutionException) { e.cause }
        assertTrue(e is RpcException)
    }

    fun testChangedFlutterPluginApiFallsBackCleanly() {
        val renamed = dev.flutterintercept.toolwindow.FlutterEmbeddedBrowser(
            names = dev.flutterintercept.toolwindow.FlutterEmbeddedBrowser.ClassNames(embeddedBrowser = "io.flutter.jxbrowser.Gone"),
        )
        assertNotNull(renamed.ensureInstalled(project, 1))
        val guard = dev.flutterintercept.toolwindow.NavigationGuard({ null }, {}, {})
        var r: dev.flutterintercept.toolwindow.FlutterEmbeddedBrowser.Result? = null
        renamed.open(project, guard, testRootDisposable) { r = it }
        assertTrue(r is dev.flutterintercept.toolwindow.FlutterEmbeddedBrowser.Result.Unavailable)
    }

    fun testDataDirIsDurableAndPrivate() {
        val dir = SidecarProcess.dataDir()
        assertTrue(dir.path, dir.path.startsWith(com.intellij.openapi.application.PathManager.getConfigPath()))
        if (!System.getProperty("os.name").startsWith("Windows")) {
            assertEquals("rwx------", java.nio.file.attribute.PosixFilePermissions.toString(Files.getPosixFilePermissions(dir.toPath())))
        }
    }

    fun testRealSidecarStartsAndPreparesALaunch() {
        val script = File("../sidecar/dist/sidecar.js").absoluteFile
        if (!script.isFile) return // bundle not built
        System.setProperty(SIDECAR_PATH_PROPERTY, script.path)
        System.setProperty("flutter.intercept.dev", "true") // the override needs it (and a sandbox)
        val settings = InterceptSettings.getInstance()
        val before = settings.snapshot()
        settings.update(settings.snapshot().apply { port = 18_899; agentAccess = "off"; agentMcpPort = 18_823 })
        val sidecar = SidecarProcess.getInstance()
        try {
            val conn = sidecar.ensureStarted(30_000)
            assertNotNull("sidecar didn't start: ${sidecar.startProblem}", conn)
            assertTrue(sidecar.init!!.uiUrl.startsWith("http://127.0.0.1:"))

            val app = Files.createTempDirectory("fi-app").toFile()
            File(app, "pubspec.yaml").writeText("name: app\ndependencies:\n  flutter:\n    sdk: flutter\n")
            File(app, "lib").mkdirs()
            File(app, "lib/main.dart").writeText("void main() {}\n")
            val service = InterceptSidecar.getInstance(project)
            val started = System.currentTimeMillis()
            val plan = service.prepareLaunch(LaunchRequest("l1", app.path, File(app, "lib/main.dart").path, "emulator-5554", DeviceKind.ANDROID_EMULATOR, "debug", emptyList()))
            assertTrue("bounded", System.currentTimeMillis() - started < 11_000)
            assertTrue("$plan", plan is LaunchPlan.Rewrite || plan is LaunchPlan.Skip)
            assertTrue(service.prepareLaunch(LaunchRequest("l2", app.path, File(app, "lib/main.dart").path, null, DeviceKind.ANDROID_EMULATOR, "release", emptyList())) is LaunchPlan.Skip)
            service.sessionStarted("l1", "s1", "emulator-5554", null, null)
            service.sessionEnded("s1")
            sidecar.pushTheme()
            sidecar.setUiVisible(true)
            // Regression (0.9.1): opening the tool window while the sidecar already runs called showUi() from
            // `init` before the panel's later properties existed (NPE, empty "Nothing to show" tool window).
            val panel = dev.flutterintercept.toolwindow.InterceptToolWindowPanel(project)
            com.intellij.openapi.util.Disposer.dispose(panel)
            app.deleteRecursively()
        } finally {
            sidecar.dispose()
            settings.update(before)
            System.clearProperty(SIDECAR_PATH_PROPERTY)
            System.clearProperty("flutter.intercept.dev")
        }
    }
}
