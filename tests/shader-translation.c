#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "dxbc.h"

#define OP(code, words) ((uint32_t)(words) << 24 | (code))
#define CB ((2u << 20) | (8u << 12) | 0xf2u)
#define TEMP ((1u << 20) | 0xf2u)
#define WORDS(a) (sizeof(a) / sizeof((a)[0]))

int main(void)
{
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
    puts("DXBC translation retains a used constant buffer, drops an unused one and rejects invalid chunk ranges.");
}
