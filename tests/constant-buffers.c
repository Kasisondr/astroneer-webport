#include <assert.h>
#include <stdio.h>
#define __EMSCRIPTEN__ 1
#define __builtin_wasm_memory_size(index) 0
#define UEW_WEBGPU 1
#include "gpu_wgpu.c"

uint8_t* MEM;
uint64_t MEM_SIZE;
int host_query_flag(const char* name) { (void)name; return 0; }
void uewg_flush(int size) { (void)size; }
int uewg_readback_done(int n) { return 1; }
int uewg_pipe_ready(int id) { return 1; }
void sched_name_check(SchedCheck cb, const char* name, void (*desc)(GThread*, char*, int)) {}
static int upload(GpuRes* res, int first, int count)
{
    static GpuCtx ctx;
    static Program prog;
    static Variant shader;
    int32_t offset = -1;
    prog.ncb[0] = 1;
    prog.cb_slots[0][0] = 0;
    shader.w.cb_size[0] = 4;
    ctx.cb[SH_VS][0] = res;
    ctx.cb_first[SH_VS][0] = first;
    ctx.cb_num[SH_VS][0] = count;
    int n = cb_offsets(&ctx, &prog, &shader, SH_VS, 0, &offset);
    assert(n == 1 && offset >= 0 && (offset & 255) == 0);
    return offset;
}

int main(void)
{
    uint8_t memory[2048] = { 0 };
    uint8_t sink[4096] = { 0 };
    MEM = memory; MEM_SIZE = sizeof memory;
    ring = sink; ring_size = sizeof sink;
    WTex x = { 0 }, y = { 0 };
    GpuRes a = { .type = RES_BUFFER, .width = 128, .backing = 128, .backend = &x };
    GpuRes b = { .type = RES_BUFFER, .width = 128, .backing = 256, .backend = &y };
    memset(memory + 128, 5, 256);
    int off = upload(&a, 0, 4);
    assert(!memcmp(sink + off, memory + 128, 64));
    assert(upload(&a, 0, 4) == off);
    assert(upload(&b, 0, 4) == off);
    // Deliberately find the same lookup bucket for different contents.
    memory[256 + 37] = 19;
    unsigned target = cb_slot(memory + 128, 64, 64);
    uint32_t candidate = 0;
    while (cb_slot(memory + 256, 64, 64) != target) {
        candidate++;
        assert(candidate < 1000000);
        memcpy(memory + 256, &candidate, sizeof candidate);
    }
    y.version++;
    int collision = upload(&b, 0, 4);
    assert(collision != off && sink[collision + 37] == 19);
    assert(sink[off + 37] == 5);
    int narrow = upload(&a, 0, 1);
    assert(!memcmp(sink + narrow, memory + 128, 16));
    for (int i = 16; i < 64; ++i) assert(sink[narrow + i] == 0);
    assert(sink[upload(&a, 0, 4) + 37] == 5);
    for (int i = 0; i < 96; i++) {
        memory[128 + 16 + 22] = i;
        x.version++;
        assert(sink[upload(&a, 1, 4) + 22] == i);
    }
    assert(ring_gen > 0);
    assert(sink[upload(&b, 0, 4) + 37] == 19);
    a.backing = sizeof memory - 8;
    x.version++;
    int invalid = upload(&a, 0, 4);
    for (int i = 0; i < 64; ++i) assert(sink[invalid + i] == 0);
    int empty = upload(NULL, 0, 0);
    for (int i = 0; i < 64; ++i) assert(sink[empty + i] == 0);
    puts("Constant buffer ranges, collisions, padding and ring wrap passed.");
}
