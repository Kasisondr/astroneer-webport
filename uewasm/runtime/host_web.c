#ifdef __EMSCRIPTEN__
#include "host.h"

#include <emscripten.h>

void web_input_init(void);

/* standard-mapping pad -> XInput: buttons, triggers 0-255, sticks -32768..32767 (up positive) */
int host_gamepad(int index, uint16_t* buttons, uint8_t* triggers, int16_t* sticks);

/* WebAudio: an AudioWorklet plays chunks posted from here; the context starts on the first key or click */
int js_audio_open(int stream, int rate);
int js_audio_queued(int stream);
void js_audio_restart(int stream);
void js_audio_write(int stream, const float* frames, int count);

/* At fast-forward speeds audio is paced by the game clock and samples are dropped. */
double host_speed(void);
typedef struct { uint64_t pushed, start; int rate, fast_forward; } AudioClock;
static AudioClock audio[HOST_AUDIO_STREAM_COUNT];

int host_audio_open(HostAudioStream stream, int rate)
{
    audio[stream].rate = rate;
    return js_audio_open(stream, rate);
}
int host_audio_queued(HostAudioStream stream)
{
    AudioClock* clock = &audio[stream];
    if (host_speed() == 1.0) {
        if (clock->fast_forward) {
            clock->fast_forward = 0;
            js_audio_restart(stream);
        }
        return js_audio_queued(stream);
    }
    uint64_t now = host_ticks_ns();
    if (!clock->fast_forward) {
        clock->fast_forward = 1;
        clock->pushed = 0;
        clock->start = now;
    }
    uint64_t played = (now - clock->start) * (uint64_t)clock->rate / 1000000000ull;
    if (clock->pushed < played) {
        clock->start = now;
        clock->pushed = 0;
        return 0;
    }
    return (int)(clock->pushed - played);
}
void host_audio_write(HostAudioStream stream, const float* frames, int count)
{
    AudioClock* clock = &audio[stream];
    if (host_speed() == 1.0) {
        if (clock->fast_forward) host_audio_queued(stream);
        js_audio_write(stream, frames, count);
        return;
    }
    if (!clock->fast_forward) host_audio_queued(stream);
    clock->pushed += (uint64_t)count;
}

int js_mic_open(int rate);
int js_mic_read(float* out, int max);
int host_query_int(const char* name);
int host_mic_open(int rate) { return host_query_int("mic") > 0 ? js_mic_open(rate) : 0; }
int host_mic_read(float* out, int max) { return js_mic_read(out, max); }

void host_rumble(int index, int lo, int hi);

int web_next_event(int* out);

void host_poll_events(void)
{
    static int inited;
    if (!inited) { web_input_init(); inited = 1; }
    int e[5];
    while (web_next_event(e)) user32_event(e[0], e[1], e[2], e[3], e[4]);
}

/* ?name=1 in the page address: switches for comparing behaviours while debugging */
int host_query_flag(const char* name);
/* a number the page sets on Module (build settings such as the memory budget), or 0 */
int host_page_int(const char* name);
/* ?name=N in the page address, or 0 */
int host_query_int(const char* name);
char* web_trace_filter(void);
const char* host_trace_filter(void) { return web_trace_filter(); }

EM_ASYNC_JS(void, host_frame_yield, (void), {
    await new Promise(r => (typeof requestAnimationFrame !== "undefined" ? requestAnimationFrame : setTimeout)(r));
});

int web_canvas_w(void);
int web_canvas_h(void);
void host_canvas_size(int* w, int* h) { *w = web_canvas_w(); *h = web_canvas_h(); }

void host_show_cursor(int show);
void host_lock_pointer(int lock);
#endif
