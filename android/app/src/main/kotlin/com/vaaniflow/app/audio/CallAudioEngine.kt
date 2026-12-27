package com.vaaniflow.app.audio

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import android.util.Log
import com.vaaniflow.protocol.MediaStream
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Runs in the shell-UID server process (CAPTURE_AUDIO_OUTPUT + MODIFY_PHONE_STATE). Captures
 * VOICE_DOWNLINK (remote party), plays agent audio into the TELEPHONY output (call uplink) and
 * exchanges both directly with the gateway media WebSocket. Validated on Vivo V40 / Android 16.
 *
 * A call can run in two ways:
 *  - background audio processing (the normal case): Telecom plays nothing on the phone;
 *  - foreground: the phone refused background processing and kept an ordinary call. The phone
 *    would then play the caller on its earpiece or loudspeaker, so [HandsetSilencer] silences it,
 *    and undoes that if the caller can no longer be heard by the AI.
 *
 * Audio must not stop in the middle of a call, so the capture and the playback heal themselves:
 * a read or write error, a capture that stops delivering, a playback that stops moving, or the
 * call changing between the two ways above rebuilds that side, while the media WebSocket stays.
 */
class CallAudioEngine(private val context: Context?) {
    data class Target(
        val callId: String,
        val mediaUrl: String,
        val deviceId: String,
        val deviceToken: String,
        /** The call stayed an ordinary call: the phone would play it out loud unless muted. */
        val foreground: Boolean = false,
    )

    private val client = OkHttpClient.Builder()
        .pingInterval(15, TimeUnit.SECONDS)
        .connectTimeout(10, TimeUnit.SECONDS)
        .build()
    private val silencer = HandsetSilencer(context)
    private val presence = CallPresence(context)

    @Volatile
    private var session: Session? = null

    @Synchronized
    fun start(target: Target) {
        val current = session
        if (current?.target?.callId == target.callId) {
            current.setForeground(target.foreground)
            return
        }
        stop()
        session = Session(target).also(Session::start)
    }

    @Synchronized
    fun stop(callId: String? = null) {
        val current = session ?: return
        if (callId != null && current.target.callId != callId) return
        session = null
        current.close()
    }

    /** Not synchronized: a ping must answer at once, even while a call starts or stops. */
    fun activeCallId(): String? = session?.target?.callId

    /**
     * How the current call's audio is doing, for the app: has the caller been heard at all since the
     * audio started? A call path the phone does not really connect gives exact digital silence.
     */
    fun report(): org.json.JSONObject? {
        val s = session ?: return null
        return org.json.JSONObject()
            .put("callId", s.target.callId)
            .put("audioMs", SystemClock.elapsedRealtime() - s.startedAt)
            .put("callerHeard", s.callerHeard)
            .put("peak", s.maxPeak)
            .put("foreground", s.isForeground)
    }

    private inner class Session(val target: Target) : WebSocketListener() {
        private val recordLock = Any()
        private val trackLock = Any()
        @Volatile private var record: AudioRecord = buildRecord()
        @Volatile private var track: AudioTrack = buildTrack()
        private val playbackQueue = LinkedBlockingQueue<ByteArray>()

        @Volatile private var running = true
        /** When capture and playback started, and whether any sound came from the caller since. */
        @Volatile var startedAt = SystemClock.elapsedRealtime()
            private set
        @Volatile var callerHeard = false
            private set
        /** Loudest caller sample since the audio started (0..32767), for the call log. */
        @Volatile var maxPeak = 0
            private set
        /** 20 ms frames with speech-level sound since the audio started on this route. */
        private var speechFrames = 0
        private var speechFramesTotal = 0L
        private var framesCaptured = 0L
        private var playedMs = 0L
        val isForeground: Boolean get() = foreground
        @Volatile private var socket: WebSocket? = null
        @Volatile private var foreground = target.foreground
        @Volatile private var rebuildRecord = false
        @Volatile private var rebuildTrack = false
        @Volatile private var clearRequested = false
        @Volatile private var lastCaptureAt = SystemClock.elapsedRealtime()
        @Volatile private var framesWritten = 0L

        /** Silencing starts a moment after the call starts, so the caller's first words are heard. */
        @Volatile private var silenceDueAt = 0L
        @Volatile private var silencedAt = 0L
        /** The caller was heard before silencing: capture itself works on this call. */
        @Volatile private var heardBefore = false
        @Volatile private var lastSoundAt = 0L
        /** Last frame with any non-zero sample: a muted capture path gives exact zeros. */
        @Volatile private var lastNonZeroAt = SystemClock.elapsedRealtime()
        /** Time with no sound from the caller while the AI was not speaking, since silencing. */
        private var quietIdleMs = 0L
        private var heardWhileSilenced = 0L
        /** The AI's voice actually played (the track moved) while silenced, in ms. */
        private var playedWhileSilenced = 0L
        /** Last time agent audio arrived from the server, and last time the track really moved. */
        @Volatile private var lastAgentChunkAt = 0L
        @Volatile private var lastHeadMoveAt = 0L
        /** Capture or playback could not be rebuilt after silencing: the way breaks this phone's audio. */
        @Volatile private var rebuildFailedWhileSilenced = false
        private var verified = false
        private val failedWays = mutableSetOf<HandsetSilencer.Way>()
        private val gain = AutoGain()
        private val threads = mutableListOf<Thread>()

        fun start() {
            record.startRecording()
            track.play()
            startedAt = SystemClock.elapsedRealtime()
            Log.i(TAG, "audio started for ${target.callId} (foreground=$foreground); playback routed to type=${track.routedDevice?.type}")
            HelperLog.note("call ${target.callId.takeLast(6)}: audio started (${if (foreground) "ordinary call" else "background processing"}, AI voice to device type ${track.routedDevice?.type})")
            threads += thread("capture", ::captureLoop)
            threads += thread("playback", ::playbackLoop)
            threads += thread("watchdog", ::watchdogLoop)
            connect()
            applyMode()
        }

        /** The call moved between background processing and an ordinary call. */
        fun setForeground(value: Boolean) {
            if (value == foreground) return
            foreground = value
            // The new route is judged on its own: the app checks again whether the caller is heard.
            startedAt = SystemClock.elapsedRealtime()
            callerHeard = false
            speechFrames = 0
            maxPeak = 0
            Log.i(TAG, "${target.callId}: call is now ${if (value) "an ordinary call" else "in background processing"}; rebuilding audio")
            HelperLog.note("call is now ${if (value) "an ordinary call" else "in background processing"}")
            applyMode()
            requestRecordRebuild()
            requestTrackRebuild()
        }

        private fun applyMode() {
            if (foreground) {
                // A way that worked on this phone before is used at once; a first try waits a
                // moment so the caller's first words show that capture works.
                val delay = if (HandsetSilencer.preferred() != null) 0L else SILENCE_DELAY_MS
                if (silencer.engaged == null) silenceDueAt = SystemClock.elapsedRealtime() + delay
            } else {
                silenceDueAt = 0
                unsilence()
            }
        }

        private fun silence() {
            val way = silencer.engage(failedWays) ?: return
            silencedAt = SystemClock.elapsedRealtime()
            quietIdleMs = 0
            heardWhileSilenced = 0
            playedWhileSilenced = 0
            rebuildFailedWhileSilenced = false
            verified = false
            // The mode decides where the call's audio goes: build capture and playback again.
            if (way == HandsetSilencer.Way.REDIRECT) {
                requestRecordRebuild()
                requestTrackRebuild()
            }
        }

        private fun unsilence() {
            val way = silencer.engaged ?: return
            silencer.release()
            silencedAt = 0
            if (way == HandsetSilencer.Way.REDIRECT) {
                requestRecordRebuild()
                requestTrackRebuild()
            }
        }

        fun close() {
            running = false
            silencer.release()
            socket?.close(1000, "call_ended")
            threads.forEach(Thread::interrupt)
            synchronized(recordLock) { runCatching { record.stop() } }
            synchronized(trackLock) { runCatching { track.pause(); track.flush(); track.stop() } }
            threads.forEach { it.join(500) }
            synchronized(recordLock) { runCatching { record.release() } }
            synchronized(trackLock) { runCatching { track.release() } }
            Log.i(TAG, "audio stopped for ${target.callId}")
            HelperLog.note(
                "call ${target.callId.takeLast(6)}: audio stopped; caller speech ${speechFramesTotal * 20 / 1000} s of " +
                    "${framesCaptured * 20 / 1000} s captured (loudest $maxPeak), AI voice played ${playedMs / 1000} s",
            )
        }

        private fun connect() {
            if (!running) return
            val request = Request.Builder()
                .url(target.mediaUrl)
                .header("X-Device-Id", target.deviceId)
                .header("X-Device-Token", target.deviceToken)
                .build()
            socket = client.newWebSocket(request, this)
        }

        // ---- capture: phone -> gateway, the remote party in 20 ms frames ----

        private fun captureLoop() {
            val frame = ByteArray(MediaStream.FRAME_BYTES)
            var failures = 0
            while (running) {
                if (rebuildRecord) {
                    rebuildRecord = false
                    if (!replaceRecord()) {
                        failures++
                        rebuildRecord = true
                        if (!pause(backoff(failures))) return
                        continue
                    }
                }
                var read = 0
                var broken = false
                while (read < frame.size && running && !rebuildRecord) {
                    val n = runCatching { record.read(frame, read, frame.size - read) }.getOrDefault(-1)
                    if (n <= 0) {
                        broken = true
                        break
                    }
                    read += n
                }
                if (!running) return
                if (rebuildRecord) continue
                if (broken) {
                    failures++
                    Log.w(TAG, "${target.callId}: capture stopped (try $failures); restarting it")
                    rebuildRecord = true
                    if (!pause(backoff(failures))) return
                    continue
                }
                failures = 0
                val now = SystemClock.elapsedRealtime()
                lastCaptureAt = now
                // The phone's call volume is at its lowest: the AI gets the caller at a normal level.
                if (silencer.needsGain) gain.apply(frame, read) else gain.reset()
                framesCaptured++
                // Speech-level sound only: a phone whose call path is not connected can still
                // deliver faint non-zero noise, which must not count as "the caller is heard".
                val peak = peakOf(frame, read)
                if (peak > maxPeak) maxPeak = peak
                if (peak > 0) lastNonZeroAt = now
                if (peak >= SPEECH_PEAK) {
                    lastSoundAt = now
                    speechFramesTotal++
                    if (++speechFrames >= SPEECH_FRAMES_HEARD) callerHeard = true
                    if (silencer.engaged == null) heardBefore = true
                }
                socket?.send(frame.toByteString(0, read))
            }
        }

        private fun replaceRecord(): Boolean = synchronized(recordLock) {
            runCatching { record.stop() }
            runCatching { record.release() }
            runCatching {
                val fresh = buildRecord()
                fresh.startRecording()
                record = fresh
                lastCaptureAt = SystemClock.elapsedRealtime()
                Log.i(TAG, "${target.callId}: capture restarted")
                HelperLog.note("capture restarted")
            }.onFailure {
                if (silencer.engaged != null) rebuildFailedWhileSilenced = true
                Log.w(TAG, "${target.callId}: capture restart failed", it)
                HelperLog.note("capture restart failed: ${it.message ?: it}")
            }.isSuccess
        }

        private fun requestRecordRebuild() {
            rebuildRecord = true
            // A blocked read returns once the record is stopped.
            synchronized(recordLock) { runCatching { record.stop() } }
        }

        // ---- playback: gateway -> phone, the agent's voice into the call ----

        /**
         * Agent audio arrives in bursts with gaps (network jitter between the phone and the
         * server, the AI generating speech). Played as it comes, every gap is a break in the
         * voice. So each time the voice starts after a pause it is held back [PREBUFFER_MS]
         * first, then played smoothly while the buffer absorbs the gaps. When the track runs
         * dry (the AI stopped talking or a long gap), it buffers again.
         */
        private fun playbackLoop() {
            val pending = ArrayDeque<ByteArray>()
            var pendingBytes = 0
            var bufferingSince = 0L
            var buffering = true
            var failures = 0
            fun write(chunk: ByteArray) {
                val written = runCatching { track.write(chunk, 0, chunk.size) }.getOrDefault(-1)
                if (written < 0) {
                    if (!rebuildTrack) Log.w(TAG, "${target.callId}: playback write failed ($written); restarting it")
                    rebuildTrack = true
                    return
                }
                framesWritten += written / 2
            }
            fun release() {
                while (pending.isNotEmpty() && !rebuildTrack) write(pending.removeFirst())
                pending.clear()
                pendingBytes = 0
                buffering = false
            }
            while (running) {
                if (rebuildTrack) {
                    rebuildTrack = false
                    pending.clear()
                    pendingBytes = 0
                    buffering = true
                    if (!replaceTrack()) {
                        failures++
                        rebuildTrack = true
                        if (!pause(backoff(failures))) return
                        continue
                    }
                    failures = 0
                }
                if (clearRequested) {
                    clearRequested = false
                    playbackQueue.clear()
                    pending.clear()
                    pendingBytes = 0
                    synchronized(trackLock) {
                        runCatching {
                            track.pause()
                            track.flush()
                            track.play()
                        }
                    }
                    framesWritten = 0
                    buffering = true
                }
                val chunk = try {
                    playbackQueue.poll(10, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                    return
                }
                val now = SystemClock.elapsedRealtime()
                if (chunk != null) {
                    if (!buffering) {
                        write(chunk)
                        continue
                    }
                    if (pending.isEmpty()) bufferingSince = now
                    pending.addLast(chunk)
                    pendingBytes += chunk.size
                    if (pendingBytes >= PREBUFFER_BYTES || now - bufferingSince >= PREBUFFER_MAX_WAIT_MS) release()
                } else if (buffering) {
                    // A short phrase that never fills the buffer still plays.
                    if (pending.isNotEmpty() && now - bufferingSince >= PREBUFFER_MAX_WAIT_MS) release()
                } else if (queuedFrames() < UNDERRUN_FRAMES) {
                    buffering = true
                }
            }
        }

        private fun queuedFrames(): Long =
            framesWritten - (runCatching { track.playbackHeadPosition.toLong() }.getOrDefault(0L) and 0xFFFFFFFFL)

        private fun replaceTrack(): Boolean = synchronized(trackLock) {
            runCatching { track.pause(); track.flush(); track.stop() }
            runCatching { track.release() }
            runCatching {
                val fresh = buildTrack()
                fresh.play()
                track = fresh
                framesWritten = 0
                Log.i(TAG, "${target.callId}: playback restarted; routed to type=${fresh.routedDevice?.type}")
                HelperLog.note("playback restarted (route ${fresh.routedDevice?.type})")
            }.onFailure {
                if (silencer.engaged != null) rebuildFailedWhileSilenced = true
                Log.w(TAG, "${target.callId}: playback restart failed", it)
                HelperLog.note("playback restart failed: ${it.message ?: it}")
            }.isSuccess
        }

        private fun requestTrackRebuild() {
            rebuildTrack = true
            // A blocked write returns once the track is paused.
            synchronized(trackLock) { runCatching { track.pause(); track.flush() } }
        }

        // ---- watchdog ----

        /**
         * Notices what an error code doesn't report: a capture that stops delivering frames, a
         * playback that stops moving, a call volume turned back up, and muting that silenced
         * the caller for the AI too.
         */
        private fun watchdogLoop() {
            var lastHead = -1L
            var headStuckSince = 0L
            while (running) {
                if (!pause(WATCHDOG_MS)) return
                val now = SystemClock.elapsedRealtime()

                if (!rebuildRecord && now - lastCaptureAt > CAPTURE_STALL_MS) {
                    Log.w(TAG, "${target.callId}: no caller audio for ${now - lastCaptureAt} ms; restarting capture")
                    lastCaptureAt = now
                    requestRecordRebuild()
                }

                val head = runCatching { track.playbackHeadPosition.toLong() and 0xFFFFFFFFL }.getOrDefault(-1L)
                if (head != lastHead && head >= 0) {
                    lastHeadMoveAt = now
                    if (lastHead >= 0 && head > lastHead) playedMs += (head - lastHead) * 1000 / MediaStream.SAMPLE_RATE
                }
                val queued = framesWritten - head
                if (head == lastHead && queued > UNDERRUN_FRAMES && !rebuildTrack && !clearRequested) {
                    if (headStuckSince == 0L) headStuckSince = now
                    if (now - headStuckSince > PLAYBACK_STALL_MS) {
                        Log.w(TAG, "${target.callId}: playback stuck for ${now - headStuckSince} ms; restarting it")
                        headStuckSince = 0L
                        requestTrackRebuild()
                    }
                } else headStuckSince = 0L
                lastHead = head

                if (callerCantHear) {
                    callerCantHear = false
                    onCallerCantHear(now)
                }
                if (foreground) checkSilencing(now)
                checkCallStillThere(now)
            }
        }

        @Volatile private var callerCantHear = false

        /**
         * The caller says they cannot hear the AI. If the handset is silenced, that way is the
         * likely cause: undo it (it counts as a failure). Either way the playback is built again.
         */
        private fun onCallerCantHear(now: Long) {
            val way = silencer.engaged
            HelperLog.note("the caller says they cannot hear the AI (silenced by ${way?.name?.lowercase() ?: "nothing"}); ${if (way != null) "undoing it" else "rebuilding playback"}")
            if (way != null) giveUpWay(now) else requestTrackRebuild()
        }

        private var idleSince = 0L
        private var lastPresenceCheck = 0L

        /**
         * The app normally stops the audio when the call ends. If that message is lost (the app
         * was killed, the helper was busy), capture and a playback pinned to the call's output
         * would stay open with no call, and on tablets the speaker then plays nothing until a
         * reboot. So the helper also checks with the phone itself and stops on its own.
         */
        private fun checkCallStillThere(now: Long) {
            if (now - lastPresenceCheck < PRESENCE_EVERY_MS) return
            lastPresenceCheck = now
            if (presence.inCall() != false) {
                idleSince = 0L
                return
            }
            if (idleSince == 0L) idleSince = now
            if (now - idleSince >= NO_CALL_STOP_MS) {
                HelperLog.note("call ${target.callId.takeLast(6)}: the phone has no call any more; stopping its audio")
                Thread({ stop(target.callId) }, "callaudio-selfstop").start()
                idleSince = Long.MAX_VALUE / 2 // once
            }
        }

        /**
         * Silences the phone when it is due, keeps it silenced, and checks that the AI still hears
         * the caller. "Not heard" means no sound at all from the caller (a muted path gives exact
         * digital silence) for a while, counted only while the AI itself is not speaking.
         */
        private fun checkSilencing(now: Long) {
            if (silenceDueAt != 0L && now >= silenceDueAt && silencer.engaged == null) {
                silenceDueAt = 0L
                silence()
                return
            }
            if (silencer.engaged == null || silencedAt == 0L) return
            // Telecom keeps taking the audio mode back: this way does not hold here, try the next.
            if (!silencer.keep()) {
                giveUpWay(now)
                return
            }
            if (rebuildFailedWhileSilenced) {
                HelperLog.note("audio could not be rebuilt while silenced; undoing it")
                giveUpWay(now)
                return
            }
            if (now - silencedAt < SILENCE_SETTLE_MS) return

            // 0. Muting made the capture exact digital silence: this phone takes the caller after
            //    the call volume, so the AI is deaf. Certain at once; don't wait for the quiet limit.
            if (silencer.engaged != HandsetSilencer.Way.LOW &&
                now - maxOf(lastNonZeroAt, silencedAt + SILENCE_SETTLE_MS) > ZEROS_FAIL_MS
            ) {
                HelperLog.note("capture is exact silence after silencing; undoing it")
                giveUpWay(now, definite = true)
                return
            }

            // 1. The AI's voice must keep playing. Audio arrives from the server but the track does
            //    not move: the silencing cut the AI off from the call. (Checked from the track
            //    itself; audio waiting in the queue does not count as "the AI is speaking".)
            val agentSending = now - lastAgentChunkAt < 1_000
            val agentPlaying = now - lastHeadMoveAt < 600
            if (agentSending && !agentPlaying && now - maxOf(lastHeadMoveAt, silencedAt) > VOICE_STUCK_MS) {
                HelperLog.note("AI voice stopped playing after silencing; undoing it")
                giveUpWay(now)
                return
            }
            if (agentPlaying) playedWhileSilenced += WATCHDOG_MS

            // 2. The caller must still be heard by the AI.
            val heardNow = now - lastSoundAt < WATCHDOG_MS * 2
            if (heardNow) {
                quietIdleMs = 0
                heardWhileSilenced += WATCHDOG_MS
            } else if (!agentPlaying) {
                quietIdleMs += WATCHDOG_MS
            }
            if (!verified && heardWhileSilenced >= HEARD_OK_MS && playedWhileSilenced >= PLAYED_OK_MS) {
                verified = true
                silencer.worked()
                return
            }
            val limit = if (heardBefore) NOT_HEARD_MS else NOT_HEARD_UNPROVEN_MS
            if (quietIdleMs > limit && (!verified || quietIdleMs > limit * 3)) {
                HelperLog.note("caller not heard for ${quietIdleMs / 1000} s after silencing")
                giveUpWay(now)
            }
        }

        /** Undo the current way (it broke something), and try the next one this phone has. */
        private fun giveUpWay(now: Long, definite: Boolean = false) {
            val way = silencer.failed(definite) ?: return
            failedWays += way
            silencedAt = 0
            verified = false
            rebuildFailedWhileSilenced = false
            // Audio that piled up while the voice was cut off would play late: keep only the last 2 s.
            while (playbackQueue.size > STALE_CHUNKS) playbackQueue.poll()
            // The audio route changes back: rebuild both sides so the AI is heard again at once.
            requestRecordRebuild()
            requestTrackRebuild()
            silenceDueAt = now + WATCHDOG_MS
        }

        // ---- media WebSocket ----

        /** Gateway -> phone: agent audio queued for injection. */
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (!running) return
            lastAgentChunkAt = SystemClock.elapsedRealtime()
            playbackQueue.offer(bytes.toByteArray())
            // A playback that cannot keep up must not grow without end: keep the newest audio.
            while (playbackQueue.size > MAX_QUEUED_CHUNKS) playbackQueue.poll()
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (MediaStream.isCallerCantHearMessage(text)) {
                callerCantHear = true
                return
            }
            if (!MediaStream.isClearMessage(text)) return
            playbackQueue.clear()
            clearRequested = true
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            Log.w(TAG, "media socket failed for ${target.callId} (http ${response?.code}); retrying", t)
            retry(webSocket)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            if (running) retry(webSocket)
        }

        private fun retry(failed: WebSocket) {
            if (!running || socket !== failed) return
            socket = null
            Thread {
                Thread.sleep(1_000)
                connect()
            }.start()
        }

        private fun pause(ms: Long): Boolean = try {
            Thread.sleep(ms)
            running
        } catch (_: InterruptedException) {
            false
        }

        private fun backoff(failures: Int): Long = minOf(1_000L, 100L * failures)

        private fun thread(name: String, body: () -> Unit) =
            Thread({ runCatching(body).onFailure { Log.w(TAG, "$name loop ended", it) } }, "callaudio-$name")
                .apply { start() }

        @SuppressLint("MissingPermission")
        private fun buildRecord(): AudioRecord {
            val minBuf = AudioRecord.getMinBufferSize(
                MediaStream.SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            val builder = AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.VOICE_DOWNLINK)
                .setAudioFormat(pcmFormat(AudioFormat.CHANNEL_IN_MONO))
                .setBufferSizeInBytes(maxOf(minBuf, MediaStream.FRAME_BYTES) * 4)
            if (context != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) builder.setContext(context)
            val record = builder.build()
            check(record.state == AudioRecord.STATE_INITIALIZED) {
                record.release()
                "VOICE_DOWNLINK capture unavailable"
            }
            return record
        }

        private fun buildTrack(): AudioTrack {
            val minBuf = AudioTrack.getMinBufferSize(
                MediaStream.SAMPLE_RATE,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            val builder = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(pcmFormat(AudioFormat.CHANNEL_OUT_MONO))
                .setBufferSizeInBytes(maxOf(minBuf, MediaStream.SAMPLE_RATE * 2 / 2)) // 500 ms
                .setTransferMode(AudioTrack.MODE_STREAM)
            if (context != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                builder.setContext(context)
            }
            val track = builder.build()
            val telephony = telephonyOutput() ?: run {
                track.release()
                throw IllegalStateException("TELEPHONY output device not found")
            }
            track.setPreferredDevice(telephony)
            return track
        }
    }

    private companion object {
        const val TAG = "CallAudioEngine"
        /** Voice held back before playing after a pause: absorbs network gaps up to this long. */
        const val PREBUFFER_MS = 240
        const val PREBUFFER_BYTES = MediaStream.SAMPLE_RATE * 2 * PREBUFFER_MS / 1000
        /** Don't hold a short phrase longer than this. */
        const val PREBUFFER_MAX_WAIT_MS = 320L
        /** Less than 20 ms left in the track: it is about to run dry. */
        const val UNDERRUN_FRAMES = MediaStream.SAMPLE_RATE / 50
        /** About 30 s of agent audio; more means playback is stuck. */
        const val MAX_QUEUED_CHUNKS = 1_500

        const val WATCHDOG_MS = 500L
        const val CAPTURE_STALL_MS = 2_500L
        const val PLAYBACK_STALL_MS = 2_000L
        /** Silence the phone a moment after the call starts, so the first words show capture works. */
        const val SILENCE_DELAY_MS = 1_000L
        /** Capture and playback are rebuilt after silencing; give them this long first. */
        const val SILENCE_SETTLE_MS = 1_500L
        /** The caller not heard for this long (AI not speaking) means silencing broke capture. */
        const val NOT_HEARD_MS = 6_000L
        /** Exact digital silence this long after silencing settled: the way deafened the AI. */
        const val ZEROS_FAIL_MS = 1_500L
        const val NOT_HEARD_UNPROVEN_MS = 10_000L
        /** Heard for this long, and the AI's voice played this long, while silenced: the way works. */
        const val HEARD_OK_MS = 3_000L
        const val PLAYED_OK_MS = 1_500L
        /** About 2 s of agent audio (20 ms chunks). */
        const val STALE_CHUNKS = 100
        /** The AI sends audio but the track does not move for this long: its voice is cut off. */
        const val VOICE_STUCK_MS = 1_500L

        fun pcmFormat(channelMask: Int): AudioFormat = AudioFormat.Builder()
            .setSampleRate(MediaStream.SAMPLE_RATE)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(channelMask)
            .build()

        /** A caller sample at least this loud (about -36 dBFS) is speech, not line or DSP noise. */
        const val SPEECH_PEAK = 500
        /** About 200 ms of speech-level frames before "the caller is heard" is believed. */
        const val SPEECH_FRAMES_HEARD = 10
        const val PRESENCE_EVERY_MS = 2_000L
        /** No call on the phone for this long: the helper stops the audio by itself. */
        const val NO_CALL_STOP_MS = 5_000L

        fun peakOf(frame: ByteArray, length: Int): Int {
            var peak = 0
            for (i in 0 until length - 1 step 2) {
                val v = kotlin.math.abs(((frame[i + 1].toInt() shl 8) or (frame[i].toInt() and 0xFF)).toShort().toInt())
                if (v > peak) peak = v
            }
            return peak
        }


        /**
         * Makes quiet capture loud enough for speech recognition: a slow gain towards a normal
         * speech level, at most 12x, that never clips. Used only while the call volume is lowered.
         */
        class AutoGain {
            private var gain = 4.0

            fun reset() {
                gain = 4.0
            }

            fun apply(frame: ByteArray, length: Int) {
                var peak = 1
                for (i in 0 until length - 1 step 2) {
                    val v = kotlin.math.abs(((frame[i + 1].toInt() shl 8) or (frame[i].toInt() and 0xFF)).toShort().toInt())
                    if (v > peak) peak = v
                }
                // Speech only: line noise is left as it is.
                if (peak > 60) {
                    val wanted = (12_000.0 / peak).coerceIn(1.0, 12.0)
                    gain += (wanted - gain) * (if (wanted < gain) 0.5 else 0.05)
                }
                val g = gain.coerceAtMost(32_000.0 / peak)
                for (i in 0 until length - 1 step 2) {
                    val v = ((frame[i + 1].toInt() shl 8) or (frame[i].toInt() and 0xFF)).toShort().toInt()
                    val out = (v * g).toInt().coerceIn(-32_768, 32_767)
                    frame[i] = (out and 0xFF).toByte()
                    frame[i + 1] = ((out shr 8) and 0xFF).toByte()
                }
            }
        }

        fun telephonyOutput(): AudioDeviceInfo? {
            val getDevices = AudioManager::class.java
                .getDeclaredMethod("getDevicesStatic", Int::class.javaPrimitiveType)
                .apply { isAccessible = true }
            @Suppress("UNCHECKED_CAST")
            val devices = getDevices.invoke(null, AudioManager.GET_DEVICES_OUTPUTS) as Array<AudioDeviceInfo>
            return devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_TELEPHONY }
        }
    }
}
