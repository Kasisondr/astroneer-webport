/* Cacheable entries for the first 2048 dynamic thunks. The x64 call site
   supplies only the CPU pointer, so each target needs its own entry point.
   Match rt_call's lock, return-address pop and scheduling tick on every hit. */
#define DYN_TRAMPS 2048
#define DYN_OCTET(X, a, b, c) \
    X(a,b,c,0) X(a,b,c,1) X(a,b,c,2) X(a,b,c,3) \
    X(a,b,c,4) X(a,b,c,5) X(a,b,c,6) X(a,b,c,7)
#define DYN_64(X, a, b) \
    DYN_OCTET(X,a,b,0) DYN_OCTET(X,a,b,1) DYN_OCTET(X,a,b,2) DYN_OCTET(X,a,b,3) \
    DYN_OCTET(X,a,b,4) DYN_OCTET(X,a,b,5) DYN_OCTET(X,a,b,6) DYN_OCTET(X,a,b,7)
#define DYN_512(X, a) \
    DYN_64(X,a,0) DYN_64(X,a,1) DYN_64(X,a,2) DYN_64(X,a,3) \
    DYN_64(X,a,4) DYN_64(X,a,5) DYN_64(X,a,6) DYN_64(X,a,7)
#define DYN_ALL(X) DYN_512(X,0) DYN_512(X,1) DYN_512(X,2) DYN_512(X,3)
#define DYN_ENTRY(a,b,d,e) \
    static void dyn_t##a##b##d##e(CPU* c) { \
        rt_lock(); \
        dyn[512*(a) + 64*(b) + 8*(d) + (e)].fn(c); \
        c->r[4] += 8; \
        if (--rt_hle_budget < 0) rt_hle_tick(c); \
        rt_unlock(); \
    }
DYN_ALL(DYN_ENTRY)
#define DYN_REF(a,b,d,e) dyn_t##a##b##d##e,
static const GuestFn dyn_tramp[DYN_TRAMPS] = { DYN_ALL(DYN_REF) };
#undef DYN_REF
#undef DYN_ENTRY
#undef DYN_ALL
#undef DYN_512
#undef DYN_64
#undef DYN_OCTET
