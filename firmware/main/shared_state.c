#include "shared_state.h"

#include <stdatomic.h>
#include <stdlib.h>

#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

static cue_arbiter_t s_arb;
static SemaphoreHandle_t s_mutex;
static atomic_bool s_link;

esp_err_t shared_init(void)
{
    cue_arb_init(&s_arb);
    atomic_store(&s_link, false);
    s_mutex = xSemaphoreCreateMutex();
    return s_mutex != NULL ? ESP_OK : ESP_ERR_NO_MEM;
}

uint64_t shared_now_ms(void)
{
    /* esp_timer counts microseconds since boot in 64 bits and never goes
     * negative; a 32-bit millisecond count would wrap after 49.7 days. */
    return (uint64_t)esp_timer_get_time() / 1000u;
}

/* Every holder only copies at most a few hundred bytes. Taking with
 * portMAX_DELAY, or giving a mutex this task holds, can only fail if the
 * mutex is corrupt; that is unrecoverable, so it aborts (and reboots). */
static void lock(void)
{
    if (xSemaphoreTake(s_mutex, portMAX_DELAY) != pdTRUE) {
        abort();
    }
}

static void unlock(void)
{
    if (xSemaphoreGive(s_mutex) != pdTRUE) {
        abort();
    }
}

void shared_usb_frame(const uint8_t *slots, size_t n)
{
    lock();
    cue_arb_usb_frame(&s_arb, slots, n, shared_now_ms());
    unlock();
}

bool shared_net_frame(const cue_src_id_t *src, const uint8_t *slots, size_t n, int seq)
{
    lock();
    bool ok = cue_arb_net_frame(&s_arb, src, slots, n, seq, shared_now_ms());
    unlock();
    return ok;
}

bool shared_net_terminate(const cue_src_id_t *src)
{
    lock();
    bool ok = cue_arb_net_terminate(&s_arb, src, shared_now_ms());
    unlock();
    return ok;
}

cue_owner_t shared_resolve(uint8_t out[CUE_DMX_SLOTS])
{
    lock();
    cue_owner_t o = cue_arb_resolve(&s_arb, shared_now_ms(), out);
    unlock();
    return o;
}

cue_owner_t shared_owner(void)
{
    lock();
    cue_owner_t o = cue_arb_owner(&s_arb, shared_now_ms());
    unlock();
    return o;
}

cue_src_kind_t shared_net_kind(void)
{
    lock();
    cue_src_kind_t k = cue_arb_net_kind(&s_arb, shared_now_ms());
    unlock();
    return k;
}

void shared_set_link(bool up)
{
    atomic_store(&s_link, up);
}

bool shared_link(void)
{
    return atomic_load(&s_link);
}
