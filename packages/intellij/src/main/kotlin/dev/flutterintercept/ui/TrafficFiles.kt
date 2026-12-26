// CONTRACTS §26.7: the file chooser behind "Open HAR File…" (sidecar → plugin). Reading the file is the sidecar's part.
package dev.flutterintercept.ui

import com.intellij.openapi.fileChooser.FileChooserDescriptor

object TrafficFiles {
    fun chooserDescriptor(): FileChooserDescriptor =
        FileChooserDescriptor(true, false, false, false, false, false)
            .withTitle("Open HAR File")
            .withDescription("Choose a HAR file (.har, .json), saved by Flutter Intercept, a browser or another proxy.")
            .withExtensionFilter("HTTP Archive", "har", "json")
}
