// CONTRACTS §26.2: what the app of one intercepted run prints, on its way to the sidecar, which looks for uncaught errors.
package dev.flutterintercept.run

import java.util.concurrent.CompletableFuture

/**
 * Collects whole lines of stdout and stderr and sends them together: every 100 ms at most 64 KB, one batch at a time. What
 * comes on top is dropped (said once in the log): an app that floods its console must slow down neither the IDE nor the proxy.
 *
 * Until [open] (the sidecar doesn't know the session before `app.started`) only the last 64 KB are kept: an app can fail in
 * `main()`, and most of what comes earlier is build output.
 *
 * [later] and [send] must run in order, on one thread at a time; [feed] is called by the process's readers.
 */
class SessionOutput(
    private val later: (delayMs: Long, block: () -> Unit) -> Unit,
    /** Completes when the sidecar has taken the text. */
    private val send: (text: String) -> CompletableFuture<*>,
    /** The setting `appErrors`: off = nothing is kept or sent. */
    private val enabled: () -> Boolean,
    private val log: (String) -> Unit,
) {
    private val stdout = Line()
    private val stderr = Line()
    private val lines = ArrayDeque<String>()
    private var bytes = 0
    private var opened = false
    private var closed = false
    /** A batch is planned or on its way. */
    private var busy = false
    private var dropped = false

    /** Process output, any chunking. */
    fun feed(text: String, isError: Boolean) {
        val on = enabled()
        var plan = false
        synchronized(this) {
            if (closed) return
            if (!on) {
                clear()
                return
            }
            (if (isError) stderr else stdout).feed(text, ::add)
            if (opened && !busy && lines.isNotEmpty()) {
                busy = true
                plan = true
            }
        }
        if (plan) later(BATCH_MS, ::flush)
    }

    /** The sidecar was told about the session. */
    fun open() {
        synchronized(this) {
            if (opened || closed) return
            opened = true
            busy = true
        }
        flush()
    }

    /** The run is over: sends what is left, without waiting for the last batch. Nothing before [open]. */
    fun close() {
        val rest = synchronized(this) {
            if (closed) return
            closed = true
            stdout.end(::add)
            stderr.end(::add)
            if (opened) take() else null
        }
        if (rest != null) send(rest)
    }

    private fun flush() {
        val on = enabled()
        val text = synchronized(this) {
            if (closed) return
            if (!on) clear()
            take().also { if (it == null) busy = false }
        } ?: return
        send(text).whenComplete { _, _ -> later(BATCH_MS, ::flush) }
    }

    private fun take(): String? {
        if (lines.isEmpty()) return null
        val text = lines.joinToString("")
        clear()
        return text
    }

    private fun clear() {
        lines.clear()
        bytes = 0
    }

    private fun add(line: String) {
        if (PROTOCOL.any(line::startsWith)) return
        val size = line.toByteArray().size
        if (!opened) {
            while (lines.isNotEmpty() && bytes + size > MAX_BYTES) bytes -= lines.removeFirst().toByteArray().size
        } else if (bytes + size > MAX_BYTES) {
            if (!dropped) log("prints more than 64 KB in ${BATCH_MS} ms; what is too much is not searched for app errors")
            dropped = true
            return
        }
        lines.addLast(line)
        bytes += size
    }

    /** One stream, cut into lines of at most [MAX_LINE] characters (the sidecar reads no more of one). */
    private class Line {
        private val partial = StringBuilder()

        fun feed(text: String, add: (String) -> Unit) {
            var from = 0
            while (true) {
                val nl = text.indexOf('\n', from)
                val end = if (nl < 0) text.length else nl
                val room = MAX_LINE - partial.length
                if (room > 0) partial.append(text, from, minOf(end, from + room))
                if (nl < 0) return
                emit(add)
                from = nl + 1
            }
        }

        /** The stream is over: a line without its end is one all the same. */
        fun end(add: (String) -> Unit) {
            if (partial.isNotEmpty()) emit(add)
        }

        private fun emit(add: (String) -> Unit) {
            val line = partial.append('\n').toString()
            partial.setLength(0)
            add(line)
        }
    }

    companion object {
        const val BATCH_MS = 100L
        const val MAX_BYTES = 64 * 1024
        const val MAX_LINE = 4096
        /** `flutter run --machine` speaks its protocol on the same stream, the VM service's address included. */
        private val PROTOCOL = listOf("[{\"event\":", "[{\"id\":")
    }
}
