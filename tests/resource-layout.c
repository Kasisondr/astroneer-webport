#include "gpu.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>

void host_log(const char *format, ...) { (void)format; }
uint64_t host_ticks_ns(void) { return 0; }
uint64_t g_mem_used(void) { return 0; }

static void check_texture(GpuRes desc)
{
    GpuRes *r = gpu_alloc_texture(&desc);
    assert(r);
    uint32_t block;
    uint32_t bpb = dxgi_format_bytes(desc.format, &block);
    uint32_t layers = desc.type == RES_TEX3D ? 1 : desc.array;
    uint64_t offset = 0;
    int index = 0;
    for (uint32_t layer = 0; layer < layers && index < 256; ++layer) {
        for (uint32_t mip = 0; mip < desc.mips && index < 256; ++mip, ++index) {
            uint32_t w = desc.width >> mip;
            uint32_t h = desc.height >> mip;
            uint32_t d = desc.type == RES_TEX3D ? desc.depth >> mip : 1;
            if (!w) w = 1;
            if (!h) h = 1;
            if (!d) d = 1;
            uint32_t pitch = (w + block - 1) / block * bpb;
            uint32_t slice = pitch * ((h + block - 1) / block);
            assert(r->sub[index].offset == offset);
            assert(r->sub[index].pitch == pitch);
            assert(r->sub[index].slice == slice);
            offset = (offset + (uint64_t)slice * d + 15) & ~15ull;
        }
    }
    assert(r->nsub == index && r->bytes == offset);
    free(r);
}

int main(void)
{
    GpuRes *buffer = gpu_alloc_buffer(327680);
    assert(buffer && buffer->nsub == 1 && buffer->bytes == 327680);
    assert(buffer->sub[0].offset == 0 && buffer->sub[0].pitch == 327680 && buffer->sub[0].slice == 327680);
    free(buffer);
    const uint32_t formats[] = {24, 28, 71, 77, 95};
    const int types[] = {RES_TEX1D, RES_TEX2D, RES_TEX3D};
    for (size_t t = 0; t < sizeof types / sizeof types[0]; ++t) {
        for (size_t f = 0; f < sizeof formats / sizeof formats[0]; ++f) {
            for (int mip = 1; mip <= 8; ++mip) {
                GpuRes desc = { .type = types[t], .width = 257, .height = t ? 129 : 1,
                    .depth = t == 2 ? 17 : 1, .mips = (uint32_t)mip, .array = 6, .format = formats[f] };
                check_texture(desc);
            }
        }
    }
    check_texture((GpuRes){ .type=RES_TEX2D, .width=65, .height=47, .depth=1, .mips=5, .array=256, .format=83 });
    puts("Resource layouts match the previous offsets, pitches and volume sizes.");
}
