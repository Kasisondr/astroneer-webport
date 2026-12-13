#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "dxbc.h"

#define OP(code, words) ((uint32_t)(words) << 24 | (code))
#define CB ((2u << 20) | (8u << 12) | 0xf2u)
#define TEMP ((1u << 20) | 0xf2u)
#define WORDS(a) (sizeof(a) / sizeof((a)[0]))

#define RESOURCE ((1u << 20) | (7u << 12) | 0xe46u)
static void check_load(uint8_t format, const char* storage, const char* packed)
{
    uint32_t code[] = {
        0x43425844, 0, 0, 0, 0, 1, 0, 1, 36,
        0x52444853, 0, 0x00050050, 0,
        OP(104, 2), 1,
        OP(155, 4), 1, 1, 1,
        OP(88, 4) | (1 << 11), RESOURCE, 0, 0x5555,
        OP(45, 7), TEMP, 0, (4 << 12) | 1, 1, RESOURCE, 0,
        OP(62, 1),
    };
    code[6] = sizeof code;
    code[10] = sizeof code - 44;
    code[12] = WORDS(code) - 11;
    uint8_t fmts[128] = { format };
    DxWgslOpts opts = { .srv_buf_fmt = fmts };
    DxWgsl result;
    assert(dxbc_to_wgsl_ex((const uint8_t*)code, sizeof code, &opts, &result));
    assert(!result.error[0] && result.srv[0].used && result.srv[0].fmt == format);
    assert(strstr(result.wgsl, storage) && strstr(result.wgsl, packed));
    assert(strstr(result.wgsl, "if (i >= uew_tn0()) { return vec4<u32>(0u); }"));
    dxbc_wgsl_free(&result);
}

int main(void)
{
    check_load(2, "t0: array<vec4<u32>>;", "let w3 = words.w;");
    check_load(10, "t0: array<vec2<u32>>;", "unpack2x16float(w1)");
    check_load(6, "t0: array<u32>;", "let b = i * 3u;");
    check_load(41, "t0: array<u32>;", "let b = i * 1u;");
    uint32_t code[] = {
        0x43425844, 0, 0, 0, 0, 1, 0, 1, 36,
        0x52444853, 0, 0x00050050, 0,
        OP(104, 2), 1,
        OP(155, 4), 1, 1, 1,
        OP(89, 4), CB, 0, 1,
        OP(89, 4), CB, 2, 1,
        OP(54, 6), TEMP, 0, CB, 2, 0,
        OP(62, 1),
    };
    code[6] = sizeof code;
    code[10] = sizeof code - 44;
    code[12] = WORDS(code) - 11;

    DxWgsl result;
    assert(dxbc_to_wgsl_ex((const uint8_t *)code, sizeof code, NULL, &result));
    assert(!result.error[0]);
    assert(result.cb_size[0] == 0 && result.cb_size[2] == 1);
    assert(!strstr(result.wgsl, "var<uniform> cb0") && strstr(result.wgsl, "var<uniform> cb2"));
    dxbc_wgsl_free(&result);
    assert(!dxbc_to_wgsl_ex((const uint8_t *)code, sizeof code - 4, NULL, &result));
    assert(!dxbc_to_wgsl_ex((const uint8_t *)code, 32, NULL, &result));
    code[8] = UINT32_MAX - 3;
    assert(!dxbc_to_wgsl_ex((const uint8_t *)code, sizeof code, NULL, &result));
    puts("DXBC translation passed typed loads, constant buffer usage and invalid chunk ranges.");
}
