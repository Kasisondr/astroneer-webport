#include <assert.h>
#include <stdint.h>
#include <stdio.h>

typedef struct { uint64_t r[16]; } CPU;
typedef void (*GuestFn)(CPU*);
static struct { GuestFn fn; } dyn[2048];
static int rt_hle_budget, depth, calls, ticks;

static void rt_lock(void) { ++depth; }
static void rt_unlock(void) { assert(depth == 1); --depth; }
static void rt_hle_tick(CPU* c) { assert(depth == 1); ++ticks; rt_hle_budget = 63; }
#include "dyn_tramp.inc"

static void visit(CPU* c)
{
    assert(depth == 1);
    assert(c->r[4] == (uint64_t)calls * 8);
    calls++;
}
int main(void)
{
    CPU c = { 0 };
    rt_hle_budget = 63;
    for (int i = 0; i < DYN_TRAMPS; i++) {
        dyn[i].fn = visit;
        dyn_tramp[i](&c);
        assert(!depth && calls == i + 1);
        dyn[i].fn = NULL;
    }
    assert(ticks == DYN_TRAMPS / 64);
    assert(c.r[4] == DYN_TRAMPS * 8);
    puts("All dynamic dispatch entries preserved locking, stack and scheduler ticks.");
}
