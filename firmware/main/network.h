#pragma once

#include <stdint.h>

#include "esp_err.h"

typedef struct {
    uint32_t artnet_dmx;      /* ArtDmx for our port-address, accepted */
    uint32_t artnet_rejected; /* ArtDmx refused by arbitration */
    uint32_t artnet_polls;    /* ArtPollReply sent */
    uint32_t artnet_invalid;
    uint32_t sacn_data;       /* accepted */
    uint32_t sacn_rejected;   /* refused by arbitration or out of sequence */
    uint32_t sacn_terminated;
    uint32_t sacn_invalid;
    uint32_t other_universe;  /* valid data for another universe / port-address */
} network_stats_t;

/* Brings up the W5500, DHCP with link-local fallback, and the Art-Net and
 * sACN receivers. `mac` is the Ethernet MAC address to use. */
esp_err_t network_start(const uint8_t mac[6]);
network_stats_t network_stats(void);
/* Current IPv4 address in network byte order, 0 if none. */
uint32_t network_ip(void);
