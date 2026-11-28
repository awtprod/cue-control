/*
 * The one arbiter instance, shared by the USB, network and DMX tasks behind a
 * mutex, plus the Ethernet link flag.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "cue/arbiter.h"
#include "esp_err.h"

esp_err_t shared_init(void);
uint64_t shared_now_ms(void); /* milliseconds since boot, never wraps */

void shared_usb_frame(const uint8_t *slots, size_t n);
bool shared_net_frame(const cue_src_id_t *src, const uint8_t *slots, size_t n, int seq);
bool shared_net_terminate(const cue_src_id_t *src);
cue_owner_t shared_resolve(uint8_t out[CUE_DMX_SLOTS]);
cue_owner_t shared_owner(void);
cue_src_kind_t shared_net_kind(void);

void shared_set_link(bool up);
bool shared_link(void);
