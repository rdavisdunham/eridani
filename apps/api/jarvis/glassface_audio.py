"""Shared G.711 PCMU audio codec, resampling, downlink pacing, and mic timeline primitives for Glass."""

import asyncio
import struct
from array import array
from collections import deque

from . import glassface_live as live

RATE = 8000
MAX_FRAME = 800  # 100 ms of G.711, one byte per sample.
# Ignore near-zero PCMU dither when waiting for the end of a speculative reply.
VOICE_ACTIVITY = bytes(int((~code & 0x7F) >= 8) for code in range(256))
# Values at or above approximately 1,400 PCM16 counts help defer a notification while speech is starting.
ACTIVE_SAMPLES = bytes(int((~code & 0x7F) >= 56) for code in range(256))

GEMINI_LIVE_URL = (
    "wss://generativelanguage.googleapis.com/ws/"
    "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
)
GEMINI_MODELS = {"gemini-3.8-live-extended-thinking", "gemini-3.8-live"}
THINKING_LEVELS = {"low": "LOW", "medium": "MEDIUM", "high": "HIGH"}
UPLINK_RATE = 16000
DOWNLINK_RATE = 24000
VOICE_NAME = "Aoede"
MAX_GEMINI_DOWNLINK_SECONDS = 60


def _mulaw_encode(sample: int) -> int:
    biased = min(abs(sample), 32635) + 132
    exp = biased.bit_length() - 8
    return (0x7F if sample < 0 else 0xFF) ^ ((exp << 4) | ((biased >> (exp + 3)) & 15))


def _mulaw_decode(code: int) -> int:
    code ^= 0xFF
    biased = ((code & 15) * 8 + 132) << ((code >> 4) & 7)
    return 132 - biased if code & 0x80 else biased - 132


PCMU_TO_PCM16 = tuple(_mulaw_decode(code) for code in range(256))
# 8-tap symmetric half-band filter (sum = 32768) for clean 8 kHz -> 16 kHz midpoint interpolation.
HALF_BAND = (-149, 750, -2527, 20310, 20310, -2527, 750, -149)
# 15-tap Hamming-windowed sinc low-pass filter (cutoff ~3.5 kHz at 24 kHz, sum = 32768)
# to suppress >4 kHz aliasing before 3:1 decimation to the 8 kHz Glass wire.
DECIMATE_3X = (-76, -242, 0, 1143, 3051, 5297, 7095, 7796, 7095, 5297, 3051, 1143, 0, -242, -76)


class UplinkResampler:
    """Stateful 8 kHz G.711 PCMU -> 16 kHz signed 16-bit little-endian PCM upsampler."""

    def __init__(self):
        self.history = deque([0] * len(HALF_BAND), maxlen=len(HALF_BAND))

    def transcode(self, pcmu: bytes) -> bytes:
        hist = self.history
        t0, t1, t2, t3, t4, t5, t6, t7 = HALF_BAND
        out = array("h")
        append = out.append
        for code in pcmu:
            hist.append(PCMU_TO_PCM16[code])
            s0, s1, s2, s3, s4, s5, s6, s7 = hist
            mid = (t0 * s0 + t1 * s1 + t2 * s2 + t3 * s3 + t4 * s4 + t5 * s5 + t6 * s6 + t7 * s7) >> 15
            append(s3)
            append(-32768 if mid < -32768 else min(mid, 32767))
        if struct.pack("<h", 1) != array("h", [1]).tobytes():
            out.byteswap()
        return out.tobytes()


class DownlinkResampler:
    """Stateful 24 kHz signed 16-bit little-endian PCM -> 8 kHz G.711 PCMU anti-aliased decimator."""

    def __init__(self):
        self.tail = b""
        self.history = deque([0] * len(DECIMATE_3X), maxlen=len(DECIMATE_3X))
        self.phase = 0

    def transcode(self, pcm24k: bytes) -> bytes:
        buf = self.tail + pcm24k if self.tail else pcm24k
        usable = len(buf) & ~1
        self.tail = buf[usable:]
        if not usable:
            return b""
        samples = array("h")
        samples.frombytes(buf[:usable])
        if struct.pack("<h", 1) != array("h", [1]).tobytes():
            samples.byteswap()
        hist = self.history
        phase = self.phase
        (
            c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14
        ) = DECIMATE_3X
        out = bytearray()
        append = out.append
        for sample in samples:
            hist.append(sample)
            phase += 1
            if phase == 3:
                phase = 0
                h0, h1, h2, h3, h4, h5, h6, h7, h8, h9, h10, h11, h12, h13, h14 = hist
                filtered = (
                    c0 * h0 + c1 * h1 + c2 * h2 + c3 * h3 + c4 * h4
                    + c5 * h5 + c6 * h6 + c7 * h7 + c8 * h8 + c9 * h9
                    + c10 * h10 + c11 * h11 + c12 * h12 + c13 * h13 + c14 * h14
                ) >> 15
                append(_mulaw_encode(filtered))
        self.phase = phase
        return bytes(out)


class HeadsetPlayback:
    """Pace the provider's bursty output independently of its control and transcript stream."""

    def __init__(self):
        self.frames = asyncio.Queue(maxsize=512)
        self.queued = self.generation = self.cursor = 0
        self.write = asyncio.Lock()
        self.held = None
        self.held_bytes = 0
        self.held_overflow = False
        self.withheld_until = 0
        self.quiet_samples = 0
        self.audible = False
        self.queued_voice = self.voice_end = 0

    def hold(self):
        if self.held is None:
            self.held = []

    def release(self):
        frames = () if self.held_overflow else self.held or ()
        self.discard_held()
        for frame in frames:
            self.add(frame)

    def discard_held(self):
        self.held = None
        self.held_bytes = 0
        self.held_overflow = False

    def withheld(self, raw):
        # GPT-Live PCMU has no turn IDs or output-audio-done event. Count quiet
        # media at the end of a discarded burst, or wait for a gap in arrivals.
        voice = raw.translate(VOICE_ACTIVITY).rstrip(b"\0")
        if voice:
            self.quiet_samples = len(raw) - len(voice)
            self.withheld_until = asyncio.get_running_loop().time() + 0.35
        else:
            self.quiet_samples += len(raw)
        if self.quiet_samples >= 0.35 * RATE:
            self.withheld_until = 0

    def add(self, raw):
        if self.held is not None:
            self.withheld(raw)
            if not self.held_overflow:
                slots = (len(raw) + MAX_FRAME - 1) // MAX_FRAME
                if (
                    self.queued + self.held_bytes + len(raw) > 8 * RATE
                    or self.frames.qsize() + len(self.held) + slots > 512
                ):
                    self.held_overflow = True
                else:
                    self.held.extend(raw[i : i + MAX_FRAME] for i in range(0, len(raw), MAX_FRAME))
                    self.held_bytes += len(raw)
            return
        # Once the last word drains, idle PCMU frames must not keep the
        # playback clock alive. Preserve pauses already queued between words.
        if 1 not in raw.translate(VOICE_ACTIVITY) and not self.speaking():
            return
        if self.queued + len(raw) > 8 * RATE:
            raise live.LiveFailure("Headset playback is too far behind")
        for offset in range(0, len(raw), MAX_FRAME):
            frame = raw[offset : offset + MAX_FRAME]
            try:
                voice_samples = len(frame.translate(VOICE_ACTIVITY).rstrip(b"\0"))
                self.frames.put_nowait((self.generation, frame, voice_samples))
            except asyncio.QueueFull:
                raise live.LiveFailure("Too many queued audio frames") from None
            self.queued += len(frame)
            if voice_samples:
                self.queued_voice += 1
                self.audible = True

    def speaking(self):
        return bool(self.queued_voice or self.voice_end > asyncio.get_running_loop().time())

    def discard(self):
        self.discard_held()
        self.withheld_until = 0
        self.generation += 1
        self.cursor = self.queued = self.queued_voice = self.voice_end = 0
        self.audible = False
        while not self.frames.empty():
            self.frames.get_nowait()
            self.frames.task_done()

    async def clear(self, peer):
        self.discard()
        async with self.write:
            await asyncio.wait_for(peer.send_json({"type": "clear"}), 2)

    async def play(self, peer, played):
        clock = asyncio.get_running_loop().time
        while True:
            generation, frame, voice_samples = await self.frames.get()
            self.queued -= len(frame)
            try:
                duration = len(frame) / RATE
                # Allow the headset a 400-ms jitter buffer, then advance at the codec clock.
                wait = self.cursor + duration - clock() - 0.4
                if wait > 0:
                    await asyncio.sleep(wait)
                async with self.write:
                    if generation == self.generation:
                        start = max(self.cursor, clock())
                        self.cursor = start + duration
                        if voice_samples:
                            self.queued_voice -= 1
                            self.voice_end = start + voice_samples / RATE + 0.4
                        played(frame)
                        await asyncio.wait_for(peer.send_bytes(frame), 2)
            finally:
                self.frames.task_done()


class GeminiDownlink(HeadsetPlayback):
    """Paced downlink queue sized for Gemini Live's faster-than-realtime audio generation."""

    def __init__(self):
        super().__init__()
        self.frames = asyncio.Queue(maxsize=2048)

    def add(self, raw: bytes):
        if 1 not in raw.translate(VOICE_ACTIVITY) and not self.speaking():
            return
        if self.queued + len(raw) > MAX_GEMINI_DOWNLINK_SECONDS * RATE:
            raise live.LiveFailure("Headset playback is too far behind")
        for offset in range(0, len(raw), MAX_FRAME):
            frame = raw[offset : offset + MAX_FRAME]
            try:
                voice_samples = len(frame.translate(VOICE_ACTIVITY).rstrip(b"\0"))
                self.frames.put_nowait((self.generation, frame, voice_samples))
            except asyncio.QueueFull:
                raise live.LiveFailure("Too many queued audio frames") from None
            self.queued += len(frame)
            if voice_samples:
                self.queued_voice += 1
                self.audible = True

    async def play(self, peer, played):
        clock = asyncio.get_running_loop().time
        while True:
            generation, frame, voice_samples = await self.frames.get()
            self.queued -= len(frame)
            try:
                now = clock()
                if generation == self.generation and self.cursor < now - 0.05 and self.queued < 960:
                    # Coalesce initial utterance packets (~90 ms) so network jitter between chunk 1
                    # and chunk 2 never starves ALSA at the front of Dani's speech.
                    await asyncio.sleep(0.09)
                duration = len(frame) / RATE
                wait = self.cursor + duration - clock() - 0.4
                if wait > 0:
                    await asyncio.sleep(wait)
                async with self.write:
                    if generation == self.generation:
                        start = max(self.cursor, clock())
                        self.cursor = start + duration
                        if voice_samples:
                            self.queued_voice -= 1
                            self.voice_end = start + voice_samples / RATE + 0.4
                        played(frame)
                        await asyncio.wait_for(peer.send_bytes(frame), 2)
            finally:
                self.frames.task_done()


class MicTimeline:
    """Track wearer speech spans directly on Glass's 8 kHz PCMU byte clock (zero network skew)."""

    def __init__(self):
        self.mic_bytes = 0
        self.active_start_ms: int | None = None
        self.active_end_ms: int = 0
        self.last_voiced_ms: int = -10_000
        self.turn_start_ms: int | None = None
        self.turn_end_ms: int = 0
        self.transcript: str = ""
        self.emitted_spans: deque[tuple[int, int]] = deque(maxlen=128)
        self.turn_completed: bool = False
        self.turn_floor_ms: int = 0
        # Preserved across intermediate Extended Thinking filler turns so delayed toolCalls
        # always attach to the wearer's real speech window rather than fabricating one mid-reply.
        self.last_verified_span: tuple[int, int, str, int] | None = None

    @property
    def mic_ms(self) -> int:
        return (self.mic_bytes * 1000) // RATE

    def observe_frame(self, raw: bytes, speaker_busy: bool) -> bool:
        start_ms = self.mic_ms
        self.mic_bytes += len(raw)
        end_ms = self.mic_ms
        if speaker_busy:
            self.turn_floor_ms = end_ms
            return False
        voiced = raw.translate(ACTIVE_SAMPLES).count(1) > len(raw) // 14
        if voiced:
            if self.turn_completed or (
                self.turn_start_ms is not None and start_ms - self.last_voiced_ms > 1800 and not self.emitted_spans
            ):
                self.reset_turn()
            if self.active_start_ms is None or start_ms - self.last_voiced_ms > 1800:
                self.active_start_ms = start_ms
            self.active_end_ms = end_ms
            self.last_voiced_ms = end_ms
            if self.turn_start_ms is None:
                self.turn_start_ms = start_ms
            self.turn_end_ms = end_ms
        return voiced

    def add_transcription(self, text: str) -> tuple[int, int]:
        if self.turn_completed:
            self.reset_turn()
        now_ms = max(40, self.mic_ms)
        if self.turn_start_ms is not None and now_ms - self.turn_end_ms <= 4000:
            start_ms = max(self.turn_floor_ms, self.turn_start_ms)
            end_ms = max(start_ms + 40, min(now_ms, max(self.turn_end_ms, start_ms + 40)))
            if end_ms > now_ms:
                end_ms = now_ms
                start_ms = max(0, end_ms - 40)
        else:
            end_ms = now_ms
            est = min(3000, max(120, len(text) * 45))
            start_ms = max(self.turn_floor_ms, end_ms - est)
            if start_ms >= end_ms:
                start_ms = max(0, end_ms - 40)
            self.turn_start_ms = start_ms
            self.turn_end_ms = end_ms
        self.transcript = (self.transcript + text)[-1800:]
        self.emitted_spans.append((start_ms, end_ms))
        span_start = self.emitted_spans[0][0]
        span_end = self.emitted_spans[-1][1]
        self.last_verified_span = (span_start, span_end, self.transcript.strip(), self.mic_ms)
        return start_ms, end_ms

    def current_claim_info(self) -> tuple[int, int, str, bool] | None:
        if self.emitted_spans:
            start_ms = self.emitted_spans[0][0]
            end_ms = self.emitted_spans[-1][1]
            if 0 <= start_ms < end_ms <= self.mic_ms:
                return start_ms, end_ms, self.transcript.strip(), True
        if self.last_verified_span is not None:
            s_ms, e_ms, txt, at_ms = self.last_verified_span
            # Keep verified wearer span usable across multi-step Extended Thinking tool chains (up to 35s).
            if self.mic_ms - at_ms <= 35_000 and 0 <= s_ms < e_ms <= self.mic_ms:
                return s_ms, e_ms, txt, True
        if self.turn_start_ms is not None and self.mic_ms > 0:
            start_ms = max(self.turn_floor_ms, self.turn_start_ms)
            end_ms = max(start_ms + 40, min(self.mic_ms, max(self.turn_end_ms, start_ms + 40)))
            if 0 <= start_ms < end_ms <= self.mic_ms:
                return start_ms, end_ms, self.transcript.strip(), False
        return None

    def current_claim_span(self) -> tuple[int, int, str] | None:
        info = self.current_claim_info()
        return info[:3] if info is not None else None

    def consume_turn(self, start_ms: int, end_ms: int, words: str):
        self.last_verified_span = (start_ms, end_ms, words, self.mic_ms)
        self.turn_start_ms = None
        self.turn_end_ms = 0
        self.transcript = ""
        self.emitted_spans.clear()
        self.turn_completed = False

    def mark_turn_complete(self):
        self.turn_completed = True
        self.turn_floor_ms = max(self.turn_floor_ms, self.mic_ms)

    def reset_turn(self):
        self.turn_start_ms = None
        self.turn_end_ms = 0
        self.transcript = ""
        self.emitted_spans.clear()
        self.turn_completed = False
